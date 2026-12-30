import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { trackVocalPitch } from "../src/audio/pitch.js";
import { compareTimbre, profileTimbre } from "../src/audio/timbre.js";
import {
  analyzeTimbreClip,
  analyzeVocalClip,
  type VocalFeatureCache,
} from "../src/audio/vocal-analysis.js";
import { pitchDefaults, type VocalFrame } from "../src/audio/voice-types.js";
import { silence } from "./fixtures/pcm.js";

// Two different envelopes, with the same source pitch and harmonic support.
const soft = [0.39, 0.16, 0.08, 0.04, 0.02];
const bright = [0.27, 0.19, 0.18, 0.13, 0.08];
function voice(
  rate = 16000,
  hz = 200,
  shape = (_time: number) => soft,
  seconds = 1,
) {
  return Float64Array.from({ length: Math.round(rate * seconds) }, (_, i) => {
    const phase = (2 * Math.PI * i * hz) / rate;
    return shape(i / rate).reduce(
      (sum, a, k) => sum + a * Math.sin((k + 1) * phase),
      0,
    );
  });
}

function profile(signal: Float64Array, rate = 16000, hopMs = 20) {
  const frames = trackVocalPitch([signal], rate, { ...pitchDefaults, hopMs });
  return profileTimbre([signal], rate, frames, hopMs);
}

function grid(seconds = 1, hopMs = 20): VocalFrame[] {
  return Array.from({ length: (seconds * 1000) / hopMs }, (_, index) => ({
    timeSeconds: (index * hopMs) / 1000,
    f0Hz: 200,
    confidence: 1,
    rmsDbfs: -10,
  }));
}

test("a 100 ms pitch hop still detects 30 ms harmonic bursts between frames", async (t) => {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), "timbre-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function clip(name: string, signal: Float64Array) {
    const filePath = path.join(root, name);
    const wav = silence(1, signal.length);
    signal.forEach((x, i) =>
      wav.writeInt16LE(Math.round(x * 32767), 44 + 2 * i),
    );
    await writeFile(filePath, wav);
    return { filePath, fileStartSeconds: 0, startSeconds: 0, endSeconds: 1 };
  }
  const clean = await clip("clean.wav", voice(8000, 200, () => [0.4]));
  const bursts = await clip(
    "bursts.wav",
    voice(8000, 200, (time) => {
      const ms = (time * 1000) % 100;
      return ms >= 45 && ms < 75 ? [0.4, 0, 0.4] : [0.4];
    }),
  );
  const options = {
    ...pitchDefaults,
    hopMs: 100,
    modulation: { minHz: 1, maxHz: 4 },
  };
  const cache: VocalFeatureCache = {};
  const pitch = await analyzeVocalClip(bursts, options, cache);
  const baseline = await analyzeTimbreClip(clean, options, {});
  const candidate = await analyzeTimbreClip(bursts, options, cache);
  const result = compareTimbre(baseline.timbre, candidate.timbre);
  assert.ok(
    result.distanceDb !== null && result.distanceDb > 2,
    JSON.stringify(result),
  );
  assert.equal(candidate.timbre.hopMs, 20);
  assert.equal(candidate.frames, pitch.frames);
  assert.equal(candidate.descriptor, pitch.descriptor);
  assert.equal(candidate.frames.length, 10);
  assert.equal(candidate.descriptor.frameCount, 10);
  const again = await analyzeTimbreClip(bursts, options, cache);
  assert.equal(again.timbre, candidate.timbre);
  const dense = await analyzeTimbreClip(bursts, { ...options, hopMs: 20 }, {});
  assert.deepEqual(candidate.timbre, dense.timbre);
  const fine = await analyzeTimbreClip(bursts, { ...options, hopMs: 10 }, {});
  assert.equal(fine.timbre.hopMs, 10);
  const gated = await analyzeTimbreClip(
    bursts,
    { ...options, gateDbfs: -1 },
    cache,
  );
  assert.equal(gated.timbre.windows.length, 0);
});

