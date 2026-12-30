import { pearson } from "./statistics.js";
import type { VocalFrame, AlignmentOptions } from "./voice-types.js";

type Pair = [reference: number, candidate: number];
type Feature = { pitch: number | null; db: number | null };
export const minimumPairs = 3;

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return (sorted[mid]! + sorted[(sorted.length - 1) >> 1]!) / 2;
}

function features(frames: readonly VocalFrame[]) {
  const raw = frames.map(({ f0Hz, confidence, rmsDbfs }) => ({
    pitch:
      f0Hz !== null && f0Hz > 0 && Number.isFinite(f0Hz) && confidence > 0
        ? 1200 * Math.log2(f0Hz)
        : null,
    db: Number.isFinite(rmsDbfs) ? rmsDbfs : null,
  }));
  const voiced = raw.filter((f) => f.pitch !== null);
  const levels = voiced.flatMap((f) => f.db ?? []);
  const key = voiced.length ? median(voiced.map((f) => f.pitch!)) : 0;
  const gain = levels.length ? median(levels) : 0;
  const centered = raw.map(({ pitch, db }) => ({
    pitch: pitch === null ? null : pitch - key,
    db: db === null ? null : db - gain,
  }));
  const first = raw.findIndex((f) => f.pitch !== null);
  return {
    frames,
    raw,
    centered,
    count: voiced.length,
    firstVoicedSeconds:
      voiced.length >= minimumPairs ? frames[first]!.timeSeconds : null,
  };
}

// Robust matching loss only. Errors and correlations below use original values.
function distance(a: Feature, b: Feature): number {
  if (a.pitch === null || b.pitch === null) return a.pitch === b.pitch ? 0 : 1;
  const pitch = Math.min(1, Math.abs(a.pitch - b.pitch) / 300);
  const level =
    a.db === null || b.db === null
      ? 0
      : Math.min(1, Math.abs(a.db - b.db) / 12);
  return 0.7 * pitch + 0.25 * level;
}

// Sum evidence instead of averaging over an increasingly small overlap.
// Silence earns nothing. Ties favor the smallest displacement.
function bestLag(a: Feature[], b: Feature[], radius: number): number | null {
  // An uninterrupted constant tone offers no timing landmarks.
  const varies = (frames: Feature[]) =>
    frames.some(
      (f) =>
        f.pitch !== frames[0]!.pitch ||
        (f.pitch !== null && f.db !== frames[0]!.db),
    );
  if (!varies(a) || !varies(b)) return null;
  let best = 0;
  let shift: number | null = null;
  const lower = Math.max(-radius, minimumPairs - a.length);
  const upper = Math.min(radius, b.length - minimumPairs);
  for (let k = lower; k <= upper; k++) {
    let score = 0,
      count = 0;
    for (let i = Math.max(0, -k); i < Math.min(a.length, b.length - k); i++) {
      const x = a[i]!,
        y = b[i + k]!;
      if (x.pitch === null || y.pitch === null) continue;
      score += 1 - distance(x, y);
      count++;
    }
    if (
      count >= minimumPairs &&
      (shift === null ||
        score > best ||
        (score === best && Math.abs(k) < Math.abs(shift)))
    ) {
      best = score;
      shift = k === 0 ? 0 : k;
    }
  }
  return shift;
}

function straight(n: number, m: number, shift: number): Pair[] {
  const pairs: Pair[] = [];
  for (let i = Math.max(0, -shift); i < Math.min(n, m - shift); i++) {
    pairs.push([i, i + shift]);
  }
  return pairs;
}

