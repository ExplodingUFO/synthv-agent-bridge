import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, {
  lstat,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { compareVocalLayers } from "../src/audio/layers.js";
import { exportListeningTest } from "../src/audio/listening.js";
import { measureLoudness } from "../src/audio/loudness.js";
import { readWaveWindow } from "../src/audio/wave.js";
import { silence } from "./fixtures/pcm.js";

const execute = { preview: false, signal: new AbortController().signal };
const fingerprint = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(process.cwd(), ".listening-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function source(
    label: string,
    sample: (time: number) => number,
    rate = 8000,
    channels = 1,
    fileStartSeconds = 2,
    frames = rate * 2,
  ) {
    const bytes = silence(channels, frames);
    bytes.writeUInt32LE(rate, 24);
    bytes.writeUInt32LE(rate * 2 * channels, 28);
    for (let i = 0; i < frames; i++) {
      const time = i / rate + fileStartSeconds;
      const value = time >= 2 && time < 3 ? sample(time - 2) : 0.99;
      const offset = 44 + i * 2 * channels;
      bytes.writeInt16LE(Math.round(32767 * value), offset);
      if (channels === 2)
        bytes.writeInt16LE(-Math.round(32767 * value), offset + 2);
    }
    const filePath = path.join(root, label + ".wav");
    await writeFile(filePath, bytes);
    return {
      filePath,
      fileStartSeconds,
      label,
      changeSummary: label + " annotation",
      expectedFileFingerprint: fingerprint(bytes),
    };
  }
  const settings = {
    outputDirectory: root,
    startSeconds: 2,
    endSeconds: 3,
    rightsConfirmed: true as const,
  };
  return { root, source, settings };
}

const tone = (t: number) => Math.sin(2 * Math.PI * 440 * t);

test("a shifted window ending at EOF keeps all frames and rejects fractional overrun", async (t) => {
  const { source, settings } = await fixture(t);
  const sources = [
    await source("one", tone, 8000, 1, 2, 4800),
    await source("two", tone, 8000, 1, 2, 4800),
  ];
  const input = { ...settings, sources, endSeconds: 2.6 };
  const layers = { ...settings, layers: { dry: sources[0]! }, endSeconds: 2.6 };
  const preview = { ...execute, preview: true };
  const result = await exportListeningTest(input, preview);
  for (const file of result.files) {
    assert.equal(file.frames, 4800);
    assert.equal(file.source?.startFrame, 0);
    assert.equal(file.source?.endFrameExclusive, 4800);
  }
  const comparison = await compareVocalLayers(layers);
  assert.equal(comparison.layers.dry!.endFrameExclusive, 4800);
  for (const extraFrames of [0.01, 1]) {
    const endSeconds = 2.6 + extraFrames / 8000;
    await assert.rejects(
      exportListeningTest({ ...input, endSeconds }, preview),
      { code: "INVALID_AUDIO_WINDOW" },
    );
    await assert.rejects(
      compareVocalLayers({ ...layers, endSeconds }),
      { code: "INVALID_AUDIO_WINDOW" },
    );
  }
});

async function onFirstOutputClose(
  t: TestContext,
  source: string,
  afterClose: (file: string) => Promise<void>,
) {
  const root = path.dirname(source);
  const probe = await open(source, "r");
  const proto = Object.getPrototypeOf(probe);
  await probe.close();
  const sync = proto.sync;
  t.mock.method(
    proto,
    "sync",
    async function (this: typeof probe) {
      await sync.call(this);
      const close = this.close.bind(this);
      t.mock.method(this, "close", async () => {
        await close();
        const name = (await readdir(root)).find((n) => n.endsWith("_A.wav"))!;
        await afterClose(path.join(root, name));
      });
    },
    { times: 1 },
  );
}

