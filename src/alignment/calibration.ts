import { minimumRms } from "../audio/diction-features.js";
import type { WaveWindow } from "../audio/wave.js";
import type { AnalysisRequest } from "../diction/contract.js";
import { BridgeError } from "../errors.js";

type Options = NonNullable<AnalysisRequest["forcedAlignment"]>;
type Calibration = NonNullable<Options["calibration"]>;
type Anchor = Calibration["anchors"][number];

export function checkCalibrationSource(
  c: Calibration,
  wave: WaveWindow,
  channel: number,
  timelineFingerprint: string | undefined,
) {
  if (c.sourceFingerprint !== wave.fileFingerprint || c.channel !== channel)
    throw new BridgeError("Recheck calibration WAV and channel.", "SOURCE_MISMATCH");
  if (
    c.timelineFingerprint !== timelineFingerprint ||
    c.startFrame !== wave.startFrame ||
    c.endFrameExclusive !== wave.endFrame
  )
    throw new BridgeError("Recheck calibration clock and window.", "TIMELINE_UNRESOLVED");
}

export function checkCalibrationModel(
  calibration: Calibration,
  modelFingerprint: string,
  vocabularyFingerprint: string,
) {
  if (
    calibration.modelFingerprint !== modelFingerprint ||
    calibration.vocabularyFingerprint !== vocabularyFingerprint
  )
    throw new BridgeError(
      "Recheck the HFA model and vocabulary used to locate these anchors.",
      "SOURCE_MISMATCH",
    );
}

// Bounds include rejected neighbours whose raw positions must stay private.
export interface OnsetTarget {
  noteIndex: number;
  phonemeIndex: number;
  symbol: string;
  modelPhone: string;
  onsetFileFrame: number | null;
  origin: number;
  minFrame: number;
  maxFrame: number;
}

const round = (x: number) => Math.round(x * 1000) / 1000;
const shift = (a: Anchor) => a.onsetFileFrame - a.expectedOnsetFileFrame;
const maxShiftMs = 60;
const maxDistanceMs = 1500;

function median(values: number[]) {
  values.sort((a, b) => a - b);
  const mid = values.length >> 1;
  return values.length % 2 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2;
}

// One local offset, in native frames. Limit both the absolute correction
// and the robust rejection threshold so dispersed marks cannot widen it.
function fit(anchors: Anchor[], perMs: number) {
  const center = median(anchors.map(shift));
  const mad = median(anchors.map((a) => Math.abs(shift(a) - center)));
  const radius = Math.min(20 * perMs, Math.max(5 * perMs, 3 * mad));
  const inliers = anchors.filter((a) =>
    Math.abs(shift(a)) <= maxShiftMs * perMs &&
    Math.abs(shift(a) - center) <= radius,
  );
  // A small MAD can hide a second cluster occupying almost half the clip.
  if (4 * inliers.length < 3 * anchors.length || mad > 10 * perMs) return;
  return {
    anchors,
    inliers: new Set(inliers),
    offset: Math.round(median(inliers.map(shift))),
    mad,
  };
}

function predict(
  target: OnsetTarget,
  model: ReturnType<typeof fit>,
  wave: WaveWindow,
  channel: number,
) {
  const perMs = wave.sampleRate / 1000;
  const raw = target.onsetFileFrame;
  if (raw === null) return { reason: "modelAbstained" } as const;
  if (!model) return { reason: "inconsistentAnchors" } as const;
  // Stop at a disputed mark on either side, including the mark itself.
  let left: Anchor | undefined, right: Anchor | undefined;
  for (const a of model.anchors) {
    if (a.expectedOnsetFileFrame <= raw) left = a;
    if (a.expectedOnsetFileFrame >= raw) {
      right = a;
      break;
    }
  }
  if ((left && !model.inliers.has(left)) || (right && !model.inliers.has(right)))
    return { reason: "conflictingAnchor" } as const;
  const distance = Math.min(
    left ? raw - left.expectedOnsetFileFrame : Infinity,
    right ? right.expectedOnsetFileFrame - raw : Infinity,
  );
  if (distance > maxDistanceMs * perMs)
    return { reason: "farFromAnchors" } as const;
  const frame = raw + model.offset;
  if (frame < target.minFrame || frame > target.maxFrame)
    return { reason: "outsideBounds" } as const;
  // Check only the first 5 ms in the selected channel. Energy later in
  // the original phone cannot justify advancing an onset into silence.
  const pcm = wave.pcm[channel - 1]!;
  const from = frame - wave.startFrame;
  const count = Math.min(Math.ceil(5 * perMs), target.maxFrame - frame + 1);
  let energy = 0;
  for (let i = from; i < from + count; i++) energy += pcm[i]! ** 2;
  if (!(energy >= count * minimumRms ** 2))
    return { reason: "insufficientOnsetEnergy" } as const;
  return {
    reason: null,
    onsetFileFrame: frame,
    onsetMs: round((frame - target.origin) / perMs),
  };
}

