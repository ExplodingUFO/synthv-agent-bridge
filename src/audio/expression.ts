import { minimumPairs } from "./alignment.js";
import { measureModulation } from "./modulation.js";
import type { comparePerformancesWithQuality } from "./reference-quality.js";
import type { AnalysisOptions } from "./vocal-analysis.js";
import type { VocalFrame } from "./voice-types.js";

type Comparison = ReturnType<typeof comparePerformancesWithQuality>;
type Dimension = "pitch" | "rhythm" | "dynamics";
const dimensions = {
  exprPitchShapeMaeCents: "pitch",
  exprPitchSpanDeltaCents: "pitch",
  exprSlideMaeCentsPerSecond: "pitch",
  exprSlideSpeedDeltaCentsPerSecond: "pitch",
  exprVibratoRateDeltaHz: "pitch",
  exprVibratoDepthDeltaCents: "pitch",
  exprDynamicsShapeMaeDb: "dynamics",
  exprDynamicsSpanDeltaDb: "dynamics",
  exprOnsetDeltaSeconds: "rhythm",
  exprReleaseDeltaSeconds: "rhythm",
  exprRhythmMaeSeconds: "rhythm",
} as const satisfies Record<`expr${string}`, Dimension>;
export const expressionDimensions: typeof dimensions &
  Readonly<Record<string, Dimension>> = Object.freeze(dimensions);

type Metric = keyof typeof dimensions;
type Pair = { a: VocalFrame; b: VocalFrame };
type Mark = (metric: Metric, delta: number, first: Pair, last?: Pair) => void;

function quantile(sorted: number[], p: number) {
  const index = p * (sorted.length - 1);
  const lo = Math.floor(index);
  return sorted[lo]! + (sorted[Math.ceil(index)]! - sorted[lo]!) * (index - lo);
}

function median(values: number[]) {
  return values.length
    ? quantile(
        values.sort((a, b) => a - b),
        0.5,
      )
    : null;
}

function adjacent(a: VocalFrame, b: VocalFrame, hop: number) {
  return Math.abs(b.timeSeconds - a.timeSeconds - hop) < 1e-8;
}

// Join by the original clip-relative timestamps. Never resample a DTW path
// or count its horizontal or vertical steps as additional observations.
function observations(
  reference: readonly VocalFrame[],
  candidate: readonly VocalFrame[],
  comparison: Comparison,
  minConfidence: number,
) {
  const left = new Map(reference.map((f) => [f.timeSeconds, f]));
  const right = new Map(candidate.map((f) => [f.timeSeconds, f]));
  const voiced: Pair[] = [],
    pitch: Pair[] = [],
    dynamics: Pair[] = [];
  for (const match of comparison.matches) {
    const reason = match.exclusionReason;
    // A rejected key/register can still carry timing and level information
    // where the corresponding quality gate explicitly permits its use.
    if (
      !match.usedForMetrics ||
      (reason !== null &&
        reason !== "largeResidual" &&
        reason !== "octaveAmbiguous") ||
      match.pairConfidence === null ||
      !(match.pairConfidence >= minConfidence)
    )
      continue;
    const a = left.get(match.referenceTimeSeconds);
    const b = right.get(match.candidateTimeSeconds);
    if (
      !a ||
      !b ||
      a.f0Hz !== match.referenceF0Hz ||
      b.f0Hz !== match.candidateF0Hz ||
      !Number.isFinite(match.timingDeltaSeconds) ||
      !(Math.min(a.confidence, b.confidence) >= minConfidence)
    )
      continue;
    const pair = { a, b };
    voiced.push(pair);
    if (reason === null && Number.isFinite(match.trustedPitchDeltaCents))
      pitch.push(pair);
    if (
      Number.isFinite(match.levelDeltaDb) &&
      Number.isFinite(a.rmsDbfs) &&
      Number.isFinite(b.rmsDbfs)
    )
      dynamics.push(pair);
  }
  return { voiced, pitch, dynamics };
}