// Put the longer clip on the row axis. The nearest point on the shorter
// grid advances by at most one per row, so even a zero-width band connects
// both endpoints. Keep two cost rows and one byte per in-band traceback cell.
function elastic(a: Feature[], b: Feature[], radius: number): Pair[] {
  if (a.length < b.length) return elastic(b, a, radius).map(([j, i]) => [i, j]);
  const n = a.length,
    m = b.length;
  if (m < 2) return straight(n, m, 0);
  // Measure the allowed deviation on the longer timeline. Admit the
  // nearest cell when no integer point falls inside the continuous band.
  const project = (i: number) => (i * (m - 1)) / (n - 1);
  const start = (i: number) =>
    Math.max(
      0,
      Math.min(Math.round(project(i)), Math.ceil(project(i - radius))),
    );
  const trace: Uint8Array[] = [];
  let previous = new Float64Array(m).fill(Infinity);
  let current = new Float64Array(m);
  for (let i = 0; i < n; i++) {
    const center = project(i);
    const lo = start(i),
      hi = Math.min(
        m - 1,
        Math.max(Math.round(center), Math.floor(project(i + radius))),
      );
    const steps = new Uint8Array(hi - lo + 1);
    trace.push(steps);
    // The band endpoints move by at most one cell on the next row.
    if (lo > 0) current[lo - 1] = Infinity;
    if (hi + 1 < m) current[hi + 1] = Infinity;
    for (let j = lo; j <= hi; j++) {
      const diagonal = j > 0 ? previous[j - 1]! : i === 0 ? 0 : Infinity;
      const up = previous[j]! + 0.2;
      const left = j > lo ? current[j - 1]! + 0.2 : Infinity;
      const best = Math.min(diagonal, up, left);
      steps[j - lo] = best === diagonal ? 0 : best === up ? 1 : 2;
      // Favor the duration-scaled line through featureless stretches.
      current[j] = best + distance(a[i]!, b[j]!) + 0.001 * Math.abs(j - center);
    }
    [previous, current] = [current, previous];
  }
  const pairs: Pair[] = [];
  let i = n - 1,
    j = m - 1;
  while (i >= 0 && j >= 0) {
    pairs.push([i, j]);
    const step = trace[i]![j - start(i)]!;
    if (step !== 2) i--;
    if (step !== 1) j--;
  }
  return pairs.reverse();
}

function correlation(x: number[], y: number[]): number | null {
  if (
    x.length < minimumPairs ||
    Math.max(...x) - Math.min(...x) < 1e-8 ||
    Math.max(...y) - Math.min(...y) < 1e-8
  )
    return null;
  return pearson(x, y);
}

function mae(values: number[]): number | null {
  return values.length < minimumPairs
    ? null
    : values.reduce((sum, v) => sum + Math.abs(v), 0) / values.length;
}

function rmse(values: number[]): number | null {
  return values.length < minimumPairs
    ? null
    : Math.sqrt(values.reduce((sum, v) => sum + v * v, 0) / values.length);
}

export function pitchStatistics(deltas: number[]) {
  return {
    pitchOffsetCents: deltas.length >= minimumPairs ? median(deltas) : null,
    pitchMaeCents: mae(deltas),
    pitchRmseCents: rmse(deltas),
  };
}

/**
 * Signed differences are candidate minus reference. Timing metrics describe
 * the selected path (zero by construction on the timeline). The first voiced
 * frame difference is independent of that path. Correlations are descriptive,
 * since the alignment itself uses the same contours.
 */
export function comparePerformances(
  reference: readonly VocalFrame[],
  candidate: readonly VocalFrame[],
  options: AlignmentOptions,
): {
  summary: Record<string, unknown>;
  matches: Record<string, number | null>[];
} {
  const { summary, matches } = comparePath(
    features(reference),
    features(candidate),
    options,
  );
  return { summary, matches };
}

/** Share feature extraction across paths. Frame indices stay internal. */
export function prepareAlignments(
  reference: readonly VocalFrame[],
  candidate: readonly VocalFrame[],
  { maxShiftSeconds, hopMs }: AlignmentOptions,
) {
  const a = features(reference),
    b = features(candidate);
  return (alignment: AlignmentOptions["alignment"]) =>
    comparePath(a, b, { alignment, maxShiftSeconds, hopMs });
}

export type AlignmentResult = ReturnType<typeof comparePath>;

