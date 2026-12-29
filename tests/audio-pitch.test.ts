import assert from "node:assert/strict";
import test from "node:test";
import { trackVocalPitch } from "../src/audio/pitch.js";
import type { VocalFrame } from "../src/audio/voice-types.js";

const defaults = { minHz: 65, maxHz: 1050, hopMs: 20 };
const wide = { minHz: 50, maxHz: 1600, hopMs: 10 };

function signal(rate: number, hz: number, harmonics = [0.5], seconds = 0.16) {
  return Float64Array.from({ length: Math.round(rate * seconds) }, (_, i) => {
    const phase = (2 * Math.PI * i * hz) / rate;
    return harmonics.reduce(
      (sum, a, k) => sum + a * Math.sin((k + 1) * phase),
      0,
    );
  });
}

function assertPitch(frames: VocalFrame[], hz: number, tolerance = 0.005) {
  assert.ok(frames.length);
  for (const frame of frames) {
    assert.ok(
      frame.f0Hz !== null && Math.abs(frame.f0Hz / hz - 1) <= tolerance,
      `expected ${hz} Hz, got ${frame.f0Hz} at ${frame.timeSeconds}s`,
    );
    assert.ok(frame.confidence >= 0.8 && frame.confidence <= 1);
  }
}

function assertUnvoiced(frames: VocalFrame[]) {
  assert.ok(frames.length);
  for (const frame of frames) {
    assert.equal(frame.f0Hz, null);
    assert.equal(frame.confidence, 0);
  }
}

test("frame centers start at zero and exclude the clip end", () => {
  const rate = 44100;
  const frames = trackVocalPitch([new Float64Array(4411)], rate, defaults);
  assert.deepEqual(
    frames.map((f) => f.timeSeconds),
    [0, 0.02, 0.04, 0.06, 0.08, 0.1],
  );
  assert.ok(frames.every((f) => f.rmsDbfs === null));
  assertUnvoiced(frames);
  assert.deepEqual(trackVocalPitch([new Float64Array(0)], rate, defaults), []);
  const slow = trackVocalPitch([new Float64Array(8820)], rate, {
    ...defaults,
    hopMs: 100,
  });
  assert.deepEqual(
    slow.map((f) => f.timeSeconds),
    [0, 0.1],
  );
});

test("pure periodic signals cover both frequency limits and fractional lags", () => {
  for (const rate of [8000, 11025, 44100, 48000, 192000]) {
    for (const hz of [50, 65, 147.3, 443.7, 1050, 1510, 1600]) {
      assertPitch(trackVocalPitch([signal(rate, hz)], rate, wide), hz);
    }
  }
});

test("dominant second harmonic, missing fundamental and DC offset", () => {
  const rate = 44100;
  for (const harmonics of [
    [0.14, 0.7],
    [0, 0.55, 0.25],
    [0.1, 0.05, 0.35, 0.2, 0.1],
  ]) {
    const data = signal(rate, 197.8, harmonics).map((x) => x + 0.1);
    assertPitch(trackVocalPitch([data], rate, defaults), 197.8);
  }
});

test("opposite polarity channels retain pitch and broadband RMS", () => {
  const rate = 48000;
  const tone = signal(rate, 250);
  const options = { ...defaults, minHz: 100 };
  const frames = trackVocalPitch([tone, tone.map((x) => -x)], rate, options);
  assertPitch(frames, 250);
  for (const frame of frames) {
    assert.ok(
      frame.rmsDbfs !== null &&
        Math.abs(frame.rmsDbfs - 10 * Math.log10(0.125)) < 1e-8,
    );
  }
  const right = trackVocalPitch(
    [new Float64Array(tone.length), tone],
    rate,
    options,
  );
  assertPitch(right, 250);
  assert.ok(Math.abs(right[0]!.rmsDbfs! - 10 * Math.log10(0.0625)) < 1e-8);
});

test("DC, short clips, faint signals and aperiodic noise stay unvoiced", () => {
  const rate = 48000;
  let seed = 42;
  const tone = signal(rate, 305);
  const noise = Float64Array.from({ length: tone.length }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32 - 0.5;
  });
  for (const data of [
    noise,
    noise.map((x) => x * 1e-5),
    noise.map(() => 0.2),
    signal(rate, 200, [1e-5]),
    signal(rate, 500, [0.5], 0.005),
  ]) {
    const frames = trackVocalPitch([data], rate, defaults);
    assertUnvoiced(frames);
    assert.ok(frames.every((f) => Number.isFinite(f.rmsDbfs)));
  }
  assertPitch(
    trackVocalPitch([tone.map((x, i) => x + 0.2 * noise[i]!)], rate, defaults),
    305,
  );
});

test("rejects frequencies outside the search interval without octave folding", () => {
  for (const hz of [95, 1300, 7600]) {
    assertUnvoiced(
      trackVocalPitch([signal(48000, hz)], 48000, { ...defaults, minHz: 120 }),
    );
  }
});

test("high harmonics between sampled lags do not produce subharmonics", () => {
  for (const hz of [843, 921, 947]) {
    for (const harmonics of [
      [0.14, 0.7],
      [0, 0.4, 0.3],
    ]) {
      assertPitch(
        trackVocalPitch([signal(8000, hz, harmonics)], 8000, wide),
        hz,
      );
    }
  }
});

test("rejects unsupported ranges, inconsistent channels and oversized clips", () => {
  const data = new Float64Array(80);
  for (const override of [
    { minHz: 49 },
    { minHz: 501 },
    { maxHz: 65 },
    { maxHz: 1601 },
    { hopMs: 0 },
    { hopMs: 101 },
  ]) {
    assert.throws(
      () => trackVocalPitch([data], 8000, { ...defaults, ...override }),
      RangeError,
    );
  }
  assert.throws(() => trackVocalPitch([data], 7999, defaults), RangeError);
  assert.throws(
    () => trackVocalPitch([data, data.subarray(1)], 8000, defaults),
    RangeError,
  );
  assert.throws(
    () => trackVocalPitch([new Float64Array(240001)], 8000, defaults),
    RangeError,
  );
});

test("pitch and RMS return to null in a silent region", () => {
  const rate = 16000;
  const data = signal(rate, 500);
  data.fill(0, data.length / 2);
  const frames = trackVocalPitch([data], rate, { ...defaults, minHz: 500 });
  assertPitch(frames.slice(0, 3), 500);
  assertUnvoiced(frames.slice(5));
  assert.ok(frames.slice(5).every((f) => f.rmsDbfs === null));
});
