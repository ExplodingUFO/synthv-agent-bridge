import type { JointIterationInput } from "../actions/joint-iteration.js";
import { BridgeError } from "../errors.js";
import { improves, responseModel } from "./joint-response.js";

type Variable = JointIterationInput["variables"][number];
type Metrics = JointIterationInput["trials"][number]["metrics"];
type Proposal = {
  reason: "baseline" | "repeatBaseline" | "probe" | "joint" | "refine";
  ticks: number[];
};
type StopReason =
  | "invalidGoal"
  | "constraintViolation"
  | "converged"
  | "trialBudget"
  | "withinNoise"
  | "noSupportedTrials"
  | "exhausted";

// Integer coordinates keep equivalent decimal measurements out of the search.
function slack(v: Variable, value: number) {
  const scale = Math.max(Math.abs(v.initial), Math.abs(value));
  return Math.min(v.step / 4, 4 * Number.EPSILON * scale);
}

function valueAtTick(v: Variable, tick: number): number | null {
  if (tick === 0) return v.initial;
  if (!Number.isSafeInteger(tick)) return null;
  const raw = v.initial + tick * v.step;
  if (!Number.isFinite(raw)) return null;
  const value = Math.max(v.min, Math.min(v.max, raw));
  if (Math.abs(value - raw) > slack(v, raw)) return null;
  return Math.round((value - v.initial) / v.step) === tick ? value : null;
}

function tickBounds(v: Variable): [number, number] {
  function end(value: number) {
    const tick = (value - v.initial) / v.step;
    const nearest = Math.round(tick);
    if (valueAtTick(v, nearest) !== null) return nearest;
    const size = Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(Math.abs(tick)));
    return Math.sign(tick) * size;
  }
  return [end(v.min), end(v.max)];
}

function coordinate(v: Variable, value: number) {
  const tick = Math.round((value - v.initial) / v.step);
  const expected = valueAtTick(v, tick);
  if (
    value < v.min ||
    value > v.max ||
    expected === null ||
    Math.abs(expected - value) > (tick === 0 ? 0 : slack(v, value))
  )
    throw new BridgeError(
      "Use in-range values on the initial step grid.",
      "INVALID_ARGUMENT",
    );
  return tick;
}

function evaluator({ goals, constraints }: JointIterationInput) {
  // Normalize before summing so large finite weights cannot overflow.
  const roots = goals.map((g) => Math.sqrt(g.weight));
  const norm = Math.hypot(...roots);
  const weights = roots.map((r) => r / norm);
  function rms(errors: number[]) {
    return Math.hypot(...errors.map((e, i) => e * weights[i]!));
  }

  function assess(metrics: Metrics) {
    const unsupportedMetrics = new Set<string>();
    const missedGoals: string[] = [];
    const violatedConstraints: string[] = [];
    const errors = goals.map(({ metric, tolerance }) => {
      const value = metrics[metric];
      if (value == null || !Number.isFinite(value / tolerance)) {
        unsupportedMetrics.add(metric);
        return NaN;
      }
      if (Math.abs(value) > tolerance) missedGoals.push(metric);
      return value / tolerance;
    });
    for (const { metric, min, max } of constraints) {
      const value = metrics[metric];
      if (value == null || !Number.isFinite(value))
        unsupportedMetrics.add(metric);
      else if (
        (min !== undefined && value < min) ||
        (max !== undefined && value > max)
      )
        violatedConstraints.push(metric);
    }
    const score = rms(errors);
    return {
      score:
        !Number.isFinite(score) ||
        unsupportedMetrics.size ||
        violatedConstraints.length
          ? null
          : score,
      unsupportedMetrics: [...unsupportedMetrics],
      missedGoals,
      violatedConstraints,
    };
  }

  // A swing across zero can have equal scores. Measure the spread of each
  // signed residual before combining it in the same units as a score.
  function noise(repeats: Metrics[]) {
    const spans = goals.map(({ metric, tolerance }) => {
      const values = repeats.map((m) => m[metric]! / tolerance);
      return Math.max(...values) - Math.min(...values);
    });
    return rms(spans);
  }
  return { assess, noise, weights };
}

