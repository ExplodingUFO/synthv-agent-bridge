import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";
import { ActionRegistry } from "../src/action-registry.js";
import { registerVocalAnalysis } from "../src/actions/vocal-analysis.js";
import { comparePerformances } from "../src/audio/alignment.js";
import { comparePerformancesWithQuality as compare } from "../src/audio/reference-quality.js";
import type { VocalFrame } from "../src/audio/voice-types.js";
import { silence } from "./fixtures/pcm.js";

const timeline = {
  alignment: "timeline",
  maxShiftSeconds: 0.3,
  hopMs: 20,
} as const;

function frames(cents: readonly (number | null)[], offset = 0): VocalFrame[] {
  return cents.map((pitch, i) => ({
    timeSeconds: i / 50,
    f0Hz: pitch === null ? null : 250 * 2 ** ((pitch + offset) / 1200),
    confidence: pitch === null ? 0 : 0.95,
    rmsDbfs: pitch === null ? null : -23,
  }));
}

function close(value: number | null | undefined, expected: number) {
  assert.ok(
    value != null && Math.abs(value - expected) < 1e-6,
    `${value} != ${expected}`,
  );
}

const flat = [0, 0, 0, 0, 0, 0, 0, 0];
const contour = [0, 260, 520, 780, -240, 40, 320, 600, -380, -100, 180, 460];

test("a steady tone supports pitch and level on the timeline without fabricating timing evidence", () => {
  for (const offset of [0, 36, -45]) {
    const a = frames(flat),
      b = frames(flat, offset);
    const result = compare(a, b, timeline);
    const legacy = comparePerformances(a, b, timeline);
    assert.deepEqual(result.summary, legacy.summary);
    assert.equal(result.matchScope, "unknown");
    assert.equal(result.quality.canUseFor.pitch, "yes");
    assert.equal(result.quality.canUseFor.dynamics, "yes");
    assert.equal(result.quality.canUseFor.diction, "review");
    assert.equal(result.quality.timeAlignment, "unverified");
    assert.equal(result.alignmentEvidence.lag.lagSeconds, null);
    assert.equal(result.alignmentEvidence.elastic, null);
    close(result.rawAndFiltered.filtered.pitchOffsetCents, offset);
    assert.equal(result.rawAndFiltered.filtered.coverage, 1);
    assert.deepEqual(result.quality.problemRegions, []);
    for (const [i, match] of result.matches.entries()) {
      close(match.rawPitchDeltaCents, offset);
      close(match.trustedPitchDeltaCents, offset);
      assert.equal(match.pitchDeltaCents, legacy.matches[i]!.pitchDeltaCents);
      assert.equal(match.exclusionReason, null);
    }
  }
});

test("octave proximity alone is ambiguous, while a declared solo mismatch and layered reference differ", () => {
  for (const sign of [-1, 1]) {
    const a = frames(flat),
      b = frames(flat, sign * 1200);
    for (const [referenceKind, status] of [
      ["unknown", "octaveAmbiguous"],
      ["solo", "octaveMismatchCandidate"],
      ["layered", "possibleLayering"],
    ] as const) {
      const { quality, matches, rawAndFiltered } = compare(a, b, {
        ...timeline,
        referenceKind,
      });
      assert.equal(quality.voiceReliability, status);
      assert.equal(quality.nearOctavePairs, quality.pitchPairs);
      assert.equal(quality.canUseFor.pitch, "review");
      close(rawAndFiltered.raw.pitchOffsetCents, sign * 1200);
      assert.equal(rawAndFiltered.filtered.pitchOffsetCents, null);
      assert.equal(rawAndFiltered.filtered.coverage, 0);
      assert.equal(quality.problemRegions.length, 1);
      assert.equal(quality.problemRegions[0]!.pairs, flat.length);
      assert.equal(
        quality.problemRegions[0]!.candidateLastSeconds,
        b.at(-1)!.timeSeconds,
      );
      for (const match of matches) {
        close(match.rawPitchDeltaCents, sign * 1200);
        assert.equal(match.trustedPitchDeltaCents, null);
      }
    }
  }
});

