import {
  minimumPairs,
  pitchStatistics,
  prepareAlignments,
  type AlignmentResult,
} from "./alignment.js";
import {
  pitchDefaults,
  type AlignmentOptions,
  type matchScopes,
  type referenceKinds,
  type VocalFrame,
} from "./voice-types.js";

export interface ReferenceQualityOptions {
  matchScope?: (typeof matchScopes)[number] | undefined;
  referenceKind?: (typeof referenceKinds)[number] | undefined;
  /** Expected candidate minus reference. Never infer this from the median. */
  transposeSemitones?: number | undefined;
}

type Use = "yes" | "review" | "no";
type Goals = Record<"pitch" | "rhythm" | "diction" | "dynamics", Use>;
type Match = AlignmentResult["matches"][number];

// Screening limits, not correction targets. The gate still applies if the
// caller relaxed the pitch tracker's periodicity threshold.
const limits = {
  minConfidence: pitchDefaults.minConfidence,
  minVoicedCoverage: 0.75,
  octaveToleranceCents: 80,
  maxResidualCents: 100,
  maxLocalShiftSeconds: 0.08,
} as const;
const maxRegions = 12;
const epsilon = 1e-8;

function usability(supported: boolean, review: boolean): Use {
  if (!supported) return "no";
  return review ? "review" : "yes";
}

function nearOctave(cents: number) {
  return (
    Math.abs(Math.abs(cents) - 1200) <= limits.octaveToleranceCents + epsilon
  );
}

// A voicing gap or a sharp reattack is a conservative boundary proxy.
// Neither a syllable label nor a phoneme time is available from an F0 track.
function regions(frames: readonly VocalFrame[]) {
  let region = 0;
  return frames.map(({ f0Hz, rmsDbfs }, i) => {
    if (f0Hz === null) return 0;
    const prev = frames[i - 1];
    if (
      !prev ||
      prev.f0Hz === null ||
      (rmsDbfs !== null && prev.rmsDbfs !== null && rmsDbfs - prev.rmsDbfs >= 6)
    )
      region++;
    return region;
  });
}

function pathEvidence(
  path: AlignmentResult,
  blocked?: Uint8Array,
  delay: number | null = null,
) {
  const { summary, matches } = path;
  const deltas: number[] = [];
  let nearOctavePairs = 0,
    blockedPairs = 0,
    timing = 0,
    localError = 0;
  for (const [index, match] of matches.entries()) {
    if (!match.usedForMetrics || match.pitchDeltaCents === null) continue;
    if (blocked?.[index]) {
      blockedPairs++;
      continue;
    }
    deltas.push(match.pitchDeltaCents);
    if (nearOctave(match.pitchDeltaCents)) nearOctavePairs++;
    timing += match.timingDeltaSeconds;
    if (delay !== null)
      localError += Math.abs(match.timingDeltaSeconds - delay);
  }
  const stats = blockedPairs ? pitchStatistics(deltas) : summary;
  const enough = deltas.length >= minimumPairs;
  return {
    pitchPairs: deltas.length,
    nearOctavePairs,
    blockedPairs,
    pitchOffsetCents: stats.pitchOffsetCents,
    pitchMaeCents: stats.pitchMaeCents,
    meanTimingDeltaSeconds: enough ? timing / deltas.length : null,
    localTimingMaeSeconds:
      enough && delay !== null ? localError / deltas.length : null,
  };
}