test("a timestamp update at writer close does not invalidate identical bytes", async (t) => {
  const { source, root, settings } = await fixture(t);
  const sources = [await source("one", tone), await source("two", tone)];
  await onFirstOutputClose(t, sources[0]!.filePath, (file) => {
    const later = new Date(Date.now() + 60_000);
    return utimes(file, later, later);
  });
  const result = await exportListeningTest({ ...settings, sources }, execute);
  assert.ok("verified" in result && result.verified);
  const first = result.files[0]!;
  assert.equal(
    fingerprint(await readFile(path.join(root, first.name))),
    first.fileFingerprint,
  );
});

test("same-length corruption at close fails verification even with unchanged timestamps", async (t) => {
  const { source, root, settings } = await fixture(t);
  const sources = [await source("one", tone), await source("two", tone)];
  const before = await readdir(root);
  await onFirstOutputClose(t, sources[0]!.filePath, async (file) => {
    const { mtimeNs, ctimeNs } = await lstat(file, { bigint: true });
    const bytes = await readFile(file);
    bytes[44] = bytes[44]! ^ 1;
    await writeFile(file, bytes, { flag: "r+" });
    // Model coarse timestamp resolution without relying on the test filesystem.
    const original = fs.lstat;
    const mock = t.mock.method(
      fs,
      "lstat",
      async (...args: Parameters<typeof original>) => {
        const current = await original(...args);
        if (args[0] === file) Object.assign(current, { mtimeNs, ctimeNs });
        return current;
      },
    );
    syncBuiltinESMExports();
    t.after(() => {
      mock.mock.restore();
      syncBuiltinESMExports();
    });
  });
  await assert.rejects(exportListeningTest({ ...settings, sources }, execute), {
    code: "AUDIO_EXPORT_FAILED",
  });
  assert.deepEqual(await readdir(root), before);
});

test("a byte-identical replacement at close is rejected and left untouched", async (t) => {
  const { source, root, settings } = await fixture(t);
  const sources = [await source("one", tone), await source("two", tone)];
  const original = path.join(root, "original.wav");
  let replacement = "";
  await onFirstOutputClose(t, sources[0]!.filePath, async (file) => {
    await rename(file, original);
    await writeFile(file, await readFile(original), { flag: "wx" });
    replacement = file;
  });
  await assert.rejects(exportListeningTest({ ...settings, sources }, execute), {
    code: "AUDIO_CLEANUP_INCOMPLETE",
  });
  assert.deepEqual(await readFile(replacement), await readFile(original));
});