// Compute both centers on exactly the same paired support. Keep changes of
// range (P90 - P10) visible instead of normalizing away the size of accents.
function contour(
  pairs: Pair[],
  metric: Metric,
  value: (f: VocalFrame) => number,
  mark?: Mark,
) {
  if (!pairs.length) return null;
  function distribution(side: keyof Pair) {
    const sorted = pairs.map((p) => value(p[side])).sort((a, b) => a - b);
    return {
      center: quantile(sorted, 0.5),
      span: quantile(sorted, 0.9) - quantile(sorted, 0.1),
    };
  }
  const a = distribution("a"),
    b = distribution("b");
  let error = 0;
  for (const pair of pairs) {
    const delta = value(pair.b) - b.center - (value(pair.a) - a.center);
    error += Math.abs(delta);
    mark?.(metric, delta, pair);
  }
  return {
    mae: error / pairs.length,
    spanDelta: b.span - a.span,
    a: a.center,
    b: b.center,
  };
}

function* continuous(pairs: Pair[], hop: number) {
  let start = 0;
  for (let i = 1; i < pairs.length; i++) {
    const left = pairs[i - 1]!,
      right = pairs[i]!;
    if (adjacent(left.a, right.a, hop) && adjacent(left.b, right.b, hop))
      continue;
    yield pairs.slice(start, i);
    start = i;
  }
  if (start < pairs.length) yield pairs.slice(start);
}

// A screened subset is biased towards small pitch errors. Keep these local
// descriptions separate from both the goal metrics and scored evidence.
function reviewWindows(pairs: Pair[], hop: number, withLevels: boolean) {
  const minLength = Math.max(minimumPairs, 1 + Math.ceil(0.2 / hop));
  const screened = pairs.filter(
    ({ a, b }) => !a.stereoPitchConflict && !b.stereoPitchConflict,
  );
  const runs = Array.from(continuous(screened, hop))
    .filter((run) => run.length >= minLength)
    .sort((a, b) => b.length - a.length)
    .slice(0, 3);
  return runs.map((run) => {
    const first = run[0]!,
      last = run.at(-1)!;
    const pitch = contour(
      run,
      "exprPitchShapeMaeCents",
      (f) => 1200 * Math.log2(f.f0Hz!),
    );
    const dynamics =
      withLevels &&
      run.every(
        ({ a, b }) => Number.isFinite(a.rmsDbfs) && Number.isFinite(b.rmsDbfs),
      )
        ? contour(run, "exprDynamicsShapeMaeDb", (f) => f.rmsDbfs!)
        : null;
    return {
      reviewOnly: true,
      pairs: run.length,
      referenceStartSeconds: first.a.timeSeconds,
      referenceLastSeconds: last.a.timeSeconds,
      candidateStartSeconds: first.b.timeSeconds,
      candidateLastSeconds: last.b.timeSeconds,
      pitchShapeMaeCents: pitch!.mae,
      dynamicsShapeMaeDb: dynamics?.mae ?? null,
    };
  });
}