test("register switching against a stable candidate keeps the competing pitch observations and the clean subset", () => {
  const a = frames([0, 0, -1200, -1200, 0, 0, 0, 0]);
  const { quality, matches, rawAndFiltered } = compare(
    a,
    frames(flat, 12),
    timeline,
  );
  assert.equal(quality.voiceReliability, "possibleLayering");
  assert.equal(quality.referenceRegisterSwitches, 2);
  assert.equal(quality.nearOctavePairs, 2);
  assert.equal(quality.trustedPitchPairs, 6);
  assert.equal(quality.canUseFor.pitch, "review");
  assert.equal(quality.canUseFor.dynamics, "review");
  assert.equal(matches[2]!.referenceF0Hz, 125);
  close(matches[2]!.rawPitchDeltaCents, 1212);
  assert.equal(matches[2]!.trustedPitchDeltaCents, null);
  assert.equal(quality.problemRegions[0]!.referenceStartSeconds, 0.04);
  close(rawAndFiltered.raw.pitchMaeCents, 312);
  close(rawAndFiltered.filtered.pitchMaeCents, 12);
  assert.equal(rawAndFiltered.filtered.coverage, 0.75);
});

test("different lyrics disable phoneme transfer independently of pitch, rhythm and dynamics", () => {
  const a = frames(contour),
    b = frames(contour, -17);
  for (const [matchScope, diction] of [
    ["sameLyrics", "yes"],
    ["differentLyrics", "no"],
    ["unknown", "review"],
  ] as const) {
    const result = compare(a, b, { ...timeline, matchScope });
    assert.equal(result.matchScope, matchScope);
    assert.deepEqual(result.quality.canUseFor, {
      pitch: "yes",
      rhythm: "yes",
      dynamics: "yes",
      diction,
    });
  }
  const wet = compare(a, b, { ...timeline, referenceKind: "reverberant" });
  assert.equal(wet.quality.canUseFor.pitch, "review");
  assert.equal(wet.quality.canUseFor.dynamics, "review");
});

test("only explicit signed transposition changes the residual, never the raw octave count", () => {
  for (const transposeSemitones of [-12, -5, 7, 12]) {
    const a = frames(flat),
      b = frames(flat, transposeSemitones * 100 + 14);
    const implicit = compare(a, b, timeline);
    const explicit = compare(a, b, { ...timeline, transposeSemitones });
    assert.equal(implicit.quality.canUseFor.pitch, "review");
    assert.equal(implicit.rawAndFiltered.adjusted, null);
    assert.equal(explicit.quality.canUseFor.pitch, "yes");
    assert.equal(
      explicit.quality.nearOctavePairs,
      Math.abs(transposeSemitones) === 12 ? flat.length : 0,
    );
    assert.deepEqual(implicit.summary, explicit.summary);
    close(
      explicit.matches[0]!.rawPitchDeltaCents,
      transposeSemitones * 100 + 14,
    );
    close(explicit.matches[0]!.adjustedPitchDeltaCents, 14);
    close(explicit.rawAndFiltered.adjusted?.pitchOffsetCents, 14);
    close(explicit.rawAndFiltered.filtered.pitchOffsetCents, 14);
  }
});

test("the inclusive octave screen counts only unique valid raw pairs even when another exclusion applies", () => {
  const a = frames(flat);
  const b = frames([-1280, -1120, 1120, 1280, 1281, 1119, null, 0]);
  b[1]!.confidence = 0.4;
  const { quality, matches } = compare(a, b, timeline);
  assert.equal(quality.pitchPairs, 7);
  assert.equal(quality.nearOctavePairs, 4);
  assert.equal(quality.discarded.octaveAmbiguous, 3);
  assert.equal(quality.discarded.lowConfidence, 1);
  assert.equal(quality.discarded.unvoiced, 1);
  assert.equal(quality.discarded.largeResidual, 2);
  assert.equal(quality.trustedPitchPairs, 1);
  assert.equal(matches[6]!.rawPitchDeltaCents, null);
  assert.equal(matches[1]!.trustedPitchDeltaCents, null);
});

test("opposite pitch conclusions and unsupported lags prevent automatic use without rewriting timeline times", () => {
  const a = frames(contour),
    b = frames([null, ...contour.slice(0, -1)], 40);
  const { quality, alignmentEvidence, matches } = compare(a, b, timeline);
  assert.equal(alignmentEvidence.conflict, true);
  assert.ok(alignmentEvidence.timeline.pitchOffsetCents! < 0);
  close(alignmentEvidence.lag.pitchOffsetCents, 40);
  close(alignmentEvidence.lag.lagSeconds, 0.02);
  assert.ok(alignmentEvidence.elastic);
  assert.equal(quality.canUseFor.pitch, "review");
  assert.equal(quality.canUseFor.rhythm, "review");
  assert.ok(matches.every((match) => match.timingDeltaSeconds === 0));
  const late = frames([0, null, null, null, null, ...contour]);
  const shifted = compare(a, late, { ...timeline, alignment: "lag" });
  close(shifted.alignmentEvidence.firstVoicedDeltaSeconds, 0);
  close(shifted.alignmentEvidence.lag.lagSeconds, 0.1);
  assert.equal(shifted.alignmentEvidence.conflict, true);
  assert.notEqual(shifted.quality.canUseFor.pitch, "yes");
});