test("preview, guarded file readback, aligned fades, 0.3 LU spread and -1 dBTP estimate", async (t) => {
  const { source, root, settings } = await fixture(t);
  const sources = [
    await source("base", (s) => 0.7 * tone(s), 48_000, 2),
    await source("variant", (s) => 0.05 * tone(s), 44_100, 1, 1.5),
    await source(
      "bright",
      (s) => 0.95 * Math.sin(2 * Math.PI * 2000 * s + Math.PI / 4),
    ),
  ];
  const input = { ...settings, sources, targetLufs: -2 };
  const before = await readdir(root);
  const preview = await exportListeningTest(input, {
    ...execute,
    preview: true,
  });
  assert.equal(preview.wrote, false);
  assert.deepEqual(await readdir(root), before);
  assert.ok(preview.peakLimited);
  const result = await exportListeningTest(input, execute);
  assert.equal(result.wrote, true);
  assert.equal(result.projectChanged, false);
  assert.equal(result.targetLufs, preview.targetLufs);
  assert.equal(result.revealFile, null);
  assert.ok(result.loudnessSpreadLu <= 0.3);
  const manifest = JSON.parse(
    await readFile(path.join(root, result.manifestFile), "utf8"),
  );
  assert.deepEqual(manifest.files, result.files);
  assert.equal(JSON.stringify(result).includes(root), false);
  const levels: number[] = [];
  for (const [i, output] of result.files.entries()) {
    const inputFile = sources[i]!;
    assert.equal(output.source?.label, inputFile.label);
    assert.equal(output.source?.clipStartSeconds, 2);
    assert.equal(output.source?.clipEndSeconds, 3);
    assert.equal(
      output.source?.fileFingerprint,
      inputFile.expectedFileFingerprint,
    );
    assert.equal(
      fingerprint(await readFile(inputFile.filePath)),
      inputFile.expectedFileFingerprint,
    );
    const wave = await readWaveWindow(
      path.join(root, output.name),
      0,
      1,
      output.fileFingerprint,
    );
    assert.equal(wave.sampleRate, [48_000, 44_100, 8000][i]);
    assert.equal(wave.totalFrames, wave.sampleRate);
    assert.equal(wave.bitsPerSample, 24);
    assert.equal(wave.pcm.length, i === 0 ? 2 : 1);
    for (const channel of wave.pcm) {
      assert.equal(channel[0], 0);
      assert.equal(channel.at(-1), 0);
      assert.ok(Math.abs(channel[1]!) < 0.005);
      assert.ok(Math.abs(channel.at(-2)!) < 0.005);
    }
    const m = measureLoudness(wave.pcm, wave.sampleRate);
    assert.equal(m.estimatedTruePeakDbtp, output.estimatedTruePeakDbtp);
    assert.equal(m.loudnessLufs, output.loudnessLufs);
    assert.ok(m.estimatedTruePeakDbtp! <= -1);
    levels.push(m.loudnessLufs!);
  }
  assert.ok(Math.max(...levels) - Math.min(...levels) <= 0.3);
  assert.ok(result.files.some((file) => file.estimatedTruePeakDbtp! > -1.01));
  const peak = Math.max(
    ...result.files.map((file) => file.estimatedTruePeakDbtp!),
  );
  t.diagnostic(
    `Readback spread ${result.loudnessSpreadLu.toFixed(6)} LU, estimated peak ${peak.toFixed(4)} dBTP`,
  );
});

test("short clips use the exact whole-phrase gains with a separate blind key", async (t) => {
  const { source, root, settings } = await fixture(t);
  const sources = [
    await source("original", (s) => 0.3 * tone(s)),
    await source("alternate", (s) => (s < 0.5 ? 0.09 : 0.7) * tone(s)),
  ];
  const input = { ...settings, sources };
  const whole = await exportListeningTest(input, execute);
  const clip = { ...input, startSeconds: 2.125, endSeconds: 2.250125 };
  await assert.rejects(exportListeningTest(clip, execute), {
    code: "LOUDNESS_UNAVAILABLE",
  });
  const phrase = { startSeconds: 2, endSeconds: 3 };
  const result = await exportListeningTest(
    { ...clip, phrase, blind: true },
    execute,
  );
  assert.equal(result.gainBasis, "phrase");
  const publicIndex = await readFile(
    path.join(root, result.manifestFile),
    "utf8",
  );
  const key = JSON.parse(
    await readFile(path.join(root, result.revealFile!), "utf8"),
  );
  assert.equal(key.manifestFile, result.manifestFile);
  assert.deepEqual(
    result.files.map((f) => f.id),
    ["A", "B"],
  );
  assert.deepEqual(
    new Set(key.mapping.map((x: { label: string }) => x.label)),
    new Set(sources.map((s) => s.label)),
  );
  for (const source of sources) {
    for (const text of [publicIndex, JSON.stringify(result)]) {
      assert.equal(text.includes(source.label), false);
      assert.equal(text.includes(source.expectedFileFingerprint), false);
    }
  }
  for (const [i, file] of result.files.entries()) {
    const entry = key.mapping[i];
    const expected = whole.files[entry.sourceIndex - 1]!.source!;
    assert.equal(entry.id, file.id);
    assert.equal(entry.name, file.name);
    assert.equal(entry.label, expected.label);
    assert.equal(entry.changeSummary, expected.changeSummary);
    assert.equal(entry.gainDb, expected.gainDb);
    assert.equal(entry.matchedLufs, expected.matchedLufs);
    assert.equal(file.loudnessLufs, null);
    assert.equal(file.frames, 1001);
    const wave = await readWaveWindow(
      path.join(root, file.name),
      0,
      1001 / 8000,
      file.fileFingerprint,
    );
    assert.equal(wave.totalFrames, 1001);
    const original = await readWaveWindow(
      sources[entry.sourceIndex - 1]!.filePath,
      0,
      1,
    );
    const scaled = original.pcm[0]![1333]! * 10 ** (entry.gainDb / 20);
    assert.ok(Math.abs(wave.pcm[0]![333]! - scaled) < 1e-7);
  }
});

