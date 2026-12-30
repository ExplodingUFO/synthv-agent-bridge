import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  copyFile,
  link,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { ActionRegistry } from "../src/action-registry.js";
import type { ActionDependencies } from "../src/actions/index.js";
import { registerListening } from "../src/actions/listening.js";
import type { exportLeadSeparation } from "../src/audio/listening.js";
import { readMappedWave, readWaveWindow } from "../src/audio/wave.js";
import { silence } from "./fixtures/pcm.js";

const signal = new AbortController().signal;
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const tone = (t: number, hz: number) => Math.cos(2 * Math.PI * hz * t);

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(process.cwd(), ".separation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const actions = new ActionRegistry();
  registerListening({ actions } as ActionDependencies);
  const command = actions.definitions.get("export_listening_test")!;
  async function source(
    name: string,
    sample: (time: number, channel: number) => number,
    channels = 1,
    rate = 8000,
    offset = 0,
  ) {
    const frames = rate * (1 + offset);
    const wav = silence(channels, frames);
    wav.writeUInt32LE(rate, 24);
    wav.writeUInt32LE(rate * channels * 2, 28);
    for (let i = 0; i < frames; i++) {
      for (let c = 0; c < channels; c++)
        wav.writeInt16LE(
          Math.round(sample(i / rate - offset, c) * 32767),
          44 + 2 * (i * channels + c),
        );
    }
    const filePath = path.join(root, name + ".wav");
    await writeFile(filePath, wav);
    return {
      filePath,
      expectedFileFingerprint: hash(wav),
      fileStartSeconds: 2 - offset,
    };
  }
  const args = {
    mode: "separateLead",
    rightsConfirmed: true,
    outputDirectory: root,
    startSeconds: 2,
    endSeconds: 3,
    guide: await source("guide", (s) => -0.7 * tone(s, 220), 1, 44100, 0.5),
    mixture: await source("mix", (s) => 0.3 * tone(s, 220) + 0.4 * tone(s, 335)),
  };
  const run = (fields = {}, preview = false) =>
    command.invoke({ ...args, ...fields }, { preview, signal }) as ReturnType<
      typeof exportLeadSeparation
    >;
  return { args, root, source, run, command };
}

test("a pitch-only guide selects mixture phase, rejects doubles and preserves the entire stereo sum", async (t) => {
  const { root, args, run, source } = await fixture(t);
  const mixture = await source(
    "stereo",
    (s, c) =>
      0.35 * tone(s, 220) + 0.15 * tone(s, 440) +
      0.24 * tone(s, 335) + (c ? -0.22 : 0.22) * tone(s, 660),
    2,
    48000,
  );
  const fields = { mixture, peakCeilingDbtp: -9 };
  const before = await readdir(root);
  const preview = await run(fields, true);
  assert.equal(preview.wrote, false);
  assert.deepEqual(await readdir(root), before);
  const result = await run(fields);
  assert.ok("verified" in result && result.verified);
  assert.equal(result.changedCount, 2);
  assert.equal(result.requiresReview, true);
  assert.equal(result.sources.guide.startFrame, 22050);
  assert.ok(result.coverage.supportedFraction > 0.95);
  assert.ok(result.gainDb < 0);
  assert.ok(result.recombined.estimatedTruePeakDbtp! <= -9);
  assert.ok(result.recombined.maxSumError <= 2 ** -23);
  assert.equal(JSON.stringify(result).includes(root), false);
  assert.deepEqual(result.files.map((f) => f.id), ["lead", "residual"]);
  const gain = 10 ** (result.gainDb / 20);
  const input = await readWaveWindow(mixture.filePath, 0, 1);
  const outputs = [];
  for (const [i, file] of result.files.entries()) {
    assert.equal(file.fileFingerprint, preview.files[i]!.fileFingerprint);
    assert.ok(file.estimatedTruePeakDbtp! <= -9);
    const wav = await readWaveWindow(path.join(root, file.name), 0, 1, file.fileFingerprint);
    assert.equal(wav.bitsPerSample, 24);
    assert.equal(wav.totalFrames, 48000);
    assert.equal(wav.pcm.length, 2);
    outputs.push(wav.pcm);
  }
  const [lead, residual] = outputs;
  for (const [c, channel] of input.pcm.entries()) {
    let error = 0;
    for (let i = 0; i < channel.length; i++) {
      const x = lead![c]![i]!;
      const y = residual![c]![i]!;
      assert.ok(Math.abs(x + y - gain * channel[i]!) <= 2 ** -23);
      const target = 0.35 * tone(i / 48000, 220) + 0.15 * tone(i / 48000, 440);
      error += (x / gain - target) ** 2;
    }
    assert.ok(Math.sqrt(error / channel.length) < 0.04);
  }
  const again = await run(fields);
  for (const [i, file] of result.files.entries()) {
    assert.notEqual(again.files[i]!.name, file.name);
    assert.equal(hash(await readFile(path.join(root, file.name))), file.fileFingerprint);
  }
  for (const file of [mixture, args.guide])
    assert.equal(hash(await readFile(file.filePath)), file.expectedFileFingerprint);
});