test("sparse input cannot establish a reliable match or full coverage", () => {
  const signal = voice();
  const dense = profile(signal);
  for (const hopMs of [21, 40, 100]) {
    const sparse = profile(signal, 16000, hopMs);
    for (const other of [sparse, dense]) {
      const result = compareTimbre(sparse, other);
      assert.equal(result.reliable, false);
      assert.ok(result.reasons.includes("sparseSampling"));
      assert.equal(result.distanceDb, null);
      assert.equal(result.p90Db, null);
      assert.equal(result.coverage, 20 / hopMs);
    }
  }
  // A declared 20 ms hop cannot compensate for skipping every other frame.
  const skipped = profileTimbre([signal], 16000, grid(1, 40), 20);
  const result = compareTimbre(skipped, skipped);
  assert.equal(result.reliable, false);
  assert.equal(result.coverage, 0.5);
});

test("octave-conflicting stereo channels cannot supply timbre evidence", () => {
  // Both channels repeat every 5 ms, so checking periodicity alone can pass.
  const stereo = [voice(), voice(16000, 400)];
  const frames = trackVocalPitch(stereo, 16000, pitchDefaults);
  assert.ok(frames.every((f) => f.stereoPitchConflict));
  const conflict = profileTimbre(stereo, 16000, frames, 20);
  const result = compareTimbre(conflict, conflict);
  assert.equal(result.reliable, false);
  assert.equal(result.coverage, 0);
  assert.equal(result.distanceDb, null);
});

test("same dry phrase is invariant to gain, DC and stereo polarity", () => {
  const mono = voice();
  const baseline = profile(mono);
  const stereo = [mono.map((x) => 0.3 * x + 0.1), mono.map((x) => -0.3 * x)];
  const frames = trackVocalPitch(stereo, 16000, pitchDefaults);
  const candidate = profileTimbre(stereo, 16000, frames, 20);
  mono.fill(0);
  stereo[0]!.fill(0);
  frames.length = 0;
  const same = compareTimbre(baseline, candidate);
  assert.equal(same.reliable, true);
  assert.deepEqual(same.reasons, []);
  assert.equal(same.coverage, 1);
  assert.ok(same.distanceDb !== null && same.distanceDb < 1e-6);
  assert.ok(same.p90Db !== null && same.p90Db < 1e-6);
  assert.equal(compareTimbre(baseline, baseline).distanceDb, 0);
});

test("common bands are comparable across sample rates, hops and small pitch drift", () => {
  const baseline = profile(voice(8000, 197), 8000);
  for (const rate of [11025, 44100, 48000, 192000]) {
    const result = compareTimbre(baseline, profile(voice(rate, 199), rate, 10));
    assert.equal(result.reliable, true);
    assert.equal(result.coverage, 1);
    assert.ok(result.distanceDb !== null && result.distanceDb < 0.3);
  }
  const recolored = compareTimbre(
    baseline,
    profile(
      voice(44100, 197, () => bright),
      44100,
    ),
  );
  assert.ok(recolored.distanceDb !== null && recolored.distanceDb > 2);
});

test("low fundamentals retain enough cycles across FFT sizes", () => {
  for (const hz of [50, 65, 78, 99, 100, 110]) {
    const at = (rate: number) =>
      profileTimbre(
        [voice(rate, hz)],
        rate,
        grid().map((frame) => ({ ...frame, f0Hz: hz })),
        20,
      );
    const { distanceDb } = compareTimbre(at(8000), at(48000));
    assert.ok(
      distanceDb !== null && distanceDb < 0.2,
      `${hz} Hz: ${distanceDb} dB`,
    );
  }
});

test("short clips and repeated observations of the same window are insufficient", () => {
  const tiny = profile(
    voice(16000, 200, () => soft, 0.05),
    16000,
    10,
  );
  assert.equal(compareTimbre(tiny, tiny).reliable, false);
  assert.throws(
    () => profileTimbre([voice()], 16000, grid(1, 10), 20),
    RangeError,
  );
});