test("abort, invalid destinations, inaudible references and stale inputs leave no outputs", async (t) => {
  const { source, root, settings } = await fixture(t);
  const first = await source("first", tone);
  const second = await source("second", tone);
  const quiet = await source("quiet", () => 0);
  const input = { ...settings, sources: [first, second] };
  const before = await readdir(root);
  await assert.rejects(
    exportListeningTest(input, { preview: false, signal: AbortSignal.abort() }),
    { code: "BRIDGE_CANCELLED" },
  );
  await assert.rejects(
    exportListeningTest({ ...input, outputDirectory: "../relative" }, execute),
    { code: "INVALID_RENDER_TARGET" },
  );
  await assert.rejects(
    exportListeningTest({ ...input, sources: [first, quiet] }, execute),
    { code: "LOUDNESS_UNAVAILABLE" },
  );
  await assert.rejects(
    exportListeningTest(
      {
        ...input,
        phrase: { startSeconds: 2.1, endSeconds: 3 },
      },
      execute,
    ),
    { code: "INVALID_AUDIO_WINDOW" },
  );
  const changed = await readFile(second.filePath);
  changed.writeInt16LE(17, changed.length - 2);
  await writeFile(second.filePath, changed);
  await assert.rejects(exportListeningTest(input, execute), {
    code: "AUDIO_FILE_CHANGED",
  });
  assert.deepEqual(await readdir(root), before);
});

test("a racing manifest is never overwritten and only this run's files are removed", async (t) => {
  const { source, root, settings } = await fixture(t);
  const sources = [await source("one", tone), await source("two", tone)];
  const before = await readdir(root);
  const probe = await open(sources[0]!.filePath, "r");
  const proto = Object.getPrototypeOf(probe);
  await probe.close();
  const sync = proto.sync;
  let collision = "";
  t.mock.method(proto, "sync", async function (this: typeof probe) {
    await sync.call(this);
    if (collision) return;
    const name = (await readdir(root)).find((n) => n.endsWith("_A.wav"))!;
    collision = name.replace("_A.wav", "_manifest.json");
    await writeFile(path.join(root, collision), "keep", { flag: "wx" });
  });
  await assert.rejects(exportListeningTest({ ...settings, sources }, execute), {
    code: "AUDIO_EXPORT_FAILED",
  });
  assert.equal(await readFile(path.join(root, collision), "utf8"), "keep");
  assert.deepEqual((await readdir(root)).sort(), [...before, collision].sort());
});

test("cancellation during readback cleans up the partially published set", async (t) => {
  const { source, root, settings } = await fixture(t);
  const sources = [await source("before", tone), await source("after", tone)];
  const before = await readdir(root);
  const controller = new AbortController();
  const probe = await open(sources[0]!.filePath, "r");
  const proto = Object.getPrototypeOf(probe);
  await probe.close();
  const sync = proto.sync;
  t.mock.method(proto, "sync", async function (this: typeof probe) {
    await sync.call(this);
    controller.abort();
  });
  await assert.rejects(
    exportListeningTest(
      { ...settings, sources, blind: true },
      { preview: false, signal: controller.signal },
    ),
    { code: "BRIDGE_CANCELLED" },
  );
  assert.deepEqual(await readdir(root), before);
});
