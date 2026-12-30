import assert from "node:assert/strict";
import test from "node:test";
import { calibratePhones, forceAlign, projectPhones } from "../src/alignment/align.js";
import { checkCalibrationModel } from "../src/alignment/calibration.js";
import { analysisRequest } from "../src/diction/contract.js";

const wave = {
  fileFingerprint: "a".repeat(64),
  sampleRate: 16000,
  startFrame: 3200,
  endFrame: 51200,
  totalFrames: 64000,
  bitsPerSample: 16,
  pcm: [new Float64Array(48000).fill(0.1)],
  wav: Buffer.alloc(0),
};
const timeline = "b".repeat(64);
const targets = [{
  noteIndex: 7,
  phones: Array<string>(9).fill("a"),
  startSeconds: -0.05,
  endSeconds: 3,
}];
const indices = [1, 1, 2, 3, 4, 5, 6, 7, 8, 9];
const path = [10, 20, 30, 40, 50, 60, 70, 250].map((from, i) => ({
  word: 0, symbol: "a", label: "zh/a", id: 1, from, to: from + 10,
  range: [from, from] as const, meanProbability: 0.9,
  winningFrames: i === 6 ? 0 : 10,
}));

function input(calibration?: unknown) {
  return {
    lead: { filePath: "synthetic.wav" },
    rightsConfirmed: true,
    forcedAlignment: { language: "zh", calibration },
  };
}

function marks(offsets = [10, 11, 12, 13, 14]) {
  return {
    sourceFingerprint: wave.fileFingerprint,
    timelineFingerprint: timeline,
    modelFingerprint: "c".repeat(64),
    vocabularyFingerprint: "d".repeat(64),
    startFrame: wave.startFrame,
    endFrameExclusive: wave.endFrame,
    channel: 1,
    provenance: "controlledTest",
    anchors: offsets.map((offset, i) => {
      const expectedOnsetFileFrame = wave.startFrame + path[i]!.from * 160;
      return {
        noteIndex: 7,
        phonemeIndex: indices[i]!,
        symbol: "a",
        modelPhone: "zh/a",
        expectedOnsetFileFrame,
        onsetFileFrame: expectedOnsetFileFrame + offset * 16,
      };
    }),
  };
}

function run(c = marks(), release?: number, audio = wave, sequence = path) {
  const options = analysisRequest.parse(input(c)).forcedAlignment!;
  const words = projectPhones(
    sequence, indices, targets, audio.pcm[c.channel - 1]!, audio.sampleRate, audio.startFrame,
    0.01, { frames: 300, classes: 4 }, options, [release],
  );
  const original = structuredClone(words);
  const result = calibratePhones(
    words, sequence, targets, audio, 0.01, [release], options.calibration!,
    options.maxAnchorShiftMs,
  );
  assert.deepEqual(words, original);
  return { phones: result.words[0]!.phones, summary: result.summary };
}

test("calibration is explicit, bounded and accepts no implied manual labels", () => {
  const { calibration } = analysisRequest.parse(input()).forcedAlignment!;
  assert.equal(calibration, undefined);
  const c = marks();
  for (const patch of [
    { modelFingerprint: undefined }, { vocabularyFingerprint: undefined },
    { modelFingerprint: "other" }, { vocabularyFingerprint: "other" },
    { provenance: undefined }, { provenance: "score" }, { sourceFingerprint: "a" },
    { anchors: c.anchors.slice(0, 2) }, { anchors: Array(33).fill(c.anchors[0]) },
    ...[{ phonemeIndex: 0 }, { onsetFileFrame: 3.5 }, { onsetFileFrame: -1 },
      { scoreMs: 1 }].map((edit) => ({
        anchors: [{ ...c.anchors[0], ...edit }, ...c.anchors.slice(1)],
      })),
  ]) assert.equal(analysisRequest.safeParse(input({ ...c, ...patch })).success, false);
  assert.equal(run({ ...c, provenance: "human" }).summary.provenance, "human");
});

test("WAV, channel, clock and exact window are checked before model inference", async () => {
  for (const patch of [
    { sourceFingerprint: timeline }, { channel: 2 },
    { timelineFingerprint: wave.fileFingerprint },
    { startFrame: 0 }, { endFrameExclusive: wave.endFrame + 1 },
  ]) {
    const options = analysisRequest.parse(input({ ...marks(), ...patch })).forcedAlignment!;
    await assert.rejects(forceAlign(wave, targets, options, [], timeline), {
      code: "sourceFingerprint" in patch || "channel" in patch
        ? "SOURCE_MISMATCH" : "TIMELINE_UNRESOLVED",
    });
  }
});

test("expanded phones are pinned to accepted raw frames and exact identities", () => {
  for (const patch of [
    { noteIndex: 1 }, { phonemeIndex: 2 }, { symbol: "b" }, { modelPhone: "a" },
    { expectedOnsetFileFrame: 4801 },
    { expectedOnsetFileFrame: 14400, phonemeIndex: 6 },
  ]) {
    const c = marks();
    Object.assign(c.anchors[0]!, patch);
    assert.throws(() => run(c), { code: "SOURCE_MISMATCH" });
  }
});

