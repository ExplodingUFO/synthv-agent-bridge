import assert from "node:assert/strict";
import test from "node:test";
import {
  compareExpression,
  expressionDimensions,
} from "../src/audio/expression.js";
import { trackVocalPitch } from "../src/audio/pitch.js";
import { comparePerformancesWithQuality } from "../src/audio/reference-quality.js";
import { pitchDefaults, type VocalFrame } from "../src/audio/voice-types.js";

const options = { ...pitchDefaults, modulation: { minHz: 3, maxHz: 9 } };
const timeline = {
  alignment: "timeline",
  maxShiftSeconds: 0,
  hopMs: options.hopMs,
} as const;

function signal(
  length: number,
  pitch: (i: number) => number | null,
  level: (i: number) => number | null = () => -30,
): VocalFrame[] {
  return Array.from({ length }, (_, i) => {
    const cents = pitch(i);
    return {
      timeSeconds: i / 50,
      f0Hz: cents === null ? null : 220 * 2 ** (cents / 1200),
      confidence: cents === null ? 0 : 0.98,
      rmsDbfs: cents === null ? null : level(i),
    };
  });
}

function compare(
  a: VocalFrame[],
  b: VocalFrame[],
  overrides: Partial<Parameters<typeof comparePerformancesWithQuality>[2]> = {},
) {
  const comparison = comparePerformancesWithQuality(a, b, {
    ...timeline,
    ...overrides,
  });
  return compareExpression(a, b, comparison, options);
}

function close(
  actual: number | null | undefined,
  expected: number,
  tolerance = 1e-6,
) {
  assert.ok(
    actual != null && Math.abs(actual - expected) < tolerance,
    `${actual} != ${expected}`,
  );
}

test("matched shape is invariant to declared register, tuning offset and recording gain", () => {
  const a = signal(
    51,
    (i) => 2 * i,
    (i) => -36 + i / 5,
  );
  const b = signal(
    51,
    (i) => 1217 + 2 * i,
    (i) => -25 + i / 5,
  );
  const comparison = comparePerformancesWithQuality(a, b, {
    ...timeline,
    transposeSemitones: 12,
  });
  const before = structuredClone({ a, b, comparison });
  const result = compareExpression(a, b, comparison, options);
  assert.deepEqual({ a, b, comparison }, before);
  assert.equal(result.dimensions, expressionDimensions);
  assert.deepEqual(
    Object.keys(result.metrics).sort(),
    Object.keys(expressionDimensions).sort(),
  );
  assert.ok(Object.keys(result.metrics).every((key) => key.startsWith("expr")));
  assert.equal(result.coverage.pitchPairs, 51);
  assert.equal(result.coverage.dynamicsPairs, 51);
  close(
    result.centers.candidateHz! / result.centers.referenceHz!,
    2 ** (1217 / 1200),
  );
  close(result.centers.candidateDbfs! - result.centers.referenceDbfs!, 11);
  close(result.metrics.exprPitchShapeMaeCents, 0);
  close(result.metrics.exprDynamicsShapeMaeDb, 0);
  close(result.metrics.exprSlideMaeCentsPerSecond, 0);
  close(result.metrics.exprPitchSpanDeltaCents, 0);
  close(result.metrics.exprDynamicsSpanDeltaDb, 0);
  assert.equal(result.evidence.length, 1);
  assert.equal(result.evidence[0]!.delta, 0);
  assert.equal(result.metrics.exprVibratoRateDeltaHz, null);
  assert.equal(result.metrics.exprOnsetDeltaSeconds, null);
  assert.equal(result.metrics.exprReleaseDeltaSeconds, null);
});

