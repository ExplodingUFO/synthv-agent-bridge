import assert from "node:assert/strict";
import test from "node:test";
import { analyzeSpectrum } from "../src/audio/spectrum.js";

const rate = 48_000;
const size = 4096;

interface Levels {
  silent: boolean;
  peakDbfs: number | null;
  rmsDbfs: number | null;
  centroidHz: number | null;
  dominantFrequenciesHz: number[];
  bandDbfs: (number | null)[];
}

interface Spectrum extends Levels {
  frames: number;
  durationSeconds: number;
  fft: { size: number; binHz: number; hopFrames: number; window: string };
  bandEdgesHz: number[];
  snapshots: (Levels & {
    startFrame: number;
    endFrameExclusive: number;
    startSeconds: number;
    endSeconds: number;
  })[];
}

function analyze(channels: Float64Array[], sampleRate = rate) {
  const result = analyzeSpectrum(channels, sampleRate);
  const json = JSON.stringify(result, (_key, value: unknown) => {
    if (typeof value === "number") assert.ok(Number.isFinite(value));
    return value;
  });
  assert.ok(Buffer.byteLength(json, "utf8") <= 9500);
  return result as unknown as Spectrum;
}

function signal(hz: number, length = rate) {
  return Float64Array.from(
    { length },
    (_, i) => 0.5 * Math.sin((2 * Math.PI * i * hz) / rate),
  );
}

function near(
  actual: number | null | undefined,
  expected: number,
  tolerance = 0.001,
) {
  assert.ok(
    typeof actual === "number" && Math.abs(actual - expected) <= tolerance,
    `expected ${expected} ± ${tolerance}, received ${actual}`,
  );
}

function checkBandPower(levels: Levels) {
  const sum = levels.bandDbfs.reduce<number>(
    (total, db) => (db === null ? total : total + 10 ** (db / 10)),
    0,
  );
  near(levels.rmsDbfs, 10 * Math.log10(sum), 0.0011);
}

test("Hann spectrum matches known sine levels, centroid and FFT calibration", () => {
  const input = signal(750);
  const original = input.slice();
  const result = analyze([input]);
  assert.deepEqual(input, original);
  assert.deepEqual(result, analyze([input]));
  assert.equal(result.fft.size, size);
  assert.equal(result.fft.hopFrames, size / 4);
  assert.equal(result.fft.binHz, rate / size);
  assert.equal(result.fft.window, "periodicHann");
  assert.equal(result.silent, false);
  near(result.peakDbfs, 20 * Math.log10(0.5));
  near(result.rmsDbfs, 10 * Math.log10(0.125));
  near(result.centroidHz, 750, 1);
  assert.equal(result.dominantFrequenciesHz.length, 1);
  near(result.dominantFrequenciesHz[0], 750, 0.1);
  const band = result.bandEdgesHz.indexOf(500);
  assert.equal(result.bandEdgesHz[band + 1], 1000);
  near(result.bandDbfs[band], -9.031, 0.05);
  checkBandPower(result);
});

test("off-bin peaks interpolate, stereo polarity cannot cancel channel power", () => {
  const input = signal(1234.5, rate + 31);
  const mono = analyze([input]);
  const stereo = analyze([input, input.map((value) => -value)]);
  near(stereo.dominantFrequenciesHz[0], 1234.5, 0.3);
  near(stereo.centroidHz, 1234.5, 1);
  assert.deepEqual(stereo.bandDbfs, mono.bandDbfs);
  assert.equal(stereo.rmsDbfs, mono.rmsDbfs);
  assert.equal(stereo.peakDbfs, mono.peakDbfs);
  const rightOnly = analyze([new Float64Array(input.length), input]);
  near(rightOnly.rmsDbfs, mono.rmsDbfs! - 10 * Math.log10(2));
  assert.equal(rightOnly.peakDbfs, mono.peakDbfs);
  checkBandPower(rightOnly);
});

test("a quarter-cycle stereo phase shift preserves power in either channel order", () => {
  const left = signal(750, size);
  const right = left.map((_, i) => left[(i + 16) % size]!);
  for (const input of [
    [left, right],
    [right, left],
  ]) {
    const result = analyze(input);
    near(result.rmsDbfs, 10 * Math.log10(0.125));
    near(result.dominantFrequenciesHz[0], 750, 0.1);
    checkBandPower(result);
  }
});

test("silence is explicit across the entire 30 second limit", () => {
  const silence = new Float64Array(rate * 30);
  const result = analyze([silence, silence]);
  assert.equal(result.durationSeconds, 30);
  assert.equal(result.snapshots.length, 8);
  for (const levels of [result, ...result.snapshots]) {
    assert.equal(levels.silent, true);
    assert.equal(levels.rmsDbfs, null);
    assert.equal(levels.peakDbfs, null);
    assert.equal(levels.centroidHz, null);
    assert.deepEqual(levels.dominantFrequenciesHz, []);
    assert.ok(levels.bandDbfs.every((db) => db === null));
  }
});