const key = (ticks: number[]) => ticks.join(",");

// Both strategies start with isolated measurements on the initial grid.
function search(
  variables: Variable[],
  measured: Map<string, number | null>,
  best: number[],
  baseline: number,
  noise: number,
  response?: ReturnType<typeof responseModel>,
): Proposal | null {
  const joint = variables.map(() => 0);
  let reverse: number[] | undefined;
  for (const [i, variable] of variables.entries()) {
    let tested = false;
    let lowest = baseline;
    let untried: number[] | undefined;
    for (const direction of [1, -1]) {
      if (valueAtTick(variable, direction) === null) continue;
      const ticks = variables.map(() => 0);
      ticks[i] = direction;
      const score = measured.get(key(ticks));
      if (score === undefined) {
        if (!response || response.allows(ticks)) untried ??= ticks;
        continue;
      }
      tested = true;
      // A small apparent gain can justify a combined measurement. Selection
      // below still requires a measured gain above the repeat noise floor.
      if (score !== null && improves(score, lowest, 0)) {
        lowest = score;
        joint[i] = direction;
      }
    }
    if (!tested && untried) return { reason: "probe", ticks: untried };
    if (!improves(lowest, baseline, noise)) reverse ??= untried;
  }
  const prediction = response?.predict();
  if (prediction) return { reason: "joint", ticks: prediction };
  if (
    joint.filter(Boolean).length > 1 &&
    !measured.has(key(joint)) &&
    (!response || response.allows(joint))
  )
    return { reason: "joint", ticks: joint };
  if (reverse) return { reason: "probe", ticks: reverse };

  // No detectable improvement: do not walk farther out on a flat response.
  if (best.every((t) => t === 0)) return null;
  for (const [i, variable] of variables.entries()) {
    const forward = Math.sign(best[i]!) || joint[i] || 1;
    for (const direction of [forward, -forward]) {
      const ticks = [...best];
      ticks[i] = best[i]! + direction;
      if (valueAtTick(variable, ticks[i]!) === null || measured.has(key(ticks)))
        continue;
      if (best[i] === 0) {
        const single = variables.map(() => 0);
        single[i] = direction;
        if (measured.get(key(single)) === null) continue;
      }
      if (response && !response.allows(ticks)) continue;
      return { reason: "refine", ticks };
    }
  }
  return null;
}

