import type { DictionSyllable } from "../audio/diction.js";
import type { readWaveWindow } from "../audio/wave.js";
import type { AnalysisRequest } from "../diction/contract.js";
import { BridgeError } from "../errors.js";
import { decodePhones, type PhoneToken } from "./decode.js";
import {
  calibrateOnsets,
  checkCalibrationModel,
  checkCalibrationSource,
} from "./calibration.js";
import { acousticScores } from "./runtime.js";

type Options = NonNullable<AnalysisRequest["forcedAlignment"]>;
type Wave = Awaited<ReturnType<typeof readWaveWindow>>;
const round = (x: number) => Math.round(x * 1000) / 1000;

/** The transcript forces every symbol onto a path, even in an empty tail.
 * Keep the physical release test independent of the model's token ranking. */
export function boundaryConflict(
  samples: Float64Array,
  from: number,
  to: number,
  onsetMinimumMs: number,
  releaseMaximumMs: number | undefined,
) {
  if (releaseMaximumMs !== undefined && onsetMinimumMs > releaseMaximumMs)
    return "afterAcousticRelease";
  for (let i = from; i < to; i++) if (samples[i] !== 0) return null;
  return "silentRegion";
}

export async function forceAlign(
  wave: Wave,
  targets: readonly DictionSyllable[],
  request: Options,
  releases: readonly (number | undefined)[],
  timelineFingerprint?: string,
) {
  if (wave.pcm.length > 1 && request.channel === undefined)
    throw new BridgeError(
      "Choose a single isolated vocal channel for forced alignment.",
      "INVALID_ARGUMENT",
    );
  const channel = request.channel ?? 1;
  if (request.calibration)
    checkCalibrationSource(
      request.calibration,
      wave,
      channel,
      timelineFingerprint,
    );
  const input = wave.pcm[channel - 1];
  if (!input)
    throw new BridgeError("Missing vocal channel.", "INVALID_ARGUMENT");
  if (
    input.length / wave.sampleRate > 15 ||
    input.length / wave.sampleRate < 0.25
  )
    throw new BridgeError(
      "Provide 0.25 to 15 seconds including context for local HFA.",
      "INVALID_AUDIO_WINDOW",
    );
  const key = JSON.stringify([
    wave.fileFingerprint,
    wave.startFrame,
    wave.endFrame,
    channel,
  ]);
  const {
    scores,
    vocab,
    rate,
    hop,
    modelFingerprint,
    vocabularyFingerprint,
    cacheHit,
  } = await acousticScores(input, wave.sampleRate, key);
  if (request.calibration)
    checkCalibrationModel(request.calibration, modelFingerprint, vocabularyFingerprint);
  const tokens: PhoneToken[] = [],
    indices: number[] = [];
  const prefix = vocab.language_prefix ? request.language + "/" : "";
  for (const [word, target] of targets.entries()) {
    if (!target.phones.length)
      throw new BridgeError(
        "Each syllable needs its computed or supplied phone sequence.",
        "BOUNDARY_UNCERTAIN",
        { noteIndex: target.noteIndex },
      );
    for (const [i, symbol] of target.phones.entries()) {
      const map = Object.hasOwn(request.aliases, symbol)
        ? request.aliases[symbol]!
        : symbol;
      for (const name of Array.isArray(map) ? map : [map]) {
        const label = prefix + name;
        const id = Object.hasOwn(vocab.vocab, label)
          ? vocab.vocab[label]
          : undefined;
        if (!id)
          throw new BridgeError(
            "Supply a phone alias matching the local model vocabulary.",
            "UNMAPPED_PHONEME",
            { noteIndex: target.noteIndex, phonemeIndex: i + 1, symbol },
          );
        tokens.push({ id, word, symbol, label });
        indices.push(i + 1);
      }
    }
  }
  const path = decodePhones(scores, tokens);
  const step = hop / rate;
  const words = projectPhones(
    path,
    indices,
    targets,
    input,
    wave.sampleRate,
    wave.startFrame,
    step,
    scores,
    request,
    releases,
  );
  const calibration = request.calibration
    ? calibratePhones(
        words,
        path,
        targets,
        wave,
        step,
        releases,
        request.calibration,
        request.maxAnchorShiftMs,
      )
    : undefined;
  const accepted = words.reduce(
    (sum, w) => sum + w.phones.filter((p) => !p.reason).length,
    0,
  );
  return {
    words: calibration?.words ?? words,
    summary: {
      ...(calibration ? { calibration: calibration.summary } : {}),
      model: "HFA-v5",
      modelFingerprint,
      vocabularyFingerprint,
      channel,
      cacheHit,
      frameStepMs: round(1000 * step),
      timebase: "millisecondsFromNoteOnset",
      rangeBasis: "central90PercentModelPathMassPlusHalfFrame",
      supportBasis: "fractionOfFramesRankedFirstAcrossFullVocabulary",
      minimumSupport: request.minWinningShare,
      maxBoundaryWidthMs: request.maxBoundaryWidthMs,
      maxAnchorShiftMs: request.maxAnchorShiftMs,
      tokens: tokens.length,
      accepted,
      abstained: tokens.length - accepted,
      use: "review",
      humanVerified: false,
    },
  };
}

