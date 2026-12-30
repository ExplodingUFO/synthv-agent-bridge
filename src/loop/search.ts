import { z } from "zod";
import { type Call, type LoopConfig, requireState } from "./contract.js";
import { type ControlValue, matchesValue } from "./target.js";
import {
  jointIterationSchema,
  planJointIteration,
} from "../actions/joint-iteration.js";

interface Observation {
  value: ControlValue;
  metrics: Record<string, number | null>;
}
const scalarDecision = z.object({
  bestIndex: z.number().int().positive(),
  bestValue: z.number(),
  nextValue: z.number().nullable(),
  reason: z.string(),
  converged: z.boolean(),
  scores: z.array(z.number().nullable()),
});
const vector = z.record(z.string(), z.number());
const jointDecision = z.object({
  bestIndex: z.number().int().positive().nullable(),
  bestValues: vector.nullable(),
  nextValues: vector.nullable(),
  reason: z.string().nullable(),
  stopReason: z.string().nullable(),
  converged: z.boolean(),
  noiseFloor: z.number().nullable(),
  assessments: z.array(z.object({ score: z.number().nullable() })),
});

// A proposal and a previously measured winner have the same representation.
// A new value must be in the declared domain before the first write preview.
interface Decision {
  bestIndex: number;
  bestValue: ControlValue;
  nextValue: ControlValue | null;
  reason: string;
  converged: boolean;
  scores: (number | null)[];
  noiseFloor?: number | null;
}
export function bindSearch(
  config: LoopConfig,
  call: Call,
  baseline: ControlValue,
): (history: Observation[], confirmation?: boolean) => Promise<Decision> {
  const goals = config.goals.map(({ metric, tolerance, weight }) => ({
    metric,
    tolerance,
    weight,
  }));
  const invoke = (args: object) =>
    call("sv_query", { action: "plan_vocal_iteration", args });
  if ("controls" in config) {
    const { controls } = config;
    const valid = (v: ControlValue) =>
      typeof v === "number" && v >= controls.min && v <= controls.max;
    requireState(valid(baseline), "Baseline is outside the control range.");
    return async (history: Observation[], confirmation = false) => {
      const trials = history.map(({ value, metrics }) => ({ value, metrics }));
      const plan = scalarDecision.parse(
        await invoke({
          controls,
          goals,
          maxTrials: confirmation ? trials.length : config.maxTrials,
          trials,
        }),
      );
      requireState(
        plan.nextValue === null || valid(plan.nextValue),
        "Trial outside the tuning budget.",
      );
      return plan;
    };
  }
  requireState(
    typeof baseline !== "number",
    "A joint search needs a Voice baseline.",
  );
  const variables = config.variables.map((v) => ({
    ...v,
    initial: baseline[v.name]!,
  }));
  const request = {
    variables,
    goals,
    trialBudget: config.maxTrials,
    ...(config.strategy ? { strategy: config.strategy } : {}),
  };
  // Reject unreachable grids and unsupported parameter names even in preview.
  planJointIteration(jointIterationSchema.parse(request));
  const inBounds = (v: Record<string, number>) =>
    Object.keys(v).length === variables.length &&
    variables.every(
      ({ name, min, max }) =>
        Object.hasOwn(v, name) && v[name]! >= min && v[name]! <= max,
    );
  return async (history: Observation[], confirmation = false) => {
    const trials = history.map(({ value, metrics }) => ({
      values: value,
      metrics,
    }));
    const plan = jointDecision.parse(
      await invoke({
        ...request,
        trialBudget: confirmation ? trials.length : config.maxTrials,
        trials,
      }),
    );
    const { bestIndex, bestValues, nextValues } = plan;
    requireState(
      (bestIndex === null && bestValues === null) ||
        (bestIndex !== null &&
          bestIndex <= trials.length &&
          bestValues &&
          matchesValue(history[bestIndex - 1]!.value, bestValues)),
      "Unknown joint winner.",
    );
    if (nextValues) {
      requireState(
        inBounds(nextValues),
        "Joint proposal outside the selected parameters or bounds.",
      );
      const repeat = trials.length === 1 && matchesValue(nextValues, baseline);
      requireState(
        repeat ||
          (trials.length >= 2 &&
            !history.some((t) => matchesValue(t.value, nextValues))),
        "Unexpected repeated Voice trial.",
      );
    }
    return {
      bestIndex: bestIndex ?? 1,
      bestValue: bestIndex === null ? baseline : history[bestIndex - 1]!.value,
      nextValue: nextValues,
      reason: plan.stopReason ?? plan.reason ?? "exhausted",
      converged: plan.converged,
      noiseFloor: plan.noiseFloor,
      scores: plan.assessments.map((a) => a.score),
    };
  };
}
