interface IterationInput {
  controls: {
    min: number;
    max: number;
    resolution: number;
    maxStep: number;
    probeStep: number;
  };
  goals: readonly { metric: string; tolerance: number; weight: number }[];
  trials: readonly { value: number; metrics: Record<string, number | null> }[];
  maxTrials: number;
}

interface IterationPlan {
  bestIndex: number;
  bestValue: number;
  nextValue: number | null;
  reason: string;
  converged: boolean;
  scores: (number | null)[];
}

interface Observation {
  index: number;
  value: number;
  errors: number[];
  score: number;
  converged: boolean;
}

// Fit each normalized residual along best + t * (other - best). Minimize
// weighted squared error, preferring a joint tolerance interval when it exists.
function secantTick(
  best: Observation,
  other: Observation,
  goals: IterationInput["goals"],
  tick: (value: number) => number,
): number | null {
  let cross = 0;
  let slopeSquared = 0;
  let low = -Infinity;
  let high = Infinity;
  for (const [i, { weight }] of goals.entries()) {
    const error = best.errors[i]!;
    const slope = other.errors[i]! - error;
    if (slope === 0) {
      if (Math.abs(error) > 1) low = Infinity;
      continue;
    }
    cross += weight * error * slope;
    slopeSquared += weight * slope * slope;
    const center = -error / slope;
    const radius = 1 / Math.abs(slope);
    low = Math.max(low, center - radius);
    high = Math.min(high, center + radius);
  }
  if (!slopeSquared) return null;
  const at = (t: number) => tick(best.value + t * (other.value - best.value));
  const optimum = at(-cross / slopeSquared);
  if (low > high) return optimum;

  // Round the feasible interval inward so quantization cannot undo a match.
  const a = at(low);
  const b = at(high);
  const first = Math.ceil(Math.min(a, b));
  const last = Math.floor(Math.max(a, b));
  return first <= last ? Math.min(last, Math.max(first, optimum)) : optimum;
}

/** Plan one measurement from a validated history, with the baseline first. */
export function planIteration({
  controls,
  goals,
  trials,
  maxTrials,
}: IterationInput): IterationPlan {
  const baseline = trials[0]!.value;
  const totalWeight = goals.reduce((sum, goal) => sum + goal.weight, 0);
  const observations: Observation[] = [];
  const scores = trials.map(({ value, metrics }, index) => {
    const errors: number[] = [];
    let squared = 0;
    for (const { metric, tolerance, weight } of goals) {
      const raw = metrics[metric];
      if (
        !Object.hasOwn(metrics, metric) ||
        typeof raw !== "number" ||
        !Number.isFinite(raw)
      )
        return null;
      const error = raw / tolerance;
      errors.push(error);
      squared += weight * error * error;
    }
    const score = Math.sqrt(squared / totalWeight);
    if (!Number.isFinite(score)) return null;
    observations.push({
      index: index + 1,
      value,
      errors,
      score,
      converged: errors.every((error) => Math.abs(error) <= 1),
    });
    return score;
  });

  // Stable sort leaves equal scores in measurement order.
  const best = observations.sort(
    (a, b) => Number(b.converged) - Number(a.converged) || a.score - b.score,
  )[0];
  const plan = (
    reason: string,
    nextValue: number | null = null,
  ): IterationPlan => ({
    bestIndex: best?.index ?? 1,
    bestValue: best?.value ?? baseline,
    nextValue,
    reason,
    converged: best?.converged ?? false,
    scores,
  });
  if (!best) return plan("noSupportedData");
  if (best.converged) return plan("converged");
  if (trials.length >= maxTrials) return plan("maxTrials");

  const { min, max, resolution, maxStep, probeStep } = controls;
  const lower = Math.max(min, best.value - maxStep);
  const upper = Math.min(max, best.value + maxStep);
  // Snap near-integer coordinates to absorb roundoff at decimal boundaries.
  const tick = (value: number) => {
    const x = (value - baseline) / resolution;
    const nearest = Math.round(x);
    const noise =
      (4 * Number.EPSILON * (Math.abs(value) + Math.abs(baseline))) /
      resolution;
    return Math.abs(x - nearest) <= Math.min(noise, 0.25) ? nearest : x;
  };
  const first = Math.ceil(tick(lower));
  const last = Math.floor(tick(upper));
  if (first > last) return plan("exhausted");
  const tried = new Set(trials.map(({ value }) => tick(value)));
  const candidateAtTick = (target: number) => {
    const step = Math.max(first, Math.min(last, Math.round(target)));
    if (tried.has(step)) return null;
    const value = Math.max(
      lower,
      Math.min(upper, baseline + step * resolution),
    );
    return Number.isFinite(value) &&
      !trials.some((trial) => trial.value === value)
      ? value
      : null;
  };

  const distance = (sample: Observation) => Math.abs(sample.value - best.value);
  const neighbor = observations
    .slice(1)
    .sort((a, b) => distance(a) - distance(b))[0];
  if (neighbor) {
    const target = secantTick(best, neighbor, goals, tick);
    if (target !== null) {
      const next = candidateAtTick(target);
      if (next !== null) return plan("secant", next);
    }
  }

  // Try the requested direction first, then the unmeasured side of the best.
  // Even an unsupported measurement consumes its position and trial budget.
  for (const delta of [probeStep, -probeStep]) {
    if (trials.some(({ value }) => (value - best.value) * delta > 0)) continue;
    const offset = Math.sign(delta) * Math.max(resolution, Math.abs(delta));
    const next = candidateAtTick(tick(best.value + offset));
    if (next !== null) return plan("probe", next);
  }

  // Bisect gaps touching the incumbent first, then explore remaining gaps.
  // The work depends on history length, never on the number of grid points.
  const points = [
    lower,
    ...trials
      .map(({ value }) => value)
      .filter((value) => lower < value && value < upper),
    upper,
  ].sort((a, b) => a - b);
  const gaps = points.slice(1).map((right, i) => {
    const left = points[i]!;
    return { left, right, local: left === best.value || right === best.value };
  });
  gaps.sort(
    (a, b) =>
      Number(b.local) - Number(a.local) ||
      b.right - b.left - (a.right - a.left),
  );
  for (const { left, right } of gaps) {
    const next = candidateAtTick(tick((left + right) / 2));
    if (next !== null) return plan("refine", next);
  }
  for (const bound of [lower, upper]) {
    const next = candidateAtTick(tick(bound));
    if (next !== null) return plan("refine", next);
  }
  return plan("exhausted");
}
