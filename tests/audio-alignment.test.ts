import assert from "node:assert/strict";
import test from "node:test";
import { comparePerformances } from "../src/audio/alignment.js";
import type { AlignmentOptions, VocalFrame } from "../src/audio/voice-types.js";

const timeline: AlignmentOptions = {
  alignment: "timeline",
  hopMs: 20,
  maxShiftSeconds: 0.1,
};
const lag = { ...timeline, alignment: "lag" } as const;
const elastic = { ...timeline, alignment: "elastic" } as const;

function frames(values: (number | null)[], offset = 0, gain = 0): VocalFrame[] {
  return values.map((v, i) => ({
    timeSeconds: i * 0.02,
    f0Hz: v === null ? null : 200 * 2 ** ((v + offset) / 1200),
    confidence: v === null ? 0 : 0.9,
    rmsDbfs: v === null ? null : -30 + v / 100 + gain,
  }));
}

function close(value: unknown, expected: number) {
  assert.ok(
    typeof value === "number" && Math.abs(value - expected) < 1e-8,
    `${value} != ${expected}`,
  );
}

const contour = [0, 137, -44, 212, -211, 9, -29, 43];

test("timeline reports original and median-centered pitch differences independently of gain", () => {
  const { summary, matches } = comparePerformances(
    frames(contour),
    frames(contour, 700, 8),
    timeline,
  );
  close(summary.pitchOffsetCents, 700);
  close(summary.pitchMaeCents, 700);
  close(summary.centeredPitchRmseCents, 0);
  close(summary.pitchCorrelation, 1);
  close(summary.dynamicsCorrelation, 1);
  close(matches[3]!.levelDeltaDb, 8);
  close(matches[3]!.centeredPitchDeltaCents, 0);
  assert.equal(summary.pitchPairCount, contour.length);
  assert.equal(summary.dynamicsPairCount, contour.length);
  assert.equal(summary.voicedAgreement, 1);
  assert.equal(summary.lagSeconds, null);
});

test("median offset resists an outlier and dynamics require paired finite voiced levels", () => {
  const b = frames([0, 137, -44, 612], -200);
  b[0]!.rmsDbfs = null;
  b[1]!.rmsDbfs = -Infinity;
  const { summary, matches } = comparePerformances(
    frames(contour),
    b,
    timeline,
  );
  close(summary.pitchOffsetCents, -200);
  close(summary.centeredPitchMaeCents, 100);
  close(summary.centeredPitchRmseCents, 200);
  close(summary.referenceVoicedCoverage, 0.5);
  assert.equal(summary.dynamicsPairCount, 2);
  assert.equal(summary.dynamicsCorrelation, null);
  assert.equal(matches[1]!.levelDeltaDb, null);
});

test("empty clips, silence and isolated frames cannot produce fitted statistics", () => {
  for (const mode of [timeline, lag, elastic]) {
    for (const values of [[], [null, null, null], [42], [0, null, 300]]) {
      const { summary, matches } = comparePerformances(
        frames(values),
        frames(values),
        mode,
      );
      for (const key of [
        "lagSeconds",
        "pitchOffsetCents",
        "pitchMaeCents",
        "pitchCorrelation",
        "centeredPitchRmseCents",
        "dynamicsCorrelation",
        "timingMaeSeconds",
        "voicedAgreement",
      ]) {
        assert.equal(summary[key], null, key);
      }
      assert.ok(matches.every((m) => m.centeredPitchDeltaCents === null));
    }
    const silence = frames([null, null, null]);
    assert.equal(
      comparePerformances(silence, silence, mode).summary.voicedAgreement,
      null,
    );
    assert.equal(
      comparePerformances(silence, frames(contour), mode).summary
        .voicedAgreement,
      0,
    );
    assert.deepEqual(
      comparePerformances([], frames(contour), mode).matches,
      [],
    );
  }
});

test("flat contours carry a measurable offset but no correlation", () => {
  const { summary } = comparePerformances(
    frames([0, 0, 0, 0]),
    frames([150, 150, 150, 150]),
    lag,
  );
  close(summary.pitchOffsetCents, 150);
  assert.equal(summary.lagSeconds, null);
  assert.equal(summary.pitchCorrelation, null);
  assert.equal(summary.dynamicsCorrelation, null);
});