test("mono coverage follows guide rests and flags incompatible or absent evidence", async (t) => {
  const { run, source, root } = await fixture(t);
  const guide = await source("partial", (s) => s < 0.5 ? tone(s, 220) : 0);
  const result = await run({ guide });
  const { supportedFraction, unvoicedGuide } = result.coverage;
  assert.ok(supportedFraction > 0.4 && supportedFraction < 0.6);
  assert.ok(unvoicedGuide > 0);
  const lead = await readWaveWindow(path.join(root, result.files[0]!.name), 0, 1);
  assert.equal(lead.pcm.length, 1);
  for (let i = 800; i < 3200; i++)
    assert.ok(Math.abs(lead.pcm[0]![i]! - 0.3 * tone(i / 8000, 220)) < 0.04);
  assert.ok(lead.pcm[0]!.subarray(5000).every((x) => x === 0));
  const silent = await source("quiet", () => 0);
  let seed = 123;
  const noise = await source("noise", () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32 - 0.5;
  });
  const weak = await run({ mixture: noise }, true);
  assert.ok(weak.coverage.supportedFraction < 0.1);
  assert.ok(weak.coverage.lowEvidence);
  const unrelated = await source("unrelated", (s) => tone(s, 523));
  const conflict = await source("conflict", (s, c) => tone(s, c ? 220 : 330), 2);
  for (const fields of [{ guide: silent }, { guide: conflict }, { mixture: silent }]) {
    const check = await run(fields, true);
    assert.equal(check.coverage.lowEvidence, true);
    assert.equal(check.files[0]!.peakDbfs, null);
  }
  assert.equal((await run({ guide: unrelated }, true)).coverage.lowEvidence, true);
});

test("separation requires explicit mode, authorization, pinned files and a common bounded interval", async (t) => {
  const { root, args, run, command } = await fixture(t);
  const before = await readdir(root);
  for (const fields of [
    { rightsConfirmed: false },
    { mode: undefined },
    { sources: [] },
    { blind: true },
    { peakCeilingDbtp: 0 },
    { guide: args.mixture },
    { guide: { filePath: args.guide.filePath } },
    { mixture: { filePath: args.mixture.filePath } },
  ]) await assert.rejects(run(fields), { code: "INVALID_ARGUMENT" });
  for (const key of ["mixture", "guide"] as const)
    await assert.rejects(
      run({ [key]: { ...args[key], expectedFileFingerprint: "0".repeat(64) } }),
      { code: "AUDIO_FILE_CHANGED" },
    );
  await assert.rejects(run({ endSeconds: 3.1 }), { code: "INVALID_AUDIO_WINDOW" });
  await assert.rejects(run({ outputDirectory: "." }), { code: "INVALID_RENDER_TARGET" });
  await assert.rejects(
    command.invoke(args, { preview: false, signal: AbortSignal.abort() }),
    { code: "BRIDGE_CANCELLED" },
  );
  assert.deepEqual(await readdir(root), before);
});