test("a delayed shared octave leap is not a competing register on the aligned path", () => {
  const leaps = [0, 0, 0, 1200, 1200, 1200, 0, 0, 0, 0];
  const direct = compare(frames(leaps), frames([null, ...leaps]), timeline);
  assert.equal(direct.quality.voiceReliability, "octaveAmbiguous");
  assert.equal(direct.quality.canUseFor.pitch, "review");
  const result = compare(frames(leaps), frames([null, ...leaps]), {
    ...timeline,
    alignment: "lag",
  });
  close(result.alignmentEvidence.lag.lagSeconds, 0.02);
  const elastic = comparePerformances(frames(leaps), frames([null, ...leaps]), {
    ...timeline,
    alignment: "elastic",
  });
  const pairs = elastic.matches.filter((m) => m.usedForMetrics);
  const localError = pairs.reduce(
    (sum, m) => sum + Math.abs(m.timingDeltaSeconds! - 0.02),
    0,
  );
  close(
    result.alignmentEvidence.elastic?.localTimingMaeSeconds,
    localError / pairs.length,
  );
  assert.equal(result.quality.referenceRegisterSwitches, 0);
  assert.equal(result.quality.nearOctavePairs, 0);
  assert.equal(result.quality.canUseFor.pitch, "yes");
});

test("elastic comparisons deduplicate frames and exclude crossings of a voiced break", () => {
  const options = { ...timeline, alignment: "elastic" } as const;
  const stretched = compare(
    frames(flat),
    frames([...flat, 0, 0], -1200),
    options,
  );
  assert.equal(stretched.quality.pitchPairs, flat.length);
  assert.equal(stretched.quality.nearOctavePairs, flat.length);
  assert.equal(stretched.quality.discarded.repeated, 2);
  const a = frames([0, 0, 0, null, 0, 0, 0, 0]),
    b = frames(flat);
  const result = compare(a, b, options);
  assert.deepEqual(result.summary, comparePerformances(a, b, options).summary);
  assert.equal(result.quality.discarded.elasticBoundary, 4);
  assert.equal(result.alignmentEvidence.elastic?.blockedPairs, 4);
  assert.equal(result.quality.trustedPitchPairs, 3);
  assert.ok(
    result.matches.slice(4).every((m) => m.trustedPitchDeltaCents === null),
  );
  assert.notEqual(result.quality.canUseFor.pitch, "yes");
});

test("silence, noise, short tracks and sparse overlap cannot masquerade as supported pitch", () => {
  for (const values of [[], [null, null, null], [0, 0]]) {
    const result = compare(frames(values), frames(values), timeline);
    assert.equal(result.quality.canUseFor.pitch, "no");
    assert.equal(result.rawAndFiltered.filtered.pitchMaeCents, null);
  }
  const noise = frames([null, null, null, null]);
  for (const [i, f] of noise.entries()) f.rmsDbfs = -40 + i * 3;
  const unvoiced = compare(noise, noise, timeline);
  assert.equal(unvoiced.quality.canUseFor.pitch, "no");
  assert.equal(unvoiced.quality.canUseFor.dynamics, "review");
  assert.equal(unvoiced.quality.levelPairs, 4);
  assert.equal(unvoiced.rawAndFiltered.filtered.coverage, null);
  const sparse = compare(frames(flat), frames(flat.slice(0, 3)), timeline);
  assert.equal(sparse.quality.canUseFor.pitch, "review");
  assert.equal(sparse.rawAndFiltered.filtered.coverage, 3 / 8);
});

test("fragmented evidence remains bounded at the clip limit while all frames remain pageable", () => {
  const a = frames(Array<number>(3000).fill(0)).map((f, i) => ({
    ...f,
    timeSeconds: i / 100,
  }));
  const b = a.map((f, i) => ({ ...f, confidence: i % 2 ? 0.4 : 0.9 }));
  const result = compare(a, b, { ...timeline, hopMs: 10 });
  assert.equal(result.matches.length, 3000);
  assert.equal(result.quality.problemRegionCount, 1500);
  assert.equal(result.quality.problemRegions.length, 12);
  assert.equal(result.quality.problemRegionsTruncated, true);
  assert.equal(result.quality.discarded.lowConfidence, 1500);
  assert.equal(result.quality.canUseFor.pitch, "review");
});

