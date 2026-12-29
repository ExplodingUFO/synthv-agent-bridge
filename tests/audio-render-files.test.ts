import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  appendFile,
  link,
  mkdir,
  mkdtemp,
  open,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { prepareRender, waitForRender } from "../src/audio/render-files.js";
import { BridgeError } from "../src/errors.js";

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(process.cwd(), ".render-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function silence(channels = 1, frames = 800) {
  const size = frames * channels * 2;
  const bytes = Buffer.alloc(44 + size);
  bytes.write("RIFF");
  bytes.writeUInt32LE(36 + size, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(channels, 22);
  bytes.writeUInt32LE(8000, 24);
  bytes.writeUInt32LE(16000 * channels, 28);
  bytes.writeUInt16LE(channels * 2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(size, 40);
  return bytes;
}

const selection = { startSeconds: 0.05, endSeconds: 0.1 };
const options = {
  signal: new AbortController().signal,
  timeoutMs: 2000,
  settleMs: 10,
  pollMs: 5,
};

function fails(code: string) {
  return (error: unknown) => {
    assert.ok(error instanceof BridgeError);
    assert.equal(error.code, code);
    assert.doesNotMatch(error.message, /render-test-/);
    return true;
  };
}

test("plans fresh exact paths without creating anything or accepting substituted paths", async (t) => {
  const dir = await fixture(t);
  const names = ["QA_B", "MixDown"];
  const target = await prepareRender(dir, names);
  assert.match(target.prefix, /^[A-Za-z0-9]+$/);
  assert.notEqual((await prepareRender(dir, names)).prefix, target.prefix);
  assert.deepEqual(
    target.paths,
    names.map((name) => path.join(dir, target.prefix + "_" + name + ".wav")),
  );
  assert.deepEqual(await readdir(dir), []);
  await assert.rejects(
    waitForRender(
      { ...target, paths: [path.join(dir, "other.wav")] },
      selection,
      options,
    ),
    fails("INVALID_RENDER_TARGET"),
  );
});

test("rejects unsafe, missing and ambiguous destinations before polling", async (t) => {
  const dir = await fixture(t);
  const file = path.join(dir, "regular");
  await writeFile(file, "");
  for (const folder of [
    "relative",
    "file:///tmp",
    "//host/share",
    dir + "/../" + path.basename(dir),
    dir + "/.",
    dir + "\n",
    file,
    path.join(dir, "missing"),
  ])
    await assert.rejects(
      prepareRender(folder, ["MixDown"]),
      fails("INVALID_RENDER_TARGET"),
    );
  for (const names of [
    [],
    [""],
    ["a", "A"],
    ["é", "e\u0301"],
    ["../x"],
    ["x\\y"],
    ["a/b"],
    ["a:b"],
    ["a\0"],
    ["a\n"],
    ["a."],
    ["a "],
    ["x".repeat(256)],
  ])
    await assert.rejects(
      prepareRender(dir, names),
      fails("INVALID_RENDER_TARGET"),
    );
});

async function onWaveHeader(
  t: TestContext,
  file: string,
  callback: () => Promise<void>,
) {
  const probe = await open(file, "r");
  const proto = Object.getPrototypeOf(probe);
  await probe.close();
  const original = proto.read;
  t.mock.method(
    proto,
    "read",
    async function (this: typeof probe, ...args: unknown[]) {
      if (args[3] === 0) await callback();
      return original.apply(this, args);
    },
  );
}

test("rejects an earlier stem replaced while verifying a later stem", async (t) => {
  const dir = await fixture(t);
  const target = await prepareRender(dir, ["a", "b"]);
  for (const file of target.paths) await writeFile(file, silence());
  const replacement = path.join(dir, "next.wav");
  await writeFile(replacement, silence());
  let headers = 0;
  await onWaveHeader(t, target.paths[0]!, async () => {
    if (++headers === 2) await rename(replacement, target.paths[0]!);
  });
  await assert.rejects(
    waitForRender(target, selection, options),
    fails("AUDIO_FILE_CHANGED"),
  );
});

test("waits for paused chunk writes and returns only full hashes and metadata in request order", async (t) => {
  const dir = await fixture(t);
  const target = await prepareRender(dir, ["QA_B", "MixDown"]);
  const waves = [silence(2), silence()];
  const unrelated = path.join(dir, "other.wav");
  await writeFile(unrelated, silence());
  await writeFile(target.paths[1]!, waves[1]!);
  await writeFile(target.paths[0]!, waves[0]!.subarray(0, 80));
  let headers = 0;
  await onWaveHeader(t, target.paths[0]!, async () => {
    headers++;
  });
  const [files] = await Promise.all([
    waitForRender(target, selection, options),
    (async () => {
      await sleep(80);
      await appendFile(target.paths[0]!, waves[0]!.subarray(80));
    })(),
  ]);
  // At most one incomplete attempt, plus the two complete reads.
  assert.ok(headers <= 3);
  assert.deepEqual(
    files,
    waves.map((bytes, i) => ({
      filePath: target.paths[i],
      fileFingerprint: createHash("sha256").update(bytes).digest("hex"),
      sampleRate: 8000,
      totalFrames: 800,
      channels: 2 - i,
      bitsPerSample: 16,
    })),
  );
  assert.deepEqual(
    (await readdir(dir)).sort(),
    [...target.paths, unrelated].map((p) => path.basename(p)).sort(),
  );
});

test("rejects directory links, nested aliases, nonregular outputs and hard links", async (t) => {
  const dir = await fixture(t);
  const real = path.join(dir, "real");
  const alias = path.join(dir, "alias");
  await mkdir(path.join(real, "child"), { recursive: true });
  await symlink(real, alias, "junction");
  for (const folder of [alias, path.join(alias, "child")])
    await assert.rejects(
      prepareRender(folder, ["a"]),
      fails("INVALID_RENDER_TARGET"),
    );
  const other = path.join(dir, "other.wav");
  await writeFile(other, silence());
  for (const kind of ["directory", "hard", "symbolic"]) {
    const target = await prepareRender(dir, ["a"]);
    const file = target.paths[0]!;
    if (kind === "directory") await mkdir(file);
    else if (kind === "hard") await link(other, file);
    else await symlink(real, file, "junction");
    await assert.rejects(
      waitForRender(target, selection, options),
      fails("INVALID_RENDER_TARGET"),
    );
  }
});

test("detects a real directory exchanged after planning", async (t) => {
  const dir = await fixture(t);
  const folder = path.join(dir, "output");
  await mkdir(folder);
  const target = await prepareRender(folder, ["a"]);
  await rename(folder, folder + "-old");
  await mkdir(folder);
  await writeFile(target.paths[0]!, silence());
  await assert.rejects(
    waitForRender(target, selection, options),
    fails("AUDIO_FILE_CHANGED"),
  );
});

test("requires every exact path and honors cancellation even during a long poll", async (t) => {
  const dir = await fixture(t);
  const target = await prepareRender(dir, ["a", "b"]);
  await writeFile(target.paths[0]!, silence());
  await writeFile(target.paths[1]! + ".wav", silence());
  await assert.rejects(
    waitForRender(target, selection, { ...options, timeoutMs: 60 }),
    fails("BRIDGE_TIMEOUT"),
  );
  const controller = new AbortController();
  const wait = () =>
    waitForRender(target, selection, {
      ...options,
      signal: controller.signal,
      pollMs: 1000,
    });
  const pending = assert.rejects(wait(), fails("BRIDGE_CANCELLED"));
  await sleep(20);
  controller.abort();
  await pending;
  await assert.rejects(wait(), fails("BRIDGE_CANCELLED"));
});

test("retains the stable WAV failure, including a window exceeding the source", async (t) => {
  const dir = await fixture(t);
  for (const [bytes, code] of [
    [silence(1, 799), "INVALID_AUDIO_WINDOW"],
    [silence().subarray(0, 50), "MALFORMED_WAV"],
  ] as const) {
    const target = await prepareRender(dir, ["a"]);
    await writeFile(target.paths[0]!, bytes);
    await assert.rejects(
      waitForRender(target, selection, { ...options, timeoutMs: 120 }),
      fails(code),
    );
  }
});
