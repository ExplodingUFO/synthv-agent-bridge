import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  open,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { readWaveWindow } from "../src/audio/wave.js";
import { BridgeError, toPublicError } from "../src/errors.js";

async function fixture(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(process.cwd(), ".wave-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return path.join(dir, "private-test.WAV");
}

function chunk(id: string, bytes: Buffer): Buffer {
  const out = Buffer.alloc(8 + bytes.length + (bytes.length & 1));
  out.write(id);
  out.writeUInt32LE(bytes.length, 4);
  bytes.copy(out, 8);
  return out;
}

function riff(...chunks: Buffer[]): Buffer {
  return chunk("RIFF", Buffer.concat([Buffer.from("WAVE"), ...chunks]));
}

function fmt(
  bits = 16,
  channels = 1,
  floating = false,
  extended = false,
  rate = 8000,
): Buffer {
  const bytes = Buffer.alloc(extended ? 40 : 16);
  const align = (channels * bits) / 8;
  bytes.writeUInt16LE(extended ? 0xfffe : floating ? 3 : 1, 0);
  bytes.writeUInt16LE(channels, 2);
  bytes.writeUInt32LE(rate, 4);
  bytes.writeUInt32LE(rate * align, 8);
  bytes.writeUInt16LE(align, 12);
  bytes.writeUInt16LE(bits, 14);
  if (extended) {
    bytes.writeUInt16LE(22, 16);
    bytes.writeUInt16LE(bits, 18);
    bytes.writeUInt32LE(channels === 1 ? 4 : 3, 20);
    bytes.writeUInt32LE(floating ? 3 : 1, 24);
    Buffer.from("00001000800000aa00389b71", "hex").copy(bytes, 28);
  }
  return chunk("fmt ", bytes);
}

function fact(frames: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(frames);
  return chunk("fact", bytes);
}

function fails(code: string) {
  return (error: unknown) => {
    assert.ok(error instanceof BridgeError);
    assert.equal(error.code, code);
    assert.doesNotMatch(
      JSON.stringify(toPublicError(error)),
      /private-test|wave-test-/u,
    );
    assert.equal(error.details, undefined);
    return true;
  };
}

test("integer PCM slices round endpoints to nearest frames and retain exact interleaved bytes", async (t) => {
  const file = await fixture(t);
  for (const bits of [16, 24, 32]) {
    for (const channels of [1, 2]) {
      for (const extended of [false, true]) {
        const width = bits / 8;
        const align = channels * width;
        const scale = 2 ** (bits - 1);
        const data = Buffer.alloc(5 * align);
        const values = [0, -scale, -1, scale - 1, 0];
        values.forEach((value, i) => data.writeIntLE(value, i * align, width));
        const format = fmt(bits, channels, false, extended);
        const source = riff(
          chunk("JUNK", Buffer.of(9)),
          format,
          chunk("data", data),
          chunk("LIST", Buffer.from("INFO")),
        );
        await writeFile(file, source);
        const result = await readWaveWindow(file, 0.5 / 8000, 4.49 / 8000);
        assert.deepEqual(result, {
          startFrame: 1,
          endFrame: 4,
          totalFrames: 5,
          sampleRate: 8000,
          bitsPerSample: bits,
          fileFingerprint: createHash("sha256").update(source).digest("hex"),
          wav: riff(format, chunk("data", data.subarray(align, 4 * align))),
          pcm: [
            Float64Array.of(-1, -1 / scale, 1 - 1 / scale),
            ...(channels === 2 ? [new Float64Array(3)] : []),
          ],
        });
      }
    }
  }
});

test("float32 slices preserve signed zero, subnormals and finite overs, and update fact", async (t) => {
  const file = await fixture(t);
  for (const extended of [false, true]) {
    for (const channels of [1, 2]) {
      const format = fmt(32, channels, true, extended);
      const data = Buffer.alloc(16 * channels);
      [0, -0, 2 ** -149, -1.25].forEach((v, i) =>
        data.writeFloatLE(v, i * channels * 4),
      );
      await writeFile(file, riff(format, fact(4), chunk("data", data)));
      const result = await readWaveWindow(file, 1 / 8000, 4 / 8000);
      assert.deepEqual(result.pcm[0], Float64Array.of(-0, 2 ** -149, -1.25));
      if (channels === 2) assert.deepEqual(result.pcm[1], new Float64Array(3));
      assert.deepEqual(
        result.wav,
        riff(format, fact(3), chunk("data", data.subarray(4 * channels))),
      );
      await writeFile(file, result.wav);
      const again = await readWaveWindow(file, 0, 3 / 8000);
      assert.deepEqual(again.pcm, result.pcm);
      assert.deepEqual(again.wav, result.wav);
    }
  }
});

test("a split 24-bit sample is lossless and SHA-256 covers bytes outside the requested window", async (t) => {
  const file = await fixture(t);
  const frames = Math.floor((256 * 1024) / 3);
  const bytes = Buffer.alloc(3 * (frames + 2));
  bytes.writeIntLE(-1234567, frames * 3, 3);
  const source = riff(
    fmt(24),
    chunk("data", bytes),
    chunk("JUNK", Buffer.alloc(300_000)),
  );
  await writeFile(file, source);
  const start = frames / 8000;
  const end = (frames + 1) / 8000;
  const fingerprint = createHash("sha256").update(source).digest("hex");
  const result = await readWaveWindow(file, start, end, fingerprint);
  assert.deepEqual(result.pcm, [Float64Array.of(-1234567 / 2 ** 23)]);
  assert.deepEqual(
    result.wav,
    riff(fmt(24), chunk("data", bytes.subarray(-6, -3))),
  );
  source[source.length - 1] = 1;
  await writeFile(file, source);
  for (const guard of [
    fingerprint,
    "",
    "sha256:" + fingerprint,
    "0".repeat(64),
  ]) {
    await assert.rejects(
      readWaveWindow(file, start, end, guard),
      fails("AUDIO_FILE_CHANGED"),
    );
  }
  assert.notEqual(
    (await readWaveWindow(file, start, end)).fileFingerprint,
    fingerprint,
  );
});

test("rejects invalid windows including fractional EOF overshoot, silent rounding to zero and caps", async (t) => {
  const file = await fixture(t);
  await writeFile(
    file,
    riff(fmt(), chunk("data", Buffer.alloc(8000 * 31 * 2))),
  );
  for (const [start, end] of [
    [-1, 1],
    [0, NaN],
    [NaN, 1],
    [0, Infinity],
    [0, 0],
    [2, 1],
    [0, 0.49 / 8000],
    [2, 31 + 0.01 / 8000],
    [0, 30.00001],
    [1, 32],
  ] as const) {
    await assert.rejects(
      readWaveWindow(file, start, end),
      fails("INVALID_AUDIO_WINDOW"),
    );
  }
  assert.equal((await readWaveWindow(file, 1, 31)).pcm[0]?.length, 240_000);
  await writeFile(
    file,
    riff(fmt(), chunk("data", Buffer.alloc(8000 * 33 * 2))),
  );
  assert.equal((await readWaveWindow(file, 2.2, 32.2)).pcm[0]?.length, 240_000);
  await writeFile(
    file,
    riff(
      fmt(16, 1, false, false, 96_000),
      chunk("data", Buffer.alloc(4_000_002)),
    ),
  );
  await assert.rejects(
    readWaveWindow(file, 0, 2_000_001 / 96_000),
    fails("INVALID_AUDIO_WINDOW"),
  );
  assert.equal(
    (await readWaveWindow(file, 0, 2_000_000 / 96_000)).endFrame,
    2_000_000,
  );
  await truncate(file, 512 * 1024 * 1024 + 1);
  await assert.rejects(
    readWaveWindow(file, 0, 1),
    fails("AUDIO_FILE_TOO_LARGE"),
  );
});

test("rejects invalid RIFF boundaries, ambiguous layout, broken format fields and non-finite data", async (t) => {
  const file = await fixture(t);
  const format = fmt();
  const data = chunk("data", Buffer.alloc(4));
  const valid = riff(format, data);
  const corrupted = (source: Buffer, index: number) => {
    const bytes = Buffer.from(source);
    bytes[index] = bytes[index]! ^ 0x80;
    return bytes;
  };
  const ext = fmt(24, 1, false, true);
  const odd = chunk("data", Buffer.alloc(3));
  const invalid = [
    Buffer.alloc(0),
    valid.subarray(0, -1),
    Buffer.concat([valid, Buffer.alloc(1)]),
    ...[0, 4, 8, 16, 24, 28, 32, 40].map((i) => corrupted(valid, i)),
    riff(),
    riff(format),
    riff(data),
    riff(data, format),
    riff(format, format, data),
    riff(format, data, data),
    riff(format, chunk("data", Buffer.alloc(0))),
    riff(format, chunk("data", Buffer.alloc(1))),
    riff(format, data, Buffer.alloc(2)),
    riff(format, data, fact(1)),
    riff(format, fact(2), data, fact(2)),
    riff(format, data, chunk("LIST", Buffer.from("wavl"))),
    riff(format, data, chunk("fact", Buffer.alloc(2))),
    riff(fmt(24), corrupted(odd, odd.length - 1)),
    riff(chunk("fmt ", Buffer.alloc(14)), data),
    riff(fmt(16, 1, false, false, 0), data),
    ...[24, 26, 28, 47].map((i) => riff(corrupted(ext, i), odd)),
    riff(
      format,
      data,
      ...Array<Buffer>(4095).fill(chunk("JUNK", Buffer.alloc(0))),
    ),
  ];
  for (const sample of [NaN, Infinity, -Infinity]) {
    const floats = Buffer.alloc(8);
    floats.writeFloatLE(sample, 4);
    invalid.push(riff(fmt(32, 1, true), chunk("data", floats)));
  }
  for (const source of invalid) {
    await writeFile(file, source);
    await assert.rejects(
      readWaveWindow(file, 0, 1 / 8000),
      fails("MALFORMED_WAV"),
    );
  }
  for (const unsupported of [
    fmt(8),
    fmt(16, 3),
    fmt(64, 1, true),
    fmt(16, 1, true),
  ]) {
    await writeFile(file, riff(unsupported, data));
    await assert.rejects(
      readWaveWindow(file, 0, 1 / 8000),
      fails("UNSUPPORTED_WAV_FORMAT"),
    );
  }
});

test("only explicit absolute local regular WAV paths are eligible and errors omit paths", async (t) => {
  const file = await fixture(t);
  await assert.rejects(
    readWaveWindow(file, 0, 1),
    fails("AUDIO_FILE_READ_FAILED"),
  );
  const directory = file + ".dir.wav";
  await mkdir(directory);
  for (const name of [
    "private-test.wav",
    "https://localhost/private-test.wav",
    "file://" + file,
    "//server/share/private-test.wav",
    "\\\\server\\private-test.wav",
    file + ".txt",
    file + "\0.wav",
    directory,
  ]) {
    await assert.rejects(
      readWaveWindow(name, 0, 1),
      fails("LOCAL_FILE_REQUIRED"),
    );
  }
  if (process.platform !== "win32") {
    await writeFile(file, riff(fmt(), chunk("data", Buffer.alloc(4))));
    const alias = file + ".link.wav";
    const parent = file + ".parent";
    await symlink(file, alias);
    await symlink(path.dirname(file), parent);
    for (const name of [alias, path.join(parent, path.basename(file))]) {
      await assert.rejects(
        readWaveWindow(name, 0, 1 / 8000),
        fails("LOCAL_FILE_REQUIRED"),
      );
    }
  }
});

test("short reads still hash the complete source and preserve WAVEFORMATEX bytes", async (t) => {
  const file = await fixture(t);
  const format = chunk(
    "fmt ",
    Buffer.concat([fmt().subarray(8), Buffer.alloc(2)]),
  );
  const source = riff(format, chunk("data", Buffer.alloc(80)));
  await writeFile(file, source);
  const probe = await open(file, "r");
  const proto = Object.getPrototypeOf(probe);
  await probe.close();
  const original = proto.read;
  t.mock.method(
    proto,
    "read",
    function (
      this: typeof probe,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number,
    ) {
      return original.call(this, buffer, offset, Math.min(3, length), position);
    },
  );
  const result = await readWaveWindow(file, 0, 40 / 8000);
  assert.deepEqual(result.wav, source);
  assert.equal(
    result.fileFingerprint,
    createHash("sha256").update(source).digest("hex"),
  );
});

test("detects same-size replacement during the read and closes the descriptor", async (t) => {
  const file = await fixture(t);
  const source = riff(fmt(), chunk("data", Buffer.alloc(8)));
  await writeFile(file, source);
  await writeFile(file + ".next", source);
  const probe = await open(file, "r");
  const proto = Object.getPrototypeOf(probe);
  await probe.close();
  const original = proto.read;
  let reader: typeof probe | undefined;
  t.mock.method(
    proto,
    "read",
    async function (this: typeof probe, ...args: unknown[]) {
      const result = await original.apply(this, args);
      reader = this;
      await rename(file + ".next", file);
      return result;
    },
    { times: 1 },
  );
  await assert.rejects(
    readWaveWindow(file, 0, 1 / 8000),
    fails("AUDIO_FILE_CHANGED"),
  );
  assert.equal(reader?.fd, -1);
});