test("reject duplicates, reordered marks, window escapes, crossing and release overrun", () => {
  for (const bad of [0, wave.startFrame, 6400, wave.endFrame]) {
    const c = marks();
    c.anchors[0]!.onsetFileFrame = bad;
    assert.throws(() => run(c), { code: "INVALID_ARGUMENT" });
  }
  const c = marks();
  assert.throws(() => run({ ...c, anchors: [...c.anchors].reverse() }), {
    code: "INVALID_ARGUMENT",
  });
  c.anchors[1] = c.anchors[0]!;
  assert.throws(() => run(c), { code: "INVALID_ARGUMENT" });
  assert.throws(() => run(marks(), 555), { code: "INVALID_ARGUMENT" });
});

test("paired leave-one-out refits and raw native frames survive cropped projection", () => {
  const { phones, summary } = run();
  assert.equal(summary.provenance, "controlledTest");
  assert.equal(summary.humanVerified, false);
  assert.equal(summary.estimatedShiftMs, 12);
  assert.equal(summary.reliability, "high");
  assert.deepEqual(summary.leaveOneOut, {
    predicted: 5, rawMedianAbsoluteErrorMs: 12, calibratedMedianAbsoluteErrorMs: 1.5,
  });
  const p = phones[5]!;
  assert.equal(p.onsetFileFrame, 12800);
  assert.equal(p.onsetMs, 650);
  assert.deepEqual(p.onsetRangeMs, [645, 655]);
  assert.equal(p.endMs, null);
  assert.deepEqual(p.calibratedOnset, {
    reason: null, onsetFileFrame: 12992, onsetMs: 662,
  });
  assert.equal(phones[6]!.calibratedOnset.reason, "modelAbstained");
  assert.equal(phones[7]!.calibratedOnset.reason, "farFromAnchors");
  assert.equal(run(marks(), 655).phones[5]!.calibratedOnset.reason, "outsideBounds");
});

test("outliers never steer the median or disappear from held-out evaluation", () => {
  const { summary, phones: results } = run(marks([-12, -12, 75, -12, -12]));
  assert.equal(summary.inliers, 4);
  assert.equal(summary.estimatedShiftMs, -12);
  assert.equal(summary.leaveOneOut.predicted, 3);
  assert.equal(summary.reliability, "limited");
  assert.equal(summary.applied, 5);
  assert.equal(results[2]!.calibratedOnset.reason, "conflictingAnchor");
  for (const offsets of [[70, 70, 70], [-40, 0, 40], [0, 0, 0]]) {
    const { summary, phones } = run(marks(offsets));
    assert.equal(summary.reliability, "insufficient");
    assert.equal(summary.applied, 0);
    assert.ok(phones.every((p) => p.calibratedOnset.reason !== null));
  }
});

test("changing either model or vocabulary invalidates the original marks", () => {
  const c = analysisRequest.parse(input(marks())).forcedAlignment!.calibration!;
  const { modelFingerprint: model, vocabularyFingerprint: vocab } = c;
  checkCalibrationModel(c, model, vocab);
  for (const [m, v] of [[timeline, vocab], [model, timeline]] as const)
    assert.throws(() => checkCalibrationModel(c, m, v), { code: "SOURCE_MISMATCH" });
});

test("a 60/40 split cannot authorize a shift even with zero median deviation", () => {
  const offsets = [40, 40, 40, 40, 40, 40, -50, -50, -50, -50];
  const sequence = offsets.map((_, i) => {
    const from = 10 * (i + 1);
    return { ...path[0]!, from, to: from + 10, range: [from, from] as const };
  });
  const c = marks();
  c.anchors = offsets.map((ms, i) => {
    const expectedOnsetFileFrame = wave.startFrame + sequence[i]!.from * 160;
    return {
      ...c.anchors[0]!, expectedOnsetFileFrame, phonemeIndex: indices[i]!,
      onsetFileFrame: expectedOnsetFileFrame + ms * 16,
    };
  });
  const { summary, phones } = run(c, undefined, wave, sequence);
  assert.equal(summary.reliability, "insufficient");
  assert.equal(summary.applied, 0);
  assert.ok(phones.every((p) => p.calibratedOnset.reason === "inconsistentAnchors"));
});

test("disputed anchors block correction across their neighbouring unmarked interval", () => {
  const c = marks([10, 10, 10, 10, 10, -45]);
  c.anchors.splice(4, 1);
  const { phones, summary } = run(c);
  assert.equal(summary.reliability, "limited");
  assert.equal(phones[3]!.calibratedOnset.reason, null);
  assert.equal(phones[4]!.calibratedOnset.reason, "conflictingAnchor");
  assert.equal(phones[5]!.calibratedOnset.reason, "conflictingAnchor");
});

test("an early prediction cannot borrow energy from the original phone or another channel", () => {
  const c = marks([-50, -50, -50, -50, -50, -50]);
  c.anchors.shift();
  c.channel = 2;
  const samples = wave.pcm[0]!.slice();
  samples.fill(0, 0, 1600);
  const audio = { ...wave, pcm: [wave.pcm[0]!, samples] };
  const { phones, summary } = run(c, undefined, audio);
  assert.equal(summary.estimatedShiftMs, -50);
  assert.equal(summary.reliability, "limited");
  assert.equal(phones[0]!.onsetFileFrame, wave.startFrame + 1600);
  assert.deepEqual(phones[0]!.calibratedOnset, { reason: "insufficientOnsetEnergy" });
  assert.equal(phones[1]!.calibratedOnset.reason, null);
});