test("local peak evidence rejects adjacent pitches but retains small offsets", async (t) => {
  const { source, run } = await fixture(t);
  function voiced(name: string, hz: number) {
    return source(
      name,
      (s) =>
        0.4 * tone(s, hz) +
        0.15 * tone(s, 2 * hz) +
        0.08 * tone(s, 3 * hz),
      1,
      48000,
    );
  }
  const guide = await voiced("reference", 110);
  for (const hz of [123.47, 116.54, 103.83, 111.5, 109]) {
    const mixture = await voiced("voice-" + hz, hz);
    const { coverage, files } = await run({ mixture, guide }, true);
    const rms = 10 ** ((files[0]!.rmsDbfs ?? -Infinity) / 20);
    const ratio = rms / Math.sqrt((0.4 ** 2 + 0.15 ** 2 + 0.08 ** 2) / 2);
    t.diagnostic(
      `${hz} Hz, ${coverage.supported}/${coverage.windows} supported, lead/input RMS ${ratio.toFixed(4)}`,
    );
    assert.equal(coverage.windows, 47);
    if (Math.abs(hz - 110) > 5) {
      assert.equal(coverage.lowEvidence, true);
      assert.ok(coverage.supportedFraction < 0.05);
      assert.ok(ratio < 0.05);
    } else {
      assert.ok(coverage.supportedFraction > 0.95);
      assert.ok(ratio > 0.9);
    }
  }
});

test("a matched fundamental cannot authorize a neighboring upper partial", async (t) => {
  const { source, run, root } = await fixture(t);
  const guide = await source("low", (s) => 0.4 * tone(s, 110), 1, 48000);
  const mixture = await source(
    "other-partial",
    (s) => 0.4 * tone(s, 110) + 0.3 * tone(s, 233.08),
    1,
    48000,
  );
  const { files, coverage } = await run({ guide, mixture });
  assert.ok(coverage.supportedFraction > 0.95);
  const { pcm } = await readWaveWindow(path.join(root, files[0]!.name), 0, 1);
  let error = 0;
  for (let i = 0; i < 48000; i++)
    error += (pcm[0]![i]! - 0.4 * tone(i / 48000, 110)) ** 2;
  assert.ok(Math.sqrt(error / 48000) < 0.03);
});

test("hard-linked mixture and guide are rejected even under different paths", async (t) => {
  const { root, args, run } = await fixture(t);
  const alias = path.join(root, "alias.wav");
  const copy = path.join(root, "copy.wav");
  await link(args.mixture.filePath, alias);
  await copyFile(args.mixture.filePath, copy);
  const before = await readdir(root);
  const guide = { ...args.mixture, filePath: alias };
  for (const preview of [true, false])
    await assert.rejects(run({ guide }, preview), { code: "INVALID_ARGUMENT" });
  // Equal bytes alone do not establish identity.
  await run({ guide: { ...guide, filePath: copy } }, true);
  assert.deepEqual(await readdir(root), before);
});

test("sub-frame requested edges round-trip through both exported WAV clocks", async (t) => {
  const { root, run } = await fixture(t);
  const request = { startSeconds: 2.00008, endSeconds: 2.99992 };
  const result = await run(request);
  assert.deepEqual(result.requestedWindow, request);
  assert.ok(result.startSeconds > request.startSeconds);
  assert.ok(result.endSeconds < request.endSeconds);
  for (const f of result.files) {
    const readback = await readMappedWave(
      path.join(root, f.name),
      () => result,
      f.fileFingerprint,
    );
    assert.equal(readback.startFrame, 0);
    assert.equal(readback.endFrame, f.frames);
  }
});