function comparePath(
  a: ReturnType<typeof features>,
  b: ReturnType<typeof features>,
  { alignment, maxShiftSeconds, hopMs }: AlignmentOptions,
) {
  const reference = a.frames,
    candidate = b.frames;
  const radius = Math.floor((maxShiftSeconds * 1000) / hopMs);
  const lag =
    alignment === "lag" ? bestLag(a.centered, b.centered, radius) : null;
  const pairs =
    alignment === "elastic"
      ? elastic(a.centered, b.centered, radius)
      : straight(reference.length, candidate.length, lag ?? 0);
  const scale =
    alignment === "elastic" && reference.length > 1
      ? (candidate.length - 1) / (reference.length - 1)
      : 1;

  const x: number[] = [],
    y: number[] = [],
    dbX: number[] = [],
    dbY: number[] = [];
  const deltas: number[] = [],
    timing: number[] = [],
    deviations: number[] = [];
  let lastI = -1,
    lastJ = -1;
  const matches = pairs.map(([i, j]) => {
    const left = a.raw[i]!,
      right = b.raw[j]!;
    const referenceTimeSeconds = reference[i]!.timeSeconds;
    const candidateTimeSeconds = candidate[j]!.timeSeconds;
    const timingDeltaSeconds = candidateTimeSeconds - referenceTimeSeconds;
    const deviationSeconds =
      candidateTimeSeconds - referenceTimeSeconds * scale;
    const pitchDeltaCents =
      left.pitch !== null && right.pitch !== null
        ? right.pitch - left.pitch
        : null;
    const levelDeltaDb =
      left.db !== null && right.db !== null ? right.db - left.db : null;
    // Repeated DTW frames stay visible but cannot multiply the sample size.
    const used = pitchDeltaCents !== null && i > lastI && j > lastJ;
    if (used) {
      lastI = i;
      lastJ = j;
      x.push(left.pitch!);
      y.push(right.pitch!);
      deltas.push(pitchDeltaCents);
      timing.push(timingDeltaSeconds);
      deviations.push(deviationSeconds);
      if (levelDeltaDb !== null) {
        dbX.push(left.db!);
        dbY.push(right.db!);
      }
    }
    return {
      referenceTimeSeconds,
      candidateTimeSeconds,
      timingDeltaSeconds,
      deviationSeconds,
      pitchDeltaCents,
      levelDeltaDb,
      usedForMetrics: Number(used),
    };
  });
  const count = deltas.length;
  const pitch = pitchStatistics(deltas);
  const offset = pitch.pitchOffsetCents;
  const centered = offset === null ? [] : deltas.map((v) => v - offset);
  return {
    pairs,
    summary: {
      alignment,
      matchCount: matches.length,
      referenceVoicedFrames: a.count,
      candidateVoicedFrames: b.count,
      pitchPairCount: count,
      dynamicsPairCount: dbX.length,
      referenceVoicedCoverage: a.count ? count / a.count : null,
      candidateVoicedCoverage: b.count ? count / b.count : null,
      voicedAgreement:
        Math.max(a.count, b.count) >= minimumPairs
          ? (2 * count) / (a.count + b.count)
          : null,
      ...pitch,
      centeredPitchMaeCents: mae(centered),
      centeredPitchRmseCents: rmse(centered),
      pitchCorrelation: correlation(x, y),
      dynamicsCorrelation: correlation(dbX, dbY),
      firstVoicedDeltaSeconds:
        a.firstVoicedSeconds === null || b.firstVoicedSeconds === null
          ? null
          : b.firstVoicedSeconds - a.firstVoicedSeconds,
      lagSeconds: lag === null ? null : (lag * hopMs) / 1000,
      medianTimingDeltaSeconds: count >= minimumPairs ? median(timing) : null,
      timingMaeSeconds: mae(timing),
      deviationMaeSeconds: mae(deviations),
    },
    matches: matches.map((match) => ({
      ...match,
      centeredPitchDeltaCents:
        offset !== null && match.pitchDeltaCents !== null
          ? match.pitchDeltaCents - offset
          : null,
    })),
  };
}