function movement(
  pairs: Pair[],
  { hopMs, modulation }: AnalysisOptions,
  mark: Mark,
) {
  const hop = hopMs / 1000;
  // Difference of consecutive 200 ms mean log pitches attenuates fast
  // periodic motion. A change of slope can also be a transition between notes.
  const width = Math.max(2, Math.round(0.2 / hop));
  let slides = 0,
    error = 0,
    speed = 0;
  let best:
    | { score: number; rate: number; depth: number; first: Pair; last: Pair }
    | undefined;
  let fits = 0;
  for (const run of continuous(pairs, hop)) {
    for (let i = 0; i + 2 * width <= run.length; i++) {
      let a = 0,
        b = 0;
      for (let j = i; j < i + width; j++) {
        const from = run[j]!,
          to = run[j + width]!;
        a += 1200 * Math.log2(to.a.f0Hz! / from.a.f0Hz!);
        b += 1200 * Math.log2(to.b.f0Hz! / from.b.f0Hz!);
      }
      const scale = width * width * hop;
      const delta = (b - a) / scale;
      error += Math.abs(delta);
      speed += (Math.abs(b) - Math.abs(a)) / scale;
      slides++;
      mark(
        "exprSlideMaeCentsPerSecond",
        delta,
        run[i]!,
        run[i + 2 * width - 1]!,
      );
    }

    // Mirror measureModulation's five-cycle window and coarse-hop floor.
    // Require both fits to cover that exact window so they cannot select
    // different parts of a long phrase.
    const size = Math.min(
      run.length,
      Math.max(40, Math.ceil(Math.max(2, 5 / modulation.minHz) / hop)),
    );
    if (!(size > 0)) continue;
    const last = run.length - size;
    for (let start = 0; ; start = Math.min(last, start + Math.ceil(size / 2))) {
      const window = run.slice(start, start + size);
      const a = measureModulation(
        window.map((p) => p.a),
        hopMs,
        modulation,
      );
      const b = measureModulation(
        window.map((p) => p.b),
        hopMs,
        modulation,
      );
      if (
        a.analyzedFrames === size &&
        b.analyzedFrames === size &&
        a.rateHz !== null &&
        b.rateHz !== null &&
        a.depthCents !== null &&
        b.depthCents !== null
      ) {
        fits++;
        const score = size * Math.min(a.periodicStrength!, b.periodicStrength!);
        if (!best || score > best.score)
          best = {
            score,
            rate: b.rateHz - a.rateHz,
            depth: b.depthCents - a.depthCents,
            first: window[0]!,
            last: window.at(-1)!,
          };
      }
      if (start === last) break;
    }
  }
  if (best) {
    mark("exprVibratoRateDeltaHz", best.rate, best.first, best.last);
    mark("exprVibratoDepthDeltaCents", best.depth, best.first, best.last);
  }
  return {
    slides,
    mae: slides ? error / slides : null,
    speed: slides ? speed / slides : null,
    fits,
    rate: best?.rate ?? null,
    depth: best?.depth ?? null,
  };
}

type Run = {
  index: number;
  count: number;
  onset: VocalFrame | null;
  release: VocalFrame | null;
};

// Keep weak frames inside a run. Dropping one must not manufacture an edge.
// A clip boundary or missing sample cannot establish an attack or release.
function voicing(
  frames: readonly VocalFrame[],
  hop: number,
  confidence: number,
) {
  const runs = new Map<VocalFrame, Run>();
  let index = 0;
  let run: Run | undefined;
  for (const [i, f] of frames.entries()) {
    if (f.f0Hz === null) continue;
    const before = frames[i - 1],
      after = frames[i + 1];
    if (!run || !before || before.f0Hz === null || !adjacent(before, f, hop)) {
      run = { index: index++, count: 0, onset: null, release: null };
      if (
        before?.f0Hz === null &&
        adjacent(before, f, hop) &&
        f.confidence >= confidence
      )
        run.onset = f;
    }
    if (
      after?.f0Hz === null &&
      adjacent(f, after, hop) &&
      f.confidence >= confidence
    )
      run.release = f;
    run.count++;
    runs.set(f, run);
  }
  return runs;
}