test("in-memory test tones at different octaves and gains use the pitch tracker's own timestamps", () => {
  function tone(octave: number, gain: number) {
    const rate = 8000;
    const samples = new Float64Array(2 * rate);
    let phase = 0;
    for (let i = 0; i < samples.length; i++) {
      const t = i / rate;
      phase +=
        (2 * Math.PI * octave * (200 + 8 * Math.sin(2 * Math.PI * t))) / rate;
      samples[i] =
        gain * (0.7 + 0.2 * Math.cos(3 * Math.PI * t)) * Math.sin(phase);
    }
    return trackVocalPitch([samples], rate, options);
  }
  const { metrics, centers, coverage } = compare(tone(1, 0.4), tone(2, 0.1), {
    transposeSemitones: 12,
  });
  assert.equal(coverage.pitchPairs, 100);
  close(centers.candidateHz! / centers.referenceHz!, 2, 0.01);
  close(
    centers.candidateDbfs! - centers.referenceDbfs!,
    20 * Math.log10(0.25),
    0.3,
  );
  close(metrics.exprPitchShapeMaeCents, 0, 1);
  close(metrics.exprDynamicsShapeMaeDb, 0, 0.3);
});

test("range, local pitch motion and accent shape retain units and signs", () => {
  const a = signal(
    51,
    (i) => 2 * i,
    (i) => -36 + i / 5,
  );
  const b = signal(
    51,
    (i) => 3.2 * i,
    (i) => -24 + 0.12 * i,
  );
  const { metrics, evidence } = compare(a, b);
  close(metrics.exprPitchSpanDeltaCents, 48);
  close(metrics.exprDynamicsSpanDeltaDb, -3.2);
  close(metrics.exprPitchShapeMaeCents, (1.2 * 650) / 51);
  close(metrics.exprDynamicsShapeMaeDb, (0.08 * 650) / 51);
  close(metrics.exprSlideMaeCentsPerSecond, 60);
  close(metrics.exprSlideSpeedDeltaCentsPerSecond, 60);
  const reversed = compare(b, a).metrics;
  close(reversed.exprSlideSpeedDeltaCentsPerSecond, -60);
  close(reversed.exprSlideMaeCentsPerSecond, 60);
  const opposite = signal(
    51,
    (i) => 100 - 2 * i,
    (i) => -26 - i / 5,
  );
  const changed = compare(a, opposite).metrics;
  close(changed.exprSlideMaeCentsPerSecond, 200);
  close(changed.exprSlideSpeedDeltaCentsPerSecond, 0);
  close(changed.exprDynamicsSpanDeltaDb, 0);
  assert.ok(changed.exprDynamicsShapeMaeDb! > 4);
  assert.ok(evidence.length > 0);
  for (const item of evidence) {
    assert.ok(
      item.referenceStartSeconds >= 0 && item.referenceLastSeconds <= 1,
    );
    assert.ok(
      item.candidateStartSeconds >= 0 && item.candidateLastSeconds <= 1,
    );
    assert.ok(item.referenceStartSeconds < item.referenceLastSeconds);
    assert.ok(item.candidateStartSeconds < item.candidateLastSeconds);
    assert.ok(Object.hasOwn(expressionDimensions, item.metric));
  }
});

test("onsets and releases use observed edges even on a zero-shift timeline", () => {
  const a = signal(62, (i) =>
    (i >= 5 && i <= 24) || (i >= 35 && i <= 54) ? 0 : null,
  );
  const b = signal(62, (i) =>
    (i >= 6 && i <= 24) || (i >= 37 && i <= 56) ? 0 : null,
  );
  const { metrics, coverage } = compare(a, b);
  assert.equal(coverage.onsetPairs, 2);
  assert.equal(coverage.releasePairs, 2);
  close(metrics.exprOnsetDeltaSeconds, 0.03);
  close(metrics.exprReleaseDeltaSeconds, 0.02);
  // Two voiced spans and the intervening gap change by -20, +40 and 0 ms.
  close(metrics.exprRhythmMaeSeconds, 0.02);
  const lagged = signal(68, (i) =>
    (i >= 11 && i <= 30) || (i >= 41 && i <= 60) ? 0 : null,
  );
  const delayed = compare(a, lagged, {
    alignment: "lag",
    maxShiftSeconds: 0.3,
  });
  close(delayed.metrics.exprOnsetDeltaSeconds, 0.12);
  close(delayed.metrics.exprReleaseDeltaSeconds, 0.12);
  close(delayed.metrics.exprRhythmMaeSeconds, 0);
  assert.ok(
    delayed.evidence.some(
      (e) => e.candidateStartSeconds > e.referenceStartSeconds,
    ),
  );
});