test("DC and Nyquist contribute their power once, including very short inputs", () => {
  const dc = analyze([new Float64Array(513).fill(-0.25)], 8000);
  near(dc.rmsDbfs, 20 * Math.log10(0.25));
  near(dc.bandDbfs[0], 20 * Math.log10(0.25));
  assert.equal(dc.centroidHz, 0);
  assert.deepEqual(dc.dominantFrequenciesHz, []);
  assert.equal(dc.bandEdgesHz.at(-1), 4000);
  const tiny = analyze([Float64Array.of(Number.MIN_VALUE)]);
  assert.equal(tiny.silent, false);
  near(tiny.rmsDbfs, 20 * Math.log10(Number.MIN_VALUE));
  assert.deepEqual(tiny.dominantFrequenciesHz, []);
  const nyquist = analyze([
    Float64Array.from({ length: size }, (_, i) => (i % 2 ? -1 : 1)),
  ]);
  near(nyquist.rmsDbfs, 0);
  near(nyquist.dominantFrequenciesHz[0], rate / 2);
  near(nyquist.bandDbfs.at(-1), 0, 0.01);
  checkBandPower(nyquist);
});

test("a short zero-padded signal retains a resolvable peak", () => {
  const short = analyze([signal(1200, 480)]);
  near(short.dominantFrequenciesHz[0], 1200, 5);
  checkBandPower(short);
});

test("partial windows preserve isolated impulses even at either clip edge", () => {
  const length = 2 * size + 17;
  for (const position of [0, 127, size, length - 1]) {
    const input = new Float64Array(length);
    input[position] = 1;
    const result = analyze([input]);
    near(result.peakDbfs, 0);
    near(result.rmsDbfs, -10 * Math.log10(length));
    near(result.centroidHz, rate / 4, 2);
    assert.deepEqual(result.dominantFrequenciesHz, []);
    checkBandPower(result);
  }
});

test("snapshots tile an odd-length clip and preserve local silence and timing", () => {
  const length = 8 * size + 1;
  const input = new Float64Array(length);
  const start = Math.floor(length / 2);
  input.set(signal(1500, length - start), start);
  const result = analyze([input]);
  assert.equal(result.snapshots.length, 2);
  const [first, last] = result.snapshots;
  assert.ok(first && last);
  assert.equal(first.startFrame, 0);
  assert.equal(first.endFrameExclusive, start);
  assert.equal(first.startSeconds, 0);
  assert.equal(first.endSeconds, start / rate);
  assert.equal(first.silent, true);
  assert.equal(last.startFrame, start);
  assert.equal(last.endFrameExclusive, length);
  assert.equal(last.startSeconds, first.endSeconds);
  assert.equal(last.endSeconds, length / rate);
  near(last.dominantFrequenciesHz[0], 1500, 0.1);
  near(
    result.rmsDbfs,
    last.rmsDbfs! + 10 * Math.log10((length - start) / length),
  );
  checkBandPower(last);
  checkBandPower(result);
});

test("two million stereo frames stay compact and retain calibrated power", () => {
  const input = Float64Array.from({ length: 2_000_000 }, (_, i) =>
    Math.sin((2 * Math.PI * i) / 64),
  );
  const result = analyze([input, input], 96_000);
  assert.equal(result.frames, input.length);
  assert.equal(result.snapshots.length, 8);
  assert.equal(result.snapshots.at(-1)?.endFrameExclusive, input.length);
  near(result.dominantFrequenciesHz[0], 1500, 0.1);
  near(result.rmsDbfs, -10 * Math.log10(2));
  checkBandPower(result);
});

test("deterministic broadband input keeps every summary bounded", () => {
  let seed = 1;
  const input = Float64Array.from({ length: rate * 3 + 1 }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 31 - 1;
  });
  const result = analyze([input]);
  assert.equal(result.snapshots.length, 8);
  for (const levels of [result, ...result.snapshots]) {
    assert.ok(levels.dominantFrequenciesHz.length <= 5);
    assert.equal(levels.bandDbfs.length, result.bandEdgesHz.length - 1);
    assert.ok(levels.bandDbfs.every((db) => db !== null && db <= 0));
    checkBandPower(levels);
  }
});

test("rejects malformed, oversized and non-normalized input", () => {
  const one = Float64Array.of(0);
  for (const sampleRate of [0, -1, NaN, Infinity, 1.5]) {
    assert.throws(() => analyzeSpectrum([one], sampleRate), RangeError);
  }
  for (const pcm of [
    [],
    [one, one, one],
    [new Float64Array()],
    [one, new Float64Array(2)],
    [new Float64Array(2_000_001)],
    [new Float32Array(1) as unknown as Float64Array],
  ]) {
    assert.throws(() => analyzeSpectrum(pcm, 96_000), RangeError);
  }
  assert.throws(
    () => analyzeSpectrum([new Float64Array(rate * 30 + 1)], rate),
    RangeError,
  );
  for (const sample of [NaN, Infinity, -Infinity, 1.00001, -1.00001]) {
    assert.throws(
      () => analyzeSpectrum([one, Float64Array.of(sample)], rate),
      RangeError,
    );
  }
});