test("the registered action keeps the default payload and pages a synthetic WAV with whole-clip evidence", async (t) => {
  const actions = new ActionRegistry();
  registerVocalAnalysis({ actions });
  const action = actions.definitions.get("compare_vocal_performance")!;
  const clip = {
    filePath: path.resolve("synthetic.wav"),
    startSeconds: 0,
    endSeconds: 0.2,
  };
  const args = { reference: clip, candidate: clip, rightsConfirmed: true };
  for (const bad of [
    { rightsConfirmed: false },
    { quality: 1 },
    { matchScope: "assumed" },
    { referenceKind: "guess" },
    { transposeSemitones: 128 },
    { transposeSemitones: 1.5 },
  ]) {
    await assert.rejects(action.invoke({ ...args, quality: true, ...bad }), {
      code: "INVALID_ARGUMENT",
    });
  }

  // Back the WAV reader with memory only. Exercise the real decoder, F0
  // tracker, cache, fingerprint checks and action projection together.
  const other = { ...clip, filePath: path.resolve("shifted.wav") };
  function tone(hz: number) {
    const bytes = silence(1, 1600);
    for (let i = 0; i < 1600; i++) {
      const value = 8000 * Math.sin((2 * Math.PI * hz * i) / 8000);
      bytes.writeInt16LE(Math.round(value), 44 + 2 * i);
    }
    return bytes;
  }
  const waves = new Map([
    [clip.filePath, tone(250)],
    [other.filePath, tone(254)],
  ]);
  const stat = {
    isFile: () => true,
    size: BigInt(waves.get(clip.filePath)!.length),
  };
  t.mock.method(fs, "lstat", async (name: string) =>
    waves.has(name) ? stat : { isDirectory: () => true },
  );
  t.mock.method(fs, "open", async (name: string) => {
    const bytes = waves.get(name);
    assert.ok(bytes);
    return {
      stat: async () => stat,
      close: async () => {},
      read: async (
        buffer: Buffer,
        start: number,
        length: number,
        position: number,
      ) => ({
        bytesRead: bytes.copy(buffer, start, position, position + length),
      }),
    };
  });
  syncBuiltinESMExports();
  try {
    const legacy = (await action.invoke({ ...args, page: { limit: 2 } })) as {
      reference: { fileFingerprint: string };
      summary: object;
      matches: { items: object[] };
    };
    for (const key of [
      "quality",
      "matchScope",
      "alignmentEvidence",
      "rawAndFiltered",
    ])
      assert.equal(Object.hasOwn(legacy, key), false);
    assert.equal(
      Object.hasOwn(legacy.matches.items[0]!, "rawPitchDeltaCents"),
      false,
    );
    const pinned = {
      ...clip,
      expectedFileFingerprint: legacy.reference.fileFingerprint,
    };
    const request = {
      ...args,
      reference: pinned,
      candidate: pinned,
      quality: true,
      matchScope: "sameLyrics",
      referenceKind: "solo",
      transposeSemitones: 0,
    };
    const result = (await action.invoke({
      ...request,
      page: { offset: 2, limit: 2 },
    })) as {
      summary: object;
      quality: ReturnType<typeof compare>["quality"];
      matches: { total: number; items: ReturnType<typeof compare>["matches"] };
      matchScope: string;
    };
    assert.deepEqual(result.summary, legacy.summary);
    assert.equal(result.matchScope, "sameLyrics");
    assert.equal(result.quality.referenceKind, "solo");
    assert.equal(result.quality.pitchPairs, result.matches.total);
    assert.equal(result.quality.nearOctavePairs, 0);
    assert.equal(result.quality.canUseFor.pitch, "yes");
    assert.equal(result.matches.items.length, 2);
    assert.equal(result.matches.items[0]!.referenceTimeSeconds, 0.04);
    assert.ok(result.matches.items.every((m) => m.rawPitchDeltaCents === 0));
    assert.equal(JSON.stringify(result).includes(clip.filePath), false);
    const shifted = (await action.invoke({
      ...args,
      reference: pinned,
      candidate: other,
      quality: true,
    })) as Pick<ReturnType<typeof compare>, "quality" | "summary"> & {
      matches?: unknown;
    };
    assert.equal(shifted.quality.canUseFor.pitch, "yes");
    assert.equal(shifted.quality.canUseFor.dynamics, "yes");
    assert.ok(Math.abs(shifted.summary.pitchOffsetCents! - 27.5) < 1);
    assert.equal(shifted.matches, undefined);
    await assert.rejects(
      action.invoke({
        ...request,
        reference: { ...clip, expectedFileFingerprint: "0".repeat(64) },
      }),
      { code: "AUDIO_FILE_CHANGED" },
    );
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