test("an unexplained key difference cannot authorize pitch by centering it", () => {
  const a = signal(
    40,
    (i) => (i > 2 && i < 38 ? i : null),
    (i) => -30 + i / 4,
  );
  const b = signal(
    40,
    (i) => (i > 2 && i < 38 ? 500 + i : null),
    (i) => -30 + i / 8,
  );
  const result = compare(a, b, { matchScope: "differentLyrics" });
  for (const [metric, dimension] of Object.entries(expressionDimensions))
    if (dimension === "pitch") assert.equal(result.metrics[metric], null);
  assert.ok(result.metrics.exprDynamicsShapeMaeDb! > 0);
  close(result.metrics.exprOnsetDeltaSeconds, 0);
  assert.ok(result.hints.length > 0);
  const dry = compare(
    a,
    a.map((f) => ({ ...f, rmsDbfs: null })),
  );
  assert.equal(dry.metrics.exprDynamicsShapeMaeDb, null);
  close(dry.metrics.exprPitchShapeMaeCents, 0);
});

test("unreliable, misaligned or layered material supplies no automatic errors", () => {
  const a = signal(40, (i) => (i > 2 && i < 38 ? i : null));
  const b = signal(40, (i) => (i > 6 ? i - 4 : null));
  const competing = a.map((frame, i) =>
    i >= 14 && i < 18 ? { ...frame, f0Hz: frame.f0Hz! * 2 } : frame,
  );
  for (const result of [
    compare([], []),
    compare(a, a.slice(0, 10)),
    compare(a, a, { referenceKind: "layered" }),
    compare(a, a, { referenceKind: "reverberant" }),
    compare(competing, a),
    compare(a, b, { maxShiftSeconds: 0.2 }),
    compare(
      a,
      a.map((f) => ({ ...f, confidence: 0.4 })),
    ),
  ]) {
    assert.ok(Object.values(result.metrics).every((value) => value === null));
    assert.equal(result.evidence.length, 0);
    assert.ok(result.hints.length > 0);
  }
});

test("a weak frame contributes neither a spurious accent nor a new voicing boundary", () => {
  const a = signal(40, (i) => (i > 1 && i < 38 ? i : null));
  const b = a.map((f) => ({ ...f }));
  b[2]!.confidence = b[18]!.confidence = 0.4;
  b[18]!.rmsDbfs = -2;
  const { metrics, coverage } = compare(a, b);
  assert.equal(coverage.dynamicsPairs, 34);
  close(metrics.exprDynamicsShapeMaeDb, 0);
  assert.equal(metrics.exprPitchShapeMaeCents, null);
  assert.equal(metrics.exprOnsetDeltaSeconds, null);
  close(metrics.exprReleaseDeltaSeconds, 0);
});

test("vibrato uses a common continuous time span and rejects one-sided or disjoint fits", () => {
  const wave = (i: number, hz: number, depth: number) =>
    depth * Math.sin((2 * Math.PI * hz * i) / 50);
  const a = signal(100, (i) => wave(i, 5, 22));
  const b = signal(100, (i) => wave(i, 6, 35));
  const { metrics } = compare(a, b);
  close(metrics.exprVibratoRateDeltaHz, 1, 0.01);
  close(metrics.exprVibratoDepthDeltaCents, 13, 0.1);
  const first = signal(201, (i) =>
    i < 100 ? wave(i, 5, 22) : i === 100 ? null : 0,
  );
  const last = signal(201, (i) =>
    i < 100 ? 0 : i === 100 ? null : wave(i, 6, 35),
  );
  const short = signal(100, (i) => (i % 13 === 0 ? null : wave(i, 5, 22)));
  const early = signal(300, (i) => (i < 100 ? wave(i, 5, 22) : 0));
  const late = signal(300, (i) => (i >= 200 ? wave(i, 6, 35) : 0));
  const split = compare(short, short);
  for (const result of [compare(first, last), compare(early, late), split]) {
    assert.notEqual(result.metrics.exprPitchShapeMaeCents, null);
    assert.equal(result.metrics.exprVibratoRateDeltaHz, null);
    assert.equal(result.metrics.exprVibratoDepthDeltaCents, null);
  }
  assert.equal(split.metrics.exprSlideMaeCentsPerSecond, null);
});

