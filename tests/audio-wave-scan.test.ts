import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { prepareRender, waitForRender } from "../src/audio/render-files.js";
import {
  readMappedWave,
  readWaveWindow,
  verifyWaveWindow,
} from "../src/audio/wave.js";
import { pinIpcSession, runWithIpcRequest } from "../src/ipc/request-context.js";
import { silence } from "./fixtures/pcm.js";

const blockBytes = 256 * 1024;
const frames = 262_144; // Four blocks of stereo PCM16 at four bytes per frame.
const selection = { startSeconds: 0, endSeconds: 1 };

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(process.cwd(), ".wave-scan-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = await prepareRender(dir, ["test"]);
  const file = target.paths[0]!;
  const bytes = silence(2, frames);
  await writeFile(file, bytes);
  return { target, file, bytes };
}

// Interrupt at a deterministic I/O boundary, independent of disk and timer speed.
async function interruptRead(
  t: TestContext,
  file: string,
  interrupt: () => void,
  shortRead = false,
) {
  const probe = await open(file, "r");
  const proto = Object.getPrototypeOf(probe);
  await probe.close();
  const original = proto.read;
  let reader: typeof probe | undefined;
  let extra = 0;
  t.mock.method(
    proto,
    "read",
    async function (
      this: typeof probe,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number,
    ) {
      assert.ok(length <= blockBytes);
      const count = shortRead && position === 44 ? 7 : length;
      const result = await original.call(this, buffer, offset, count, position);
      if (reader) extra += result.bytesRead;
      if (position === 44) {
        reader = this;
        interrupt();
      }
      return result;
    },
  );
  return () => {
    assert.equal(reader?.fd, -1);
    assert.equal(extra, 0);
  };
}

test("request cancellation stops a mapped scan after the first data block", async (t) => {
  const { file } = await fixture(t);
  const controller = new AbortController();
  const verify = await interruptRead(t, file, () => controller.abort());
  await assert.rejects(
    runWithIpcRequest(controller.signal, () =>
      readMappedWave(file, () => selection),
    ),
    { code: "BRIDGE_CANCELLED" },
  );
  verify();
});

test("a cancelled short read is never retried", async (t) => {
  const { file } = await fixture(t);
  const controller = new AbortController();
  const verify = await interruptRead(t, file, () => controller.abort(), true);
  await assert.rejects(
    readWaveWindow(file, 0, 1, undefined, { signal: controller.signal }),
    { code: "BRIDGE_CANCELLED" },
  );
  verify();
});

test("session invalidation keeps its distinct error during a scan", async (t) => {
  const { file } = await fixture(t);
  const session = new AbortController();
  const verify = await interruptRead(t, file, () => session.abort());
  await assert.rejects(
    runWithIpcRequest(undefined, () => {
      pinIpcSession({ token: "test", invalidated: session.signal });
      return readWaveWindow(file, 0, 1);
    }),
    { code: "SYNTHV_SESSION_CHANGED" },
  );
  verify();
});

test("the WAV deadline includes time elapsed before the scan", async (t) => {
  const { file } = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const verify = await interruptRead(t, file, () => {
    now += 5000;
  });
  await assert.rejects(
    runWithIpcRequest(undefined, () => {
      now += 5000;
      return readWaveWindow(file, 0, 1, undefined, { timeoutMs: 10000 });
    }),
    { code: "BRIDGE_TIMEOUT" },
  );
  verify();
});

test("long render waits do not expire local reads without an explicit timeout", async (t) => {
  const { file } = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  await runWithIpcRequest(undefined, async () => {
    now += 40_000;
    const wave = await readWaveWindow(file, 0, 1);
    assert.equal(wave.endFrame, 8000);
  });
});

for (const code of ["BRIDGE_CANCELLED", "BRIDGE_TIMEOUT"]) {
  test(`render verification stops inside the payload on ${code}`, async (t) => {
    const { file, target } = await fixture(t);
    const controller = new AbortController();
    let now = 0;
    t.mock.method(performance, "now", () => now);
    const verify = await interruptRead(t, file, () => {
      if (code === "BRIDGE_CANCELLED") controller.abort();
      else now = 10000;
    });
    await assert.rejects(
      waitForRender(target, selection, {
        timeoutMs: 10000,
        signal: controller.signal,
        settleMs: 0,
      }),
      { code },
    );
    verify();
  });
}

test("render verification hashes all bytes without decoding integer PCM", async (t) => {
  const { file, bytes, target } = await fixture(t);
  bytes.writeInt16LE(-1, bytes.length - 2);
  await writeFile(file, bytes);
  const decode = t.mock.method(Buffer.prototype, "readIntLE");
  const files = await waitForRender(target, selection, {
    timeoutMs: 10000,
    signal: new AbortController().signal,
    settleMs: 0,
  });
  assert.equal(decode.mock.callCount(), 0);
  assert.deepEqual(files, [
    {
      filePath: file,
      fileFingerprint: createHash("sha256").update(bytes).digest("hex"),
      channels: 2,
      sampleRate: 8000,
      bitsPerSample: 16,
      totalFrames: frames,
    },
  ]);
  const verify = (start: number) =>
    verifyWaveWindow(file, start, start + 1, () => {});
  assert.equal((await verify(0)).hasSignal, false);
  assert.equal((await verify(frames / 8000 - 1)).hasSignal, true);
});

test("verification sees a 24-bit sample split across blocks and hashes padding", async (t) => {
  const { file } = await fixture(t);
  const split = Math.floor(blockBytes / 3);
  const size = (split + 2) * 3;
  const bytes = silence(1, (size + 1) / 2);
  bytes.writeUInt32LE(24000, 28);
  bytes.writeUInt16LE(3, 32);
  bytes.writeUInt16LE(24, 34);
  bytes.writeUInt32LE(size, 40);
  bytes[44 + blockBytes] = 1;
  await writeFile(file, bytes);
  const result = await verifyWaveWindow(
    file,
    split / 8000,
    (split + 1) / 8000,
    () => {},
  );
  assert.equal(result.hasSignal, true);
  assert.equal(
    result.fileFingerprint,
    createHash("sha256").update(bytes).digest("hex"),
  );
});

test("float verification distinguishes signed zero and rejects nonfinite samples outside the window", async (t) => {
  const { file, bytes } = await fixture(t);
  bytes.writeUInt16LE(3, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt16LE(32, 34);
  bytes.writeFloatLE(-0, 44);
  bytes.writeUInt32LE(1, 44 + 8000 * 4);
  await writeFile(file, bytes);
  const decode = t.mock.method(Buffer.prototype, "readFloatLE");
  const verify = (start: number) =>
    verifyWaveWindow(file, start, start + 1, () => {});
  assert.equal((await verify(0)).hasSignal, false);
  assert.equal((await verify(1)).hasSignal, true);
  assert.equal(decode.mock.callCount(), 0);
  bytes.writeFloatLE(NaN, bytes.length - 4);
  await writeFile(file, bytes);
  await assert.rejects(verify(1), { code: "MALFORMED_WAV" });
});