function comparePaths(
  reference: readonly VocalFrame[],
  candidate: readonly VocalFrame[],
  options: AlignmentOptions,
  expectedCents: number,
) {
  const align = prepareAlignments(reference, candidate, options);
  const timeline = align("timeline");
  const lag = align("lag");
  const { alignment, hopMs, maxShiftSeconds } = options;
  const {
    firstVoicedDeltaSeconds: onset,
    voicedAgreement,
    centeredPitchMaeCents,
  } = timeline.summary;
  const delay = lag.summary.lagSeconds;
  const tolerance = Math.max(0.04, (2 * hopMs) / 1000);
  const conflicts: string[] = [];
  if (
    delay !== null &&
    onset !== null &&
    Math.abs(delay - onset) > tolerance + epsilon
  )
    conflicts.push("The fixed lag disagrees with the first voiced frames.");

  const checkElastic =
    alignment === "elastic" ||
    (maxShiftSeconds > 0 &&
      lag.summary.pitchPairCount >= minimumPairs &&
      (reference.length !== candidate.length ||
        (voicedAgreement ?? 0) < 1 ||
        (centeredPitchMaeCents ?? 0) > 25 ||
        (delay ?? 0) !== 0));
  const elastic = checkElastic ? align("elastic") : null;
  const localLimit = Math.min(limits.maxLocalShiftSeconds, maxShiftSeconds);
  let blocked: Uint8Array | undefined;
  if (elastic) {
    const a = regions(reference),
      b = regions(candidate);
    // Keep the legacy path intact. Only admit bounded same-region pairs to
    // the independent evidence and trusted subset.
    blocked = Uint8Array.from(elastic.pairs, ([i, j], index) => {
      const timing = elastic.matches[index]!.timingDeltaSeconds;
      return Number(
        a[i] !== b[j] || Math.abs(timing - (delay ?? 0)) > localLimit + epsilon,
      );
    });
  }
  const direct = pathEvidence(timeline);
  const fixed = pathEvidence(lag);
  const local = elastic && pathEvidence(elastic, blocked, delay);
  const estimates = [direct, fixed, local].flatMap((p) =>
    p?.pitchOffsetCents == null ? [] : [p.pitchOffsetCents - expectedCents],
  );
  const low = Math.min(...estimates),
    high = Math.max(...estimates);
  if (low < -1 && high > 1)
    conflicts.push("Alignment changes the direction of the pitch difference.");
  else if (high - low > limits.maxResidualCents + epsilon)
    conflicts.push("Pitch offsets disagree by more than a semitone.");
  const localShift = local?.meanTimingDeltaSeconds;
  if (
    localShift != null &&
    delay !== null &&
    Math.abs(localShift - delay) > tolerance + epsilon
  )
    conflicts.push("Local timing disagrees with the fixed lag.");

  const displaced = Math.abs(delay ?? onset ?? 0) > tolerance + epsilon;
  const conflict = conflicts.length > 0;
  return {
    path: { timeline, lag, elastic }[alignment]!,
    blocked: alignment === "elastic" ? blocked : undefined,
    needsReview:
      conflict ||
      (alignment === "timeline" && displaced) ||
      (alignment === "lag" && delay === null) ||
      (alignment === "elastic" && !!local?.blockedPairs),
    evidence: {
      timeline: direct,
      lag: { ...fixed, lagSeconds: delay },
      elastic: local,
      firstVoicedDeltaSeconds: onset,
      localLimitSeconds: localLimit,
      conflict,
      conflicts,
      timingBasis:
        "Clip-relative frame centers. Timeline zero follows the grid. Elastic timing error is relative to the candidate lag. Voicing gaps and reattacks approximate boundaries. Phoneme durations are unknown.",
    },
  };
}

type Rejection =
  | "unvoiced"
  | "repeated"
  | "lowConfidence"
  | "elasticBoundary"
  | "stereoPitchConflict"
  | "octaveAmbiguous"
  | "largeResidual";

export interface ProblemRegion {
  reason: Rejection;
  pairs: number;
  referenceStartSeconds: number;
  referenceLastSeconds: number;
  candidateStartSeconds: number;
  candidateLastSeconds: number;
}

function rejection(
  match: Match,
  confidence: number,
  blocked: boolean,
  stereoPitchConflict: boolean,
  residual: number | null,
): Rejection | null {
  if (residual === null) return "unvoiced";
  if (!match.usedForMetrics) return "repeated";
  if (!(confidence >= limits.minConfidence)) return "lowConfidence";
  if (blocked) return "elasticBoundary";
  if (stereoPitchConflict) return "stereoPitchConflict";
  if (nearOctave(residual)) return "octaveAmbiguous";
  if (Math.abs(residual) > limits.maxResidualCents + epsilon)
    return "largeResidual";
  return null;
}