test("elastic repeats add no observations and blocked paths supply no metrics", () => {
  const a = signal(100, () => 0);
  const b = signal(101, () => 0);
  const elastic = {
    ...timeline,
    alignment: "elastic",
    maxShiftSeconds: 0.1,
  } as const;
  const comparison = comparePerformancesWithQuality(a, b, elastic);
  assert.equal(comparison.quality.discarded.repeated, 1);
  const result = compareExpression(a, b, comparison, options);
  assert.equal(result.coverage.pitchPairs, 100);
  assert.equal(result.coverage.dynamicsPairs, 100);
  close(result.coverage.voicedFraction, 100 / 101);
  assert.ok(
    result.coverage.slideWindows > 0 && result.coverage.slideWindows < 81,
  );
  assert.equal(result.metrics.exprOnsetDeltaSeconds, null);

  const broken = signal(100, (i) => (i === 20 ? null : 0));
  const blocked = comparePerformancesWithQuality(broken, a, elastic);
  assert.ok(blocked.quality.discarded.elasticBoundary > 0);
  const rejected = compareExpression(broken, a, blocked, options);
  assert.ok(Object.values(rejected.metrics).every((value) => value === null));
});

test("coarse hops keep the modulation estimator's long windows and Nyquist guard", () => {
  const coarse = { ...options, hopMs: 100 };
  const tone = (rate: number) =>
    signal(80, (i) => 32 * Math.sin((2 * Math.PI * rate * i) / 10)).map(
      (f, i) => ({ ...f, timeSeconds: i / 10 }),
    );
  const a = tone(3.4),
    b = tone(3.8);
  const comparison = comparePerformancesWithQuality(a, b, {
    ...timeline,
    hopMs: 100,
  });
  const result = compareExpression(a, b, comparison, coarse);
  assert.equal(result.coverage.vibratoWindows, 3);
  close(result.metrics.exprVibratoRateDeltaHz, 0.4, 0.01);
  const unsupported = compareExpression(a, b, comparison, {
    ...coarse,
    modulation: { minHz: 5, maxHz: 9 },
  });
  assert.equal(unsupported.metrics.exprVibratoRateDeltaHz, null);
  assert.equal(unsupported.metrics.exprVibratoDepthDeltaCents, null);
  assert.equal(
    unsupported.metrics.exprPitchShapeMaeCents,
    result.metrics.exprPitchShapeMaeCents,
  );
});

test("unmatched breaks and omitted samples cannot be stitched into timing or modulation", () => {
  const a = signal(60, (i) => (i >= 2 && i <= 57 ? 0 : null));
  const b = signal(60, (i) => (i >= 2 && i <= 57 && i !== 24 ? 0 : null));
  const split = compare(a, b);
  assert.equal(split.metrics.exprOnsetDeltaSeconds, null);
  assert.equal(split.metrics.exprReleaseDeltaSeconds, null);
  assert.equal(split.metrics.exprRhythmMaeSeconds, null);
  close(split.metrics.exprPitchShapeMaeCents, 0);
  const missing = signal(
    60,
    (i) => 25 * Math.sin((2 * Math.PI * i) / 10),
  ).filter((_, i) => i % 15 !== 0);
  const gaps = compare(missing, missing);
  close(gaps.metrics.exprPitchShapeMaeCents, 0);
  assert.equal(gaps.metrics.exprSlideMaeCentsPerSecond, null);
  assert.equal(gaps.metrics.exprVibratoRateDeltaHz, null);
});

test("each dimension independently honors both review and no", () => {
  const a = signal(60, (i) => (i >= 2 && i <= 57 ? i : null));
  const b = signal(
    60,
    (i) => (i >= 3 && i <= 58 ? 2 * i : null),
    (i) => -20 - i / 5,
  );
  const comparison = comparePerformancesWithQuality(a, b, timeline);
  const baseline = compareExpression(a, b, comparison, options);
  for (const dimension of ["pitch", "rhythm", "dynamics"] as const) {
    for (const gate of ["review", "no"] as const) {
      const restricted = structuredClone(comparison);
      restricted.quality.canUseFor[dimension] = gate;
      const result = compareExpression(a, b, restricted, options);
      for (const [metric, owner] of Object.entries(expressionDimensions)) {
        assert.equal(
          result.metrics[metric],
          owner === dimension ? null : baseline.metrics[metric],
        );
      }
      assert.ok(
        result.evidence.every(
          (item) => expressionDimensions[item.metric] !== dimension,
        ),
      );
    }
  }
});