function timing(
  reference: readonly VocalFrame[],
  candidate: readonly VocalFrame[],
  pairs: Pair[],
  hop: number,
  confidence: number,
  minCoverage: number,
  mark: Mark,
) {
  const left = voicing(reference, hop, confidence);
  const right = voicing(candidate, hop, confidence);
  const groups: { a: Run; b: Run; count: number }[] = [];
  for (const pair of pairs) {
    const a = left.get(pair.a)!,
      b = right.get(pair.b)!;
    const recent = groups.at(-1);
    if (recent && recent.a === a && recent.b === b) recent.count++;
    else groups.push({ a, b, count: 1 });
  }
  const onsets: number[] = [],
    releases: number[] = [];
  let previous: { a: number; b: number; delta: number } | undefined;
  let error = 0,
    intervals = 0;
  for (const [i, { a, b, count }] of groups.entries()) {
    // Use alignment as an anchor, then read actual transitions on each
    // original grid. Reject split/merged runs and weakly matched tails.
    if (
      count < minimumPairs ||
      count < Math.max(a.count, b.count) * minCoverage ||
      [groups[i - 1], groups[i + 1]].some((g) => g?.a === a || g?.b === b)
    )
      continue;
    for (const edge of ["onset", "release"] as const) {
      const first = a[edge],
        second = b[edge];
      if (!first || !second) continue;
      const delta = second.timeSeconds - first.timeSeconds;
      const attack = edge === "onset";
      (attack ? onsets : releases).push(delta);
      mark(
        attack ? "exprOnsetDeltaSeconds" : "exprReleaseDeltaSeconds",
        delta,
        { a: first, b: second },
      );
      // Consecutive edge differences cover voiced durations and the gaps
      // between them. Never measure across an unmatched event on either side.
      const x = 2 * a.index + Number(!attack),
        y = 2 * b.index + Number(!attack);
      if (previous && x === previous.a + 1 && y === previous.b + 1) {
        error += Math.abs(delta - previous.delta);
        intervals++;
      }
      previous = { a: x, b: y, delta };
    }
  }
  return {
    onsetPairs: onsets.length,
    releasePairs: releases.length,
    intervals,
    onset: median(onsets),
    release: median(releases),
    mae: intervals ? error / intervals : null,
  };
}

/**
 * Compare aligned acoustic features only. Signed errors are candidate minus
 * reference. A null metric carries no automatic objective, including when
 * the corresponding quality decision requires review.
 */
