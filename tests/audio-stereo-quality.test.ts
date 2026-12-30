import assert from "node:assert/strict";
import test from "node:test";
import { comparePerformances } from "../src/audio/alignment.js";
import { trackVocalPitch } from "../src/audio/pitch.js";
import { comparePerformancesWithQuality as compare } from "../src/audio/reference-quality.js";
import { pitchDefaults } from "../src/audio/voice-types.js";

const rate = 8000;
const timeline = {
  alignment: "timeline",
  maxShiftSeconds: 0.3,
  hopMs: pitchDefaults.hopMs,
} as const;

function tone(hz: number) {
  return Float64Array.from(
    { length: 1600 },
    (_, i) => 0.5 * Math.sin((2 * Math.PI * hz * i) / rate),
  );
}

function track(...channels: Float64Array[]) {
  return trackVocalPitch(channels, rate, pitchDefaults);
}

test("a sustained stereo octave blocks pitch optimization in either channel order and keeps the raw track", () => {
  const candidate = track(tone(254));
  for (const [left, right] of [
    [250, 500],
    [500, 250],
  ] as const) {
    const reference = track(tone(left), tone(right));
    const { quality, summary, matches, rawAndFiltered } = compare(
      reference,
      candidate,
      { ...timeline, referenceKind: "solo" },
    );
    assert.equal(quality.canUseFor.pitch, "no");
    assert.equal(quality.voiceReliability, "stereoPitchConflict");
    assert.equal(quality.trustedPitchPairs, 0);
    assert.equal(rawAndFiltered.filtered.pitchOffsetCents, null);
    assert.ok(
      matches.every((m) => m.exclusionReason === "stereoPitchConflict"),
    );
    assert.ok(matches.every((m) => m.trustedPitchDeltaCents === null));
    assert.deepEqual(
      summary,
      comparePerformances(reference, candidate, timeline).summary,
    );
    assert.equal(rawAndFiltered.raw.pitchPairs, 10);
    assert.ok(
      Math.abs(
        rawAndFiltered.raw.pitchOffsetCents! - 1200 * Math.log2(254 / left),
      ) < 1,
    );
    assert.equal(quality.nearOctavePairs, left === 500 ? 10 : 0);
  }
});

test("alignment and explicit transposition cannot resolve competing candidate pitches", () => {
  const reference = track(tone(250));
  const candidate = track(tone(500), tone(250));
  for (const alignment of ["timeline", "lag", "elastic"] as const) {
    const { quality, rawAndFiltered } = compare(reference, candidate, {
      ...timeline,
      alignment,
      transposeSemitones: 12,
      matchScope: "differentLyrics",
    });
    assert.ok(Math.abs(rawAndFiltered.adjusted!.pitchOffsetCents!) < 1);
    assert.equal(quality.voiceReliability, "stereoPitchConflict");
    assert.equal(quality.canUseFor.pitch, "no");
    assert.equal(quality.canUseFor.diction, "no");
    assert.equal(quality.trustedPitchPairs, 0);
  }
});

test("only consecutive conflicts exclude frames, including non-octave disagreements", () => {
  const clean = track(tone(250));
  const mixed = track(tone(250), tone(375));
  const candidate = track(tone(254));
  const splice = (indices: number[]) =>
    clean.map((frame, i) => (indices.includes(i) ? mixed[i]! : frame));
  const brief = compare(splice([0, 1, 8, 9]), candidate, timeline);
  assert.equal(brief.quality.voiceReliability, "consistent");
  assert.equal(brief.quality.canUseFor.pitch, "yes");

  const sustained = compare(splice([0, 1, 7, 8, 9]), candidate, timeline);
  assert.equal(sustained.quality.voiceReliability, "stereoPitchConflict");
  assert.equal(sustained.quality.canUseFor.pitch, "review");
  assert.equal(sustained.quality.discarded.stereoPitchConflict, 3);
  const [region] = sustained.quality.problemRegions;
  assert.equal(region!.referenceStartSeconds, 0.14);
  assert.equal(sustained.rawAndFiltered.filtered.pitchPairs, 7);
});

test("mono, silence on either side and compatible stereo retain the same pitch verdict", () => {
  const x = tone(250);
  const silent = tone(0);
  const candidate = track(tone(254));
  const mono = track(x);
  assert.ok(mono.every((f) => !Object.hasOwn(f, "stereoPitchConflict")));
  const baseline = compare(mono, candidate, timeline);
  assert.equal(baseline.quality.canUseFor.pitch, "yes");
  for (const other of [silent, x, x.map((v) => -v), tone(254), tone(1300)]) {
    for (const reference of [track(x, other), track(other, x)]) {
      assert.ok(reference.every((f) => !f.stereoPitchConflict));
      const { quality } = compare(reference, candidate, timeline);
      assert.deepEqual(quality, baseline.quality);
    }
  }
  const unvoiced = compare(track(silent, silent), candidate, timeline);
  assert.equal(unvoiced.quality.canUseFor.pitch, "no");
  assert.equal(unvoiced.quality.voiceReliability, "insufficientEvidence");
});

test("a relaxed tracker threshold cannot turn weak periodicity into a stereo conflict", () => {
  let seed = 42;
  const weak = tone(500).map((x) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return x + seed / 2 ** 32 - 0.5;
  });
  const options = { ...pitchDefaults, minConfidence: 0.25 };
  const single = trackVocalPitch([weak], rate, options);
  assert.ok(single.every((f) => f.f0Hz !== null && f.confidence < 0.8));
  const candidate = track(tone(254));
  for (const channels of [
    [weak, tone(250)],
    [tone(250), weak],
  ]) {
    const stereo = trackVocalPitch(channels, rate, options);
    assert.ok(stereo.every((f) => !f.stereoPitchConflict));
    const { quality } = compare(stereo, candidate, timeline);
    assert.equal(quality.canUseFor.pitch, "yes");
  }
});