test("long clips retain bounded local evidence with finite errors", () => {
  const a = signal(
    3000,
    (i) => 20 * Math.sin((i * Math.PI) / 10),
    (i) => -25 + 3 * Math.cos(i / 8),
  );
  const b = signal(
    3000,
    (i) => 30 * Math.sin(i * Math.PI * 0.12),
    (i) => -32 + 2 * Math.cos(i / 12),
  );
  const fine = { ...options, hopMs: 10 };
  for (const frame of [...a, ...b]) frame.timeSeconds /= 2;
  const comparison = comparePerformancesWithQuality(a, b, {
    ...timeline,
    hopMs: fine.hopMs,
  });
  const result = compareExpression(a, b, comparison, fine);
  assert.equal(result.coverage.pitchPairs, 3000);
  assert.ok(result.coverage.vibratoWindows > 1);
  close(result.metrics.exprVibratoRateDeltaHz, 1, 0.01);
  assert.ok(
    Object.values(result.metrics).every(
      (value) => value === null || Number.isFinite(value),
    ),
  );
  assert.ok(result.evidence.length > 0 && result.evidence.length <= 7);
  assert.ok(JSON.stringify(result).length < 4096);
});

test("screened windows describe relative shape without authorizing a layered reference", () => {
  const a = signal(
    30,
    (i) => 4 * i,
    (i) => -38 + i / 3,
  );
  const b = signal(
    30,
    (i) => 1217 + 4 * i,
    (i) => -26 + i / 3,
  );
  const opts = { referenceKind: "layered", transposeSemitones: 12 } as const;
  const x = compare(a, b, opts);
  assert.deepEqual(x.evidence, []);
  assert.ok(Object.values(x.metrics).every((n) => n === null));
  assert.equal(x.reviewWindows.length, 1);
  const win = x.reviewWindows[0]!;
  assert.equal(win.reviewOnly, true);
  assert.equal(win.pairs, 30);
  close(win.pitchShapeMaeCents, 0);
  close(win.dynamicsShapeMaeDb, 0);
  assert.deepEqual(
    compare(a, b, { referenceKind: "layered" }).reviewWindows,
    [],
  );
  assert.deepEqual(
    compare(a, b, { ...opts, matchScope: "differentLyrics" }).reviewWindows,
    [],
  );
  assert.deepEqual(compare(a, a).reviewWindows, []);
  assert.equal(
    compare(a.slice(0, 11), b.slice(0, 11), opts).reviewWindows.length,
    1,
  );
  assert.equal(
    compare(a.slice(0, 10), b.slice(0, 10), opts).reviewWindows.length,
    0,
  );
});

test("short runs cannot be combined across octave, stereo, low-confidence or single-sided gaps", () => {
  const a = signal(90, () => 0);
  const opts = { referenceKind: "layered" } as const;
  for (const fault of [
    { confidence: 0.1 },
    { f0Hz: 440 },
    { stereoPitchConflict: true as const },
  ]) {
    const b = a.map((f, i) => (i % 10 === 9 ? { ...f, ...fault } : f));
    assert.deepEqual(compare(a, b, opts).reviewWindows, []);
  }
  const b = a.filter((_, i) => i % 10 !== 0);
  const path = comparePerformancesWithQuality(a, b, { ...timeline, ...opts });
  assert.deepEqual(compareExpression(a, b, path, options).reviewWindows, []);
  const repeated = comparePerformancesWithQuality(a, a, {
    ...timeline,
    ...opts,
  });
  for (const [i, m] of repeated.matches.entries())
    if (i % 10 === 0) m.usedForMetrics = 0;
  assert.deepEqual(
    compareExpression(a, a, repeated, options).reviewWindows,
    [],
  );
  const broken = signal(90, (i) => (i % 16 === 15 ? null : 0));
  const windows = compare(broken, broken, opts).reviewWindows;
  assert.equal(windows.length, 3);
  assert.ok(windows.every((r) => r.pairs === 15));
});