export function compareExpression(
  reference: readonly VocalFrame[],
  candidate: readonly VocalFrame[],
  comparison: Comparison,
  options: AnalysisOptions,
) {
  const { quality, summary } = comparison;
  const { canUseFor, limits } = quality;
  const minConfidence = Math.max(
    limits.minConfidence,
    options.minConfidence ?? 0,
  );
  const pairs = observations(reference, candidate, comparison, minConfidence);
  const voiced = Math.max(
    summary.referenceVoicedFrames,
    summary.candidateVoicedFrames,
  );
  const supported = (dimension: Dimension, count: number) =>
    canUseFor[dimension] === "yes" &&
    count >= minimumPairs &&
    count >= voiced * limits.minVoicedCoverage;
  const usePitch = supported("pitch", pairs.pitch.length);
  const useDynamics = supported("dynamics", pairs.dynamics.length);
  const useRhythm = supported("rhythm", pairs.voiced.length);

  // One replay window per feature, with 100 ms context around frame centers.
  const marks = new Map<Metric, { delta: number; first: Pair; last: Pair }>();
  const mark: Mark = (metric, delta, first, last = first) => {
    if (!Number.isFinite(delta)) return;
    if (Math.abs(delta) < 1e-8) delta = 0;
    const previous = marks.get(metric);
    if (!previous || Math.abs(delta) > Math.abs(previous.delta))
      marks.set(metric, { delta, first, last });
  };
  const pitch = contour(
    usePitch ? pairs.pitch : [],
    "exprPitchShapeMaeCents",
    (f) => 1200 * Math.log2(f.f0Hz!),
    mark,
  );
  const dynamics = contour(
    useDynamics ? pairs.dynamics : [],
    "exprDynamicsShapeMaeDb",
    (f) => f.rmsDbfs!,
    mark,
  );
  const motion = movement(usePitch ? pairs.pitch : [], options, mark);
  const rhythm = timing(
    reference,
    candidate,
    useRhythm ? pairs.voiced : [],
    options.hopMs / 1000,
    minConfidence,
    limits.minVoicedCoverage,
    mark,
  );
  const metrics: Record<string, number | null> = {
    exprPitchShapeMaeCents: pitch?.mae ?? null,
    exprPitchSpanDeltaCents: pitch?.spanDelta ?? null,
    exprSlideMaeCentsPerSecond: motion.mae,
    exprSlideSpeedDeltaCentsPerSecond: motion.speed,
    exprVibratoRateDeltaHz: motion.rate,
    exprVibratoDepthDeltaCents: motion.depth,
    exprDynamicsShapeMaeDb: dynamics?.mae ?? null,
    exprDynamicsSpanDeltaDb: dynamics?.spanDelta ?? null,
    exprOnsetDeltaSeconds: rhythm.onset,
    exprReleaseDeltaSeconds: rhythm.release,
    exprRhythmMaeSeconds: rhythm.mae,
  } satisfies Record<Metric, number | null>;
  for (const [key, value] of Object.entries(metrics)) {
    if (value === null || !Number.isFinite(value)) metrics[key] = null;
    else if (Math.abs(value) < 1e-8) metrics[key] = 0;
  }
  const hints: string[] = [];
  const windows =
    canUseFor.pitch === "review" && comparison.matchScope !== "differentLyrics"
      ? reviewWindows(
          pairs.pitch,
          options.hopMs / 1000,
          canUseFor.dynamics !== "no",
        )
      : [];
  if (windows.length)
    hints.push(
      "Review only. These locally centered windows were selected for pitch agreement. Check the voice and alignment by ear. Do not score or optimize them.",
    );
  if (!usePitch)
    hints.push(
      "Check isolation, intended key and alignment before using pitch.",
    );
  else if (!motion.fits)
    hints.push("No shared window supports periodic pitch on both tracks.");
  if (!useDynamics)
    hints.push(
      "Check isolation and paired voiced level coverage before using dynamics.",
    );
  if (quality.timeAlignment === "unverified" && (usePitch || useDynamics))
    hints.push(
      "No shared timing landmarks. Verify clip positions before interpreting local shape.",
    );
  else if (!useRhythm || !rhythm.intervals)
    hints.push(
      "Check timing against isolated, matching phrases with audible boundaries.",
    );

  // Keep a single point of comparison even if the shapes agree exactly.
  const differences = [...marks].filter(([, item]) => item.delta !== 0);
  const replay = differences.length ? differences : [...marks].slice(0, 1);
  return {
    metrics,
    reviewWindows: windows,
    dimensions: expressionDimensions,
    coverage: {
      referenceVoicedFrames: summary.referenceVoicedFrames,
      candidateVoicedFrames: summary.candidateVoicedFrames,
      voicedPairs: pairs.voiced.length,
      voicedFraction: voiced ? pairs.voiced.length / voiced : null,
      pitchPairs: pairs.pitch.length,
      pitchFraction: voiced ? pairs.pitch.length / voiced : null,
      dynamicsPairs: pairs.dynamics.length,
      dynamicsFraction: voiced ? pairs.dynamics.length / voiced : null,
      slideWindows: motion.slides,
      vibratoWindows: motion.fits,
      onsetPairs: rhythm.onsetPairs,
      releasePairs: rhythm.releasePairs,
      rhythmIntervals: rhythm.intervals,
    },
    centers: {
      referenceHz: pitch ? 2 ** (pitch.a / 1200) : null,
      candidateHz: pitch ? 2 ** (pitch.b / 1200) : null,
      referenceDbfs: dynamics?.a ?? null,
      candidateDbfs: dynamics?.b ?? null,
    },
    evidence: replay.map(([metric, { delta, first, last }]) => ({
      metric,
      delta,
      referenceStartSeconds: Math.max(0, first.a.timeSeconds - 0.1),
      referenceLastSeconds: Math.min(
        reference.at(-1)!.timeSeconds,
        last.a.timeSeconds + 0.1,
      ),
      candidateStartSeconds: Math.max(0, first.b.timeSeconds - 0.1),
      candidateLastSeconds: Math.min(
        candidate.at(-1)!.timeSeconds,
        last.b.timeSeconds + 0.1,
      ),
    })),
    basis:
      "Clip-relative voiced frame centers. Signed deltas are candidate minus reference, including local peaks behind unsigned MAEs. Shape uses separate medians. Span is P90 minus P10. Timing uses median edge shifts and changes in adjacent intervals. Pitch motion compares adjacent 200 ms means and includes note transitions. Periodicity uses one shared window. Audition to judge expression. These measurements cannot establish emotion or singer identity.",
    hints,
  };
}