// Count runs on each original track. Elastic repeats cannot turn a single
// disagreement into sustained evidence, nor can a lag hide a conflicting run.
function sustainedConflicts(frames: readonly VocalFrame[]) {
  let mask: Uint8Array | undefined;
  let start = 0;
  for (let i = 0; i <= frames.length; i++) {
    if (frames[i]?.stereoPitchConflict) continue;
    if (i - start >= minimumPairs) {
      mask ??= new Uint8Array(frames.length);
      mask.fill(1, start, i);
    }
    start = i + 1;
  }
  return mask;
}

function screenPairs(
  reference: readonly VocalFrame[],
  candidate: readonly VocalFrame[],
  path: AlignmentResult,
  blocked: Uint8Array | undefined,
  expectedCents: number,
) {
  const referenceConflicts = sustainedConflicts(reference);
  const candidateConflicts = sustainedConflicts(candidate);
  const stereoPitchConflict = !!(referenceConflicts || candidateConflicts);
  const discarded = {
    unvoiced: 0,
    repeated: 0,
    lowConfidence: 0,
    elasticBoundary: 0,
    ...(stereoPitchConflict ? { stereoPitchConflict: 0 } : {}),
    octaveAmbiguous: 0,
    largeResidual: 0,
  };
  const problemRegions: ProblemRegion[] = [];
  let region: ProblemRegion | undefined;
  let problemRegionCount = 0;
  let nearOctavePairs = 0,
    octaveDirection = 0,
    switches = 0;
  let levelPairs = 0,
    lastI = -1,
    lastJ = -1;
  let previousReference: number | null = null;
  let previousCandidate: number | null = null;
  const residuals: number[] = [],
    trusted: number[] = [];
  const matches = path.matches.map((match, index) => {
    const [i, j] = path.pairs[index]!;
    const a = reference[i]!,
      b = candidate[j]!;
    const confidence = Math.min(a.confidence, b.confidence);
    const raw = match.pitchDeltaCents;
    const residual = raw === null ? null : raw - expectedCents;
    const reason = rejection(
      match,
      confidence,
      !!blocked?.[index],
      !!(referenceConflicts?.[i] || candidateConflicts?.[j]),
      residual,
    );
    if (match.levelDeltaDb !== null && i > lastI && j > lastJ) {
      lastI = i;
      lastJ = j;
      levelPairs++;
    }
    if (match.usedForMetrics && raw !== null) {
      if (nearOctave(raw)) nearOctavePairs++;
      residuals.push(raw - expectedCents);
    }
    if (
      match.usedForMetrics &&
      confidence >= limits.minConfidence &&
      !blocked?.[index]
    ) {
      // Compare adjacent observations on the selected path. Unaligned
      // register changes can be the same leap sung with a fixed delay.
      if (
        previousReference !== null &&
        previousCandidate !== null &&
        nearOctave(1200 * Math.log2(a.f0Hz! / previousReference)) &&
        Math.abs(1200 * Math.log2(b.f0Hz! / previousCandidate)) <=
          limits.octaveToleranceCents
      )
        switches++;
      previousReference = a.f0Hz;
      previousCandidate = b.f0Hz;
    } else {
      previousReference = previousCandidate = null;
    }
    if (reason) {
      discarded[reason] = (discarded[reason] ?? 0) + 1;
      if (reason === "octaveAmbiguous") octaveDirection += Math.sign(residual!);
      if (region?.reason !== reason) {
        region = {
          reason,
          pairs: 0,
          referenceStartSeconds: a.timeSeconds,
          referenceLastSeconds: a.timeSeconds,
          candidateStartSeconds: b.timeSeconds,
          candidateLastSeconds: b.timeSeconds,
        };
        problemRegionCount++;
        if (problemRegionCount <= maxRegions) problemRegions.push(region);
      }
      region.pairs++;
      region.referenceLastSeconds = a.timeSeconds;
      region.candidateLastSeconds = b.timeSeconds;
    } else {
      region = undefined;
      trusted.push(residual!);
    }
    return {
      ...match,
      referenceF0Hz: a.f0Hz,
      candidateF0Hz: b.f0Hz,
      pairConfidence: raw === null ? null : confidence,
      rawPitchDeltaCents: raw,
      adjustedPitchDeltaCents: residual,
      trustedPitchDeltaCents: reason ? null : residual,
      exclusionReason: reason,
    };
  });
  return {
    matches,
    residuals,
    trusted,
    discarded,
    stereoPitchConflict,
    levelPairs,
    nearOctavePairs,
    octaveDirection,
    switches,
    problemRegions,
    problemRegionCount,
  };
}