/** Map the decoded path back to the original, possibly cropped, score clock.
 * Admission is based on the onset itself, independent of the phone duration. */
export function projectPhones(
  path: ReturnType<typeof decodePhones>,
  indices: readonly number[],
  targets: readonly DictionSyllable[],
  input: Float64Array,
  sampleRate: number,
  startFrame: number,
  step: number,
  scores: Pick<import("./decode.js").PhoneScores, "frames" | "classes">,
  request: Options,
  releases: readonly (number | undefined)[],
) {
  const localFrame = (at: number) =>
    Math.min(input.length, Math.round(at * step * sampleRate));
  const slack = request.maxAnchorShiftMs / 1000;
  const phones = path.map((p, i) => {
    const target = targets[p.word]!;
    const relative = (seconds: number) =>
      round((seconds - target.startSeconds) * 1000);
    const left =
      Math.max(0, Math.floor((p.range[0] - 0.5) * step * sampleRate)) /
      sampleRate;
    const right =
      Math.min(
        input.length,
        Math.ceil((p.range[1] + 0.5) * step * sampleRate),
      ) / sampleRate;
    const share = p.winningFrames / (p.to - p.from);
    const release = releases[p.word];
    const lower = target.startSeconds - slack,
      upper = target.endSeconds + slack;
    const from = localFrame(p.from),
      to = localFrame(p.to);
    const onset = from / sampleRate,
      end = to / sampleRate;
    function check() {
      const conflict = boundaryConflict(
        input,
        from,
        to,
        relative(left),
        release,
      );
      if (conflict) return conflict;
      if (
        !p.winningFrames ||
        share < request.minWinningShare ||
        p.meanProbability <= 1 / scores.classes
      )
        return "weakAcousticSupport";
      if (p.to - p.from < 2) return "singleFrame";
      if ((right - left) * 1000 > request.maxBoundaryWidthMs)
        return "ambiguousBoundary";
      if (onset < lower || onset >= upper) return "outsideAnchor";
      if (!from || (target.startSeconds < 0 && left <= 0))
        return "leftCensored";
      return null;
    }
    const reason = check();
    const openEnd =
      reason ||
      p.to === scores.frames ||
      end > upper ||
      end <= lower ||
      (release !== undefined && relative(end) > release);
    return {
      phonemeIndex: indices[i]!,
      symbol: p.symbol,
      modelPhone: p.label,
      support: round(share),
      meanProbability: round(p.meanProbability),
      reason,
      onsetMs: reason ? null : relative(onset),
      endMs: openEnd ? null : relative(end),
      onsetRangeMs: reason ? null : [relative(left), relative(right)],
      onsetFileFrame: reason ? null : startFrame + from,
    };
  });
  const words = targets.map((target) => ({
    noteIndex: target.noteIndex,
    phones: [] as typeof phones,
  }));
  for (const [i, p] of path.entries()) {
    const phone = phones[i]!;
    if (p.to === path[i + 1]?.from && phones[i + 1]?.reason) phone.endMs = null;
    words[p.word]!.phones.push(phone);
  }
  return words;
}

/** Only accepted onsets may move. A single offset preserves their ordering.
 * Keep every estimate within its neighbours, the note slack, the observation
 * window and any measured release. Original path intervals stay untouched. */
export function calibratePhones(
  words: ReturnType<typeof projectPhones>,
  path: ReturnType<typeof decodePhones>,
  targets: readonly DictionSyllable[],
  wave: Wave,
  step: number,
  releases: readonly (number | undefined)[],
  calibration: NonNullable<Options["calibration"]>,
  maxAnchorShiftMs: number,
) {
  const { startFrame, endFrame, sampleRate } = wave;
  const fileFrame = (at: number) =>
    Math.min(endFrame, startFrame + Math.round(at * step * sampleRate));
  const slack = maxAnchorShiftMs * sampleRate / 1000;
  const phones = words.flatMap((word) => word.phones);
  const bounds = path.map((p, i) => {
    const target = targets[p.word]!;
    const origin = startFrame + Math.round(target.startSeconds * sampleRate);
    const end = startFrame + Math.round(target.endSeconds * sampleRate);
    const release = releases[p.word];
    const previous = path[i - 1];
    const lower = !previous
      ? startFrame + 1
      : previous.to === p.from
        ? fileFrame(previous.from) + 1
        : fileFrame(previous.to);
    return {
      ...phones[i]!,
      noteIndex: target.noteIndex,
      origin,
      minFrame: Math.max(lower, origin - Math.floor(slack)),
      maxFrame: Math.min(
        fileFrame(p.to) - 1,
        end + Math.ceil(slack) - 1,
        release === undefined
          ? endFrame - 1
          : origin + Math.floor((release * sampleRate) / 1000),
      ),
    };
  });
  const { onsets, summary } = calibrateOnsets(calibration, bounds, wave);
  let i = 0;
  return {
    summary,
    words: words.map((word) => ({
      ...word,
      phones: word.phones.map((phone) => ({
        ...phone,
        calibratedOnset: onsets[i++]!,
      })),
    })),
  };
}