test("a missing voiced section cannot disappear inside otherwise exact matches", () => {
  const original = voice();
  const interrupted = original.map((x, i) => (i >= 6400 && i < 8960 ? 0 : x));
  const result = compareTimbre(profile(original), profile(interrupted));
  assert.ok(result.coverage > 0.75);
  assert.equal(result.reliable, false);
  assert.ok(result.reasons.includes("missingBaselineSection"));
  assert.equal(result.distanceDb, null);
});

test("do not compare numerical leakage when the common passband is empty", () => {
  // A high partial alone still repeats at the supplied pitch period.
  const baseline = profile(voice(8000), 8000);
  const highOnly = profileTimbre(
    [voice(48000, 9000, () => [0.4])],
    48000,
    grid(),
    20,
  );
  const result = compareTimbre(baseline, highOnly);
  assert.equal(result.coverage, 0);
  assert.equal(result.reliable, false);
  assert.equal(result.distanceDb, null);
});

test("position matters even with identical whole-phrase spectra", () => {
  const first = profile(voice(16000, 200, (t) => (t < 0.5 ? soft : bright)));
  const second = profile(voice(16000, 200, (t) => (t < 0.5 ? bright : soft)));
  const swapped = compareTimbre(first, second);
  assert.equal(swapped.reliable, true);
  assert.ok(swapped.distanceDb !== null && swapped.distanceDb > 2);
  const local = compareTimbre(
    profile(voice()),
    profile(voice(16000, 200, (t) => (t >= 0.4 && t < 0.6 ? bright : soft))),
  );
  assert.ok(local.distanceDb !== null && local.distanceDb > 0);
  assert.ok(local.p90Db !== null && local.p90Db > local.distanceDb * 1.5);
});

test("unrelated pitches, missing positions and sparse evidence cannot pass as a match", () => {
  const mono = voice();
  const baseline = profile(mono);
  const at = (frames: VocalFrame[]) => profileTimbre([mono], 16000, frames, 20);
  const transposed = compareTimbre(baseline, profile(voice(16000, 212)));
  assert.equal(transposed.reliable, false);
  assert.equal(transposed.coverage, 0);
  assert.ok(transposed.reasons.includes("pitchMismatch"));
  const sparse = at(grid().slice(-5));
  assert.equal(compareTimbre(baseline, sparse).coverage, 0.1);
  assert.equal(compareTimbre(sparse, sparse).reliable, false);
  const left = at(grid().slice(0, 25));
  const right = at(grid().slice(25));
  assert.equal(compareTimbre(left, right).coverage, 0);
  for (const candidate of [
    sparse,
    at([]),
    at(grid().map((f) => ({ ...f, confidence: 0.3 }))),
    profile(voice(16000, 200, () => soft, 0.5)),
  ]) {
    const result = compareTimbre(baseline, candidate);
    assert.equal(result.reliable, false);
    assert.ok(result.reasons.length > 0);
    assert.equal(result.distanceDb, null);
    assert.equal(result.p90Db, null);
  }
});

test("silence, DC and broadband noise fail even with plausible pitch metadata", () => {
  let seed = 7;
  const noise = Float64Array.from({ length: 16000 }, () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 2 ** 32 - 0.5;
  });
  const clean = profile(voice());
  for (const signal of [
    new Float64Array(16000),
    noise.map(() => 0.15),
    noise,
  ]) {
    const bad = profileTimbre([signal], 16000, grid(), 20);
    for (const original of [clean, bad]) {
      const result = compareTimbre(original, bad);
      assert.equal(result.reliable, false);
      assert.equal(result.coverage, 0);
      assert.equal(result.distanceDb, null);
      assert.equal(result.p90Db, null);
      assert.ok(result.reasons.length);
    }
  }
});

test("30 second profile stays detached from PCM and returns compact evidence", () => {
  const signal = voice(48000, 200, () => soft, 30);
  const features = profileTimbre([signal], 48000, grid(30, 10), 10);
  const result = compareTimbre(features, features);
  assert.equal(result.coverage, 1);
  assert.equal(result.distanceDb, 0);
  assert.ok(JSON.stringify(result).length < 512);
  assert.ok(JSON.stringify(features).length < signal.byteLength / 4);
});