function hasLandmarks(frames: readonly VocalFrame[]) {
  const first = frames[0];
  if (!first) return false;
  return frames.some(
    ({ f0Hz, rmsDbfs }) =>
      (f0Hz === null) !== (first.f0Hz === null) ||
      (f0Hz !== null &&
        first.f0Hz !== null &&
        Math.abs(1200 * Math.log2(f0Hz / first.f0Hz)) > 50) ||
      (rmsDbfs !== null &&
        first.rmsDbfs !== null &&
        Math.abs(rmsDbfs - first.rmsDbfs) > 3),
  );
}

/** Compare already tracked clips without file access or changes to their frames. */
export function comparePerformancesWithQuality(
  reference: readonly VocalFrame[],
  candidate: readonly VocalFrame[],
  options: AlignmentOptions & ReferenceQualityOptions,
) {
  const {
    matchScope = "unknown",
    referenceKind = "unknown",
    transposeSemitones,
  } = options;
  const expectedCents = (transposeSemitones ?? 0) * 100;
  const { path, blocked, needsReview, evidence } = comparePaths(
    reference,
    candidate,
    options,
    expectedCents,
  );
  const { summary } = path;
  const {
    pitchPairCount: pitchPairs,
    referenceVoicedFrames,
    candidateVoicedFrames,
  } = summary;
  const {
    matches,
    residuals,
    trusted,
    discarded,
    stereoPitchConflict,
    levelPairs,
    nearOctavePairs,
    octaveDirection,
    switches,
    problemRegions,
    problemRegionCount,
  } = screenPairs(reference, candidate, path, blocked, expectedCents);
  const lagSuggestsDisplacement =
    options.alignment === "timeline" && (evidence.lag.lagSeconds ?? 0) !== 0;
  const layered =
    referenceKind === "layered" ||
    (switches >= 2 && !lagSuggestsDisplacement && !needsReview);
  const supported =
    pitchPairs -
    discarded.lowConfidence -
    discarded.elasticBoundary -
    (discarded.stereoPitchConflict ?? 0);
  const enough = supported >= minimumPairs;
  const voiced = Math.max(referenceVoicedFrames, candidateVoicedFrames);
  const weakPairing = !enough || supported < voiced * limits.minVoicedCoverage;
  const octaveMismatch =
    referenceKind === "solo" &&
    !weakPairing &&
    !needsReview &&
    Math.abs(octaveDirection) === pitchPairs;
  let voiceReliability = "consistent";
  if (stereoPitchConflict) voiceReliability = "stereoPitchConflict";
  else if (layered) voiceReliability = "possibleLayering";
  else if (referenceKind === "reverberant") voiceReliability = "reverberant";
  else if (octaveMismatch) voiceReliability = "octaveMismatchCandidate";
  else if (discarded.octaveAmbiguous) voiceReliability = "octaveAmbiguous";
  else if (!enough) voiceReliability = "insufficientEvidence";
  else if (discarded.largeResidual)
    voiceReliability = "unexplainedPitchDifference";

  // Keep uncertain voice identity separate from an isolated pitch mismatch.
  // In particular, a clean solo in another key may still support relative levels.
  const uncertain =
    stereoPitchConflict ||
    layered ||
    referenceKind === "reverberant" ||
    voiceReliability === "octaveAmbiguous" ||
    needsReview ||
    weakPairing;
  const landmarks = hasLandmarks(reference) && hasLandmarks(candidate);
  let timeAlignment = landmarks && enough ? "consistent" : "unverified";
  if (needsReview) timeAlignment = "review";
  if (evidence.conflict) timeAlignment = "conflict";
  const hasLevels = levelPairs >= minimumPairs;
  const canUseFor: Goals = {
    pitch: usability(enough, uncertain || trusted.length !== pitchPairs),
    rhythm: usability(hasLevels || enough, uncertain || !landmarks),
    diction: usability(
      matchScope !== "differentLyrics" && (hasLevels || enough),
      matchScope === "unknown" || uncertain || !landmarks,
    ),
    dynamics: usability(hasLevels, uncertain),
  };
  const explanations: string[] = [];
  if (stereoPitchConflict)
    explanations.push(
      "The stereo channels sustain different credible pitches. Stop automatic pitch optimization and check which voice to use.",
    );
  if (layered)
    explanations.push(
      "Layering was declared or the reference switches registers against a stable candidate. A single F0 cannot isolate the lead.",
    );
  if (referenceKind === "reverberant")
    explanations.push(
      "Reverberation can obscure attacks, releases and the level contour.",
    );
  if (discarded.octaveAmbiguous)
    explanations.push(
      octaveMismatch
        ? "A sustained signed octave on a declared solo track warrants checking the intended register against the score."
        : "An octave-sized residual cannot distinguish a register error, an alternate fundamental or another part.",
    );
  if (discarded.largeResidual)
    explanations.push(
      "Large residuals require checking the intended key, notes and timing.",
    );
  if (discarded.lowConfidence)
    explanations.push(
      "Weak periodicity excludes a pair even when the tracker returned F0.",
    );
  if (matchScope !== "sameLyrics")
    explanations.push(
      "Use phrase shape and relative levels only where supported. Do not transfer phonemes without matching lyrics.",
    );
  if (weakPairing)
    explanations.push(
      "Too few reliable voiced pairs or insufficient coverage. Missing pitch is not a low note.",
    );
  if (needsReview)
    explanations.push(
      "Check alignment against attacks and adjacent phrases before using this path.",
    );
  if (!landmarks && !stereoPitchConflict)
    explanations.push(
      "No shared timing landmarks are established. A stable tone can still support pitch and level comparisons.",
    );

  return {
    summary,
    matches,
    matchScope,
    quality: {
      referenceKind,
      pitchPairs,
      nearOctavePairs,
      trustedPitchPairs: trusted.length,
      pairCoverage: voiced ? pitchPairs / voiced : null,
      voiceReliability,
      referenceRegisterSwitches: switches,
      timeAlignment,
      canUseFor,
      levelPairs,
      discarded,
      problemRegions,
      problemRegionCount,
      problemRegionsTruncated: problemRegionCount > maxRegions,
      limits: { ...limits },
      explanations,
    },
    alignmentEvidence: evidence,
    rawAndFiltered: {
      transposeSemitones: transposeSemitones ?? null,
      raw: {
        pitchPairs,
        pitchOffsetCents: summary.pitchOffsetCents,
        pitchMaeCents: summary.pitchMaeCents,
        pitchRmseCents: summary.pitchRmseCents,
      },
      adjusted:
        transposeSemitones === undefined ? null : pitchStatistics(residuals),
      filtered: {
        pitchPairs: trusted.length,
        ...pitchStatistics(trusted),
        referenceVoicedCoverage: referenceVoicedFrames
          ? trusted.length / referenceVoicedFrames
          : null,
        candidateVoicedCoverage: candidateVoicedFrames
          ? trusted.length / candidateVoicedFrames
          : null,
        coverage: voiced ? trusted.length / voiced : null,
      },
    },
  };
}

export type ReferenceQuality = ReturnType<
  typeof comparePerformancesWithQuality
>["quality"];