export function calibrateOnsets(
  { anchors, provenance, channel }: Calibration,
  targets: OnsetTarget[],
  wave: WaveWindow,
) {
  const perMs = wave.sampleRate / 1000;
  const byFrame = new Map(targets.map((t) => [t.onsetFileFrame, t]));
  const matched = anchors.map((a, i) => {
    const prev = anchors[i - 1];
    const t = byFrame.get(a.expectedOnsetFileFrame);
    if (
      !t ||
      t.noteIndex !== a.noteIndex ||
      t.phonemeIndex !== a.phonemeIndex ||
      t.symbol !== a.symbol ||
      t.modelPhone !== a.modelPhone
    )
      throw new BridgeError(
        "Recheck the accepted HFA phone and original frame.",
        "SOURCE_MISMATCH",
        { anchorIndex: i + 1 },
      );
    if (
      (prev && (prev.expectedOnsetFileFrame >= a.expectedOnsetFileFrame ||
        prev.onsetFileFrame >= a.onsetFileFrame)) ||
      a.onsetFileFrame < t.minFrame || a.onsetFileFrame > t.maxFrame
    )
      throw new BridgeError(
        "Anchor crosses a boundary or is out of order.",
        "INVALID_ARGUMENT",
        { anchorIndex: i + 1 },
      );
    return t;
  });

  // Refit, including rejection and distance checks, without the held-out
  // mark. Report paired errors on exactly the folds that could predict.
  const rawErrors: number[] = [], errors: number[] = [];
  for (const [i, a] of anchors.entries()) {
    const training = anchors.filter((_, j) => j !== i);
    const held = predict(matched[i]!, fit(training, perMs), wave, channel);
    if (held.reason !== null) continue;
    rawErrors.push(Math.abs(shift(a)) / perMs);
    errors.push(Math.abs(held.onsetFileFrame - a.onsetFileFrame) / perMs);
  }
  const raw = errors.length ? median(rawErrors) : null;
  const corrected = errors.length ? median(errors) : null;
  const model = fit(anchors, perMs);
  const validated =
    errors.length >= 3 &&
    errors.length > anchors.length / 2 &&
    corrected !== null &&
    raw !== null &&
    corrected < raw;
  const onsets = targets.map((target) => {
    const prediction = predict(target, model, wave, channel);
    if (prediction.reason !== null) return prediction;
    return validated ? prediction : { reason: "unvalidatedBias" } as const;
  });
  const applied = onsets.filter((p) => p.reason === null).length;
  const reliability = !applied || !model || !validated
    ? "insufficient"
    : anchors.length >= 5 &&
        model.inliers.size === anchors.length &&
        errors.length === anchors.length &&
        !onsets.some((p) => p.reason === "insufficientOnsetEnergy") &&
        corrected <= 5 &&
        model.mad <= 5 * perMs
      ? "high"
      : "limited";
  return {
    onsets,
    summary: {
      provenance,
      method: "medianAnchorMinusHfaOnset",
      reliability,
      humanVerified: false,
      anchors: anchors.length,
      inliers: model?.inliers.size ?? 0,
      estimatedShiftMs: model ? round(model.offset / perMs) : null,
      maxShiftMs,
      maxDistanceMs,
      applied,
      leaveOneOut: {
        predicted: errors.length,
        rawMedianAbsoluteErrorMs: raw === null ? null : round(raw),
        calibratedMedianAbsoluteErrorMs: corrected === null ? null : round(corrected),
      },
    },
  };
}
