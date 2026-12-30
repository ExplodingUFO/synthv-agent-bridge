import type { JointIterationInput } from "../actions/joint-iteration.js";

type Sample = {
  ticks: number[];
  metrics: JointIterationInput["trials"][number]["metrics"];
  score: number | null;
};
type ResponseInput = Pick<JointIterationInput, "goals" | "constraints"> & {
  samples: Sample[];
  best: number;
  weights: number[];
  noise: number;
  bounds: [number, number][];
  available: (ticks: number[]) => boolean;
};

// Use the same floating-point margin for probe evidence and score gains.
export function improves(score: number, reference: number, noise: number) {
  const roundoff = 4 * Number.EPSILON * Math.max(score, reference);
  return reference - score > noise + roundoff;
}

function dot(a: number[], b: number[]) {
  return a.reduce((sum, x, i) => sum + x * b[i]!, 0);
}

// Scale each column to unit response, so a fine grid isn't penalized for
// needing more ticks. A small diagonal ridge keeps redundant controls usable.
// The positive definite system has at most 16 rows.
function solve(columns: number[][], residual: number[]) {
  const scales = columns.map((c) => Math.hypot(...c) || 1);
  const unit = columns.map((c, i) => c.map((x) => x / scales[i]!));
  const rows = unit.map((a, i) => [
    ...unit.map((b, j) => dot(a, b) + (i === j ? 1e-12 : 0)),
    -dot(a, residual),
  ]);
  const n = rows.length;
  for (let i = 0; i < n; i++) {
    const pivot = rows[i]!;
    for (let j = i + 1; j < n; j++) {
      const row = rows[j]!;
      const factor = row[i]! / pivot[i]!;
      for (let k = i + 1; k <= n; k++) row[k] = row[k]! - factor * pivot[k]!;
    }
  }
  const result = Array<number>(n);
  for (let i = n - 1; i >= 0; i--) {
    const row = rows[i]!;
    let rhs = row[n]!;
    for (let j = i + 1; j < n; j++) rhs -= row[j]! * result[j]!;
    result[i] = rhs / row[i]!;
  }
  return result.map((x, i) => x / scales[i]!);
}

// Fix one saturated control per pass, then let the remaining controls
// compensate. Neither the solve nor the line search enumerates grid points.
function boundedStep(
  columns: number[][],
  residual: number[],
  origin: number[],
  bounds: ResponseInput["bounds"],
) {
  const step = origin.map(() => 0);
  const free = columns.map((_, i) => i);
  while (free.length) {
    const delta = solve(
      free.map((i) => columns[i]!),
      residual,
    );
    if (!delta.every(Number.isFinite)) return null;
    let fixed = -1;
    let excess = 0;
    for (const [j, i] of free.entries()) {
      const [min, max] = bounds[i]!;
      const x = delta[j]!;
      step[i] = Math.max(min - origin[i]!, Math.min(max - origin[i]!, x));
      const gap = Math.abs(x - step[i]!) * Math.hypot(...columns[i]!);
      if (gap > excess) {
        fixed = j;
        excess = gap;
      }
    }
    if (fixed < 0) break;
    const i = free.splice(fixed, 1)[0]!;
    residual = residual.map((r, j) => r + columns[i]![j]! * step[i]!);
  }
  return step;
}

/** Fit signed per-tick effects from supported isolated probes only.
 * Re-anchor at the measured incumbent. Predictions never enter the ranking.
 */
export function responseModel({
  goals,
  constraints,
  samples,
  best,
  weights,
  noise,
  bounds,
  available,
}: ResponseInput) {
  const baseline = samples[0]!;
  const anchor = samples[best]!;
  const residuals = (sample: Sample) =>
    goals.map(
      ({ metric, tolerance }, j) =>
        (sample.metrics[metric]! / tolerance) * weights[j]!,
    );
  const current = residuals(anchor);
  const columns = bounds.map(() => goals.map(() => 0));
  const guards = constraints.map(() => bounds.map(() => 0));
  for (const sample of samples) {
    const { ticks, metrics } = sample;
    const i = ticks.findIndex(Boolean);
    if (i < 0 || ticks.some((t, j) => j !== i && t !== 0)) continue;
    const distance = ticks[i]!;
    if (sample.score === null) {
      // Don't extrapolate through a rejected isolated measurement.
      const limit = bounds[i]!;
      if (distance > 0) limit[1] = Math.min(limit[1], distance - 1);
      else limit[0] = Math.max(limit[0], distance + 1);
      continue;
    }
    // A flat or noisy goal can still have a measurable constraint slope.
    for (const [j, { metric }] of constraints.entries())
      guards[j]![i] = (metrics[metric]! - baseline.metrics[metric]!) / distance;

    // Match repeat spread: subtract normalized residuals before weighting.
    const change = goals.map(
      ({ metric, tolerance }, j) =>
        (metrics[metric]! / tolerance - baseline.metrics[metric]! / tolerance) *
        weights[j]!,
    );
    const magnitude = Math.hypot(...change);
    if (Number.isFinite(magnitude) && improves(0, magnitude, noise))
      columns[i] = change.map((x) => x / distance);
  }

  function allows(ticks: number[]) {
    if (!available(ticks)) return false;
    if (bounds.some(([min, max], i) => ticks[i]! < min || ticks[i]! > max))
      return false;
    const move = ticks.map((x, i) => x - anchor.ticks[i]!);
    return constraints.every(({ metric, min, max }, j) => {
      const value = anchor.metrics[metric]! + dot(guards[j]!, move);
      return (
        Number.isFinite(value) &&
        (min === undefined || value >= min) &&
        (max === undefined || value <= max)
      );
    });
  }

  function predict() {
    const step = boundedStep(columns, current, anchor.ticks, bounds);
    if (!step) return null;
    // Rounding several redundant controls independently can lose their entire
    // combined gain. Correct the quantization error in one coordinate sweep.
    const rounded = step.map(Math.round);
    const error = current.map((r, j) =>
      columns.reduce((sum, c, i) => sum + c[j]! * rounded[i]!, r),
    );
    for (const [i, column] of columns.entries()) {
      const norm = Math.hypot(...column);
      if (!norm) continue;
      const correction = Math.round(-dot(column, error) / norm / norm);
      const tick = anchor.ticks[i]! + rounded[i]! + correction;
      const [min, max] = bounds[i]!;
      if (!Number.isSafeInteger(tick) || tick < min || tick > max) continue;
      rounded[i] = rounded[i]! + correction;
      for (const [j, x] of column.entries()) error[j] = error[j]! + x * correction;
    }

    // Limit the ray to predicted hard bounds and recheck after snapping.
    let fraction = 1;
    for (const [j, { metric, min, max }] of constraints.entries()) {
      const slope = dot(guards[j]!, rounded);
      const bound = slope > 0 ? max : min;
      if (bound !== undefined && slope !== 0)
        fraction = Math.min(fraction, (bound - anchor.metrics[metric]!) / slope);
    }
    for (let attempt = 0; attempt < 12 && fraction > 0; attempt++, fraction /= 2) {
      const ticks = rounded.map((x, i) =>
        Math.round(anchor.ticks[i]! + x * fraction),
      );
      if (!allows(ticks)) continue;
      const move = ticks.map((x, i) => x - anchor.ticks[i]!);
      const predicted = current.map((r, j) =>
        columns.reduce((sum, c, i) => sum + c[j]! * move[i]!, r),
      );
      if (improves(Math.hypot(...predicted), anchor.score!, noise)) return ticks;
    }
    return null;
  }

  return { allows, predict };
}