test("lag is signed candidate minus reference, bounded in whole hops, and timeline never shifts", () => {
  const a = frames([...contour, null, null, null]);
  const b = frames([null, null, null, ...contour], -500, 5);
  const { summary, matches } = comparePerformances(a, b, lag);
  close(summary.lagSeconds, 0.06);
  close(summary.timingMaeSeconds, 0.06);
  close(summary.pitchOffsetCents, -500);
  close(summary.pitchCorrelation, 1);
  close(matches[0]!.referenceTimeSeconds, 0);
  close(matches[0]!.candidateTimeSeconds, 0.06);
  close(comparePerformances(b, a, lag).summary.lagSeconds, -0.06);
  const limited = comparePerformances(a, b, { ...lag, maxShiftSeconds: 0.059 });
  assert.ok(
    limited.matches.every((m) => Math.abs(m.timingDeltaSeconds!) <= 0.040001),
  );
  const unshifted = comparePerformances(a, b, timeline);
  close(unshifted.summary.firstVoicedDeltaSeconds, 0.06);
  close(unshifted.summary.timingMaeSeconds, 0);
  assert.equal(unshifted.summary.pitchPairCount, 5);
  assert.equal(unshifted.summary.voicedAgreement, 5 / 8);
  assert.deepEqual(
    comparePerformances(a, b, { ...lag, maxShiftSeconds: 0 }).matches,
    unshifted.matches,
  );
});

test("elastic alignment follows local stretches in both directions without double-counting", () => {
  const a = frames(contour);
  const b = frames([0, 137, 137, 137, -44, 212, -211, 9, -29, 43], 400, 6);
  for (const [left, right] of [
    [a, b],
    [b, a],
  ] as const) {
    const { summary, matches } = comparePerformances(left, right, elastic);
    assert.equal(matches.length, b.length);
    assert.equal(summary.pitchPairCount, a.length);
    assert.equal(summary.dynamicsPairCount, a.length);
    assert.equal(matches.filter((m) => m.usedForMetrics).length, a.length);
    close(summary.centeredPitchMaeCents, 0);
    close(summary.pitchCorrelation, 1);
    close(matches.at(-1)!.deviationSeconds, 0);
    close(matches.at(-1)!.timingDeltaSeconds, left === a ? 0.04 : -0.04);
    assert.ok(Number(summary.timingMaeSeconds) > 0);
  }
});

test("zero-width elastic band follows duration scaling, including the final frame", () => {
  const a = frames([0, 120, -50, 30]);
  const b = frames([0, 120, 120, -50, -50, 30, 30]);
  const { matches, summary } = comparePerformances(a, b, {
    ...elastic,
    maxShiftSeconds: 0,
  });
  assert.deepEqual(
    matches.map((m) => m.referenceTimeSeconds),
    [0, 0.02, 0.02, 0.04, 0.04, 0.06, 0.06],
  );
  assert.equal(summary.pitchPairCount, 4);
  close(summary.candidateVoicedCoverage, 4 / 7);
  close(summary.centeredPitchMaeCents, 0);
});

test("narrow elastic band stays connected at the frame limit", () => {
  const a = frames(Array.from({ length: 3000 }, (_, i) => (i * 71) % 419));
  const b = frames([
    null,
    null,
    null,
    null,
    ...a.slice(4).map((_, i) => (i * 71) % 419),
  ]);
  const { matches } = comparePerformances(a, b, {
    ...elastic,
    maxShiftSeconds: 0.04,
  });
  assert.ok(matches.every((m) => Math.abs(m.deviationSeconds!) < 0.040001));
  assert.ok(matches.length >= a.length && matches.length < a.length + b.length);
  assert.equal(matches[0]!.referenceTimeSeconds, 0);
  assert.equal(matches.at(-1)!.candidateTimeSeconds, b.at(-1)!.timeSeconds);
});

test("unequal-length bands bound local deviations on the longer timeline", () => {
  const short = frames(contour);
  const long = frames([0, 0, 0, 0, 0, 137, -44, 212, -211, 9, -29, 43]);
  const { matches } = comparePerformances(short, long, {
    ...elastic,
    maxShiftSeconds: 0.02,
  });
  assert.ok(matches.every((m) => Math.abs(m.deviationSeconds!) < 0.020001));
  close(matches.at(-1)!.timingDeltaSeconds, 0.08);
});