/** A stateless, read-only step. The caller supplies a fresh measurement per trial. */
export function planJointStep(input: JointIterationInput) {
  const { variables, trials, trialBudget, holdoutRanges } = input;
  const canStep = (v: Variable) =>
    valueAtTick(v, 1) !== null || valueAtTick(v, -1) !== null;
  if (!variables.every(canStep))
    throw new BridgeError(
      "Each variable needs a reachable step.",
      "INVALID_ARGUMENT",
    );
  const { assess, noise, weights } = evaluator(input);
  const positions: number[][] = [];
  const measured = new Map<string, number | null>();
  let baselineCount = 0;
  const assessments = trials.map(({ values, metrics }, i) => {
    const ticks = variables.map((v) => coordinate(v, values[v.name]!));
    const id = key(ticks);
    if (i === baselineCount && ticks.every((t) => t === 0)) baselineCount++;
    else if (baselineCount < 2 || measured.has(id))
      throw new BridgeError(
        "Start with the initial values twice. Only consecutive baselines may repeat.",
        "INVALID_ARGUMENT",
      );
    const result = assess(metrics);
    positions.push(ticks);
    measured.set(id, result.score);
    return { trialIndex: i + 1, ...result };
  });

  const baselines = assessments.slice(0, baselineCount);
  const candidates = assessments.slice(baselineCount);
  const rejected = baselines.find((a) => a.score === null);
  const spread =
    baselineCount >= 2 && !rejected
      ? noise(trials.slice(0, baselineCount).map((t) => t.metrics))
      : null;
  const noiseFloor = spread !== null && Number.isFinite(spread) ? spread : null;
  const invalidBaseline =
    rejected || (baselineCount >= 2 && noiseFloor === null);
  let best = invalidBaseline ? undefined : baselines[0];
  let converged =
    noiseFloor !== null && baselines.every((a) => !a.missedGoals.length);

  if (best && noiseFloor !== null) {
    const baseline = best.score!;
    for (const candidate of candidates) {
      const { score, missedGoals } = candidate;
      if (score === null || !improves(score, baseline, noiseFloor)) continue;
      // As in the scalar planner, satisfying every tolerance outranks a
      // lower aggregate error. Keep the earlier choice for unresolved ties.
      const passes = missedGoals.length === 0;
      if (
        passes !== converged
          ? !passes
          : !improves(score, best.score!, noiseFloor)
      )
        continue;
      best = candidate;
      converged = passes;
    }
  }

  function decide(): Proposal | StopReason {
    if (invalidBaseline)
      return rejected?.violatedConstraints.length
        ? "constraintViolation"
        : "invalidGoal";
    if (converged) return "converged";
    if (trials.length >= trialBudget) return "trialBudget";
    if (!best || noiseFloor === null)
      return {
        reason: baselineCount ? "repeatBaseline" : "baseline",
        ticks: variables.map(() => 0),
      };
    const baseline = baselines[0]!.score!;
    const bestIndex = best.trialIndex - 1;
    const position = positions[bestIndex]!;
    const proposal = search(
      variables,
      measured,
      position,
      baseline,
      noiseFloor,
      input.strategy === "response"
        ? responseModel({
            goals: input.goals,
            constraints: input.constraints,
            weights,
            samples: trials.map(({ metrics }, i) => ({
              metrics,
              ticks: positions[i]!,
              score: assessments[i]!.score,
            })),
            best: bestIndex,
            noise: noiseFloor,
            bounds: variables.map(tickBounds),
            available: (ticks) =>
              !measured.has(key(ticks)) &&
              ticks.every((t, i) => valueAtTick(variables[i]!, t) !== null),
          })
        : undefined,
    );
    if (proposal) return proposal;
    if (candidates.every((a) => a.score === null)) return "noSupportedTrials";
    if (
      best.trialIndex === 1 &&
      candidates.some(
        (a) => a.score !== null && !improves(baseline, a.score, noiseFloor),
      )
    )
      return "withinNoise";
    return "exhausted";
  }

  const decision = decide();
  const next = typeof decision === "string" ? null : decision;
  // Holdouts are read only after the search stops and the choice is frozen.
  const selected = best && trials[best.trialIndex - 1];
  const checks = next ? undefined : selected?.holdoutMetrics;
  return {
    bestIndex: best?.trialIndex ?? null,
    bestValues: selected?.values ?? null,
    nextValues: next
      ? Object.fromEntries(
          variables.map((v, i) => [v.name, valueAtTick(v, next.ticks[i]!)!]),
        )
      : null,
    reason: next?.reason ?? null,
    stopReason: typeof decision === "string" ? decision : null,
    trialBudget,
    remainingTrials: trialBudget - trials.length,
    baselineCount,
    noiseFloor,
    converged,
    assessments,
    holdoutRanges: holdoutRanges.map((range, i) => {
      const measurement = checks?.[i];
      if (!measurement) return { ...range, status: "pending" };
      const result = assess(measurement);
      const passed = result.score !== null && result.missedGoals.length === 0;
      return { ...range, status: passed ? "passed" : "failed", ...result };
    }),
    requiresReview: true,
  };
}
