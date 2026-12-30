import { z } from "zod";
import { planJointStep } from "../audio/joint-iteration.js";
import { BridgeError } from "../errors.js";

const name = z
  .string()
  .min(1)
  .max(64)
  .refine(
    (key) => key === key.trim() && !Object.hasOwn(Object.prototype, key),
    "Use a distinct name without surrounding whitespace or reserved object keys.",
  );
const variable = z
  .strictObject({
    name,
    min: z.number(),
    max: z.number(),
    step: z.number().positive(),
    initial: z.number(),
  })
  .refine(
    ({ min, max, initial }) => min < max && min <= initial && initial <= max,
    "Use ordered bounds containing the initial value.",
  );
const goal = z.strictObject({
  metric: name,
  tolerance: z.number().positive(),
  weight: z.number().positive().default(1),
});
const constraint = z
  .strictObject({
    metric: name,
    min: z.number().optional(),
    max: z.number().optional(),
  })
  .refine(
    ({ min, max }) =>
      min === undefined ? max !== undefined : max === undefined || min <= max,
    "Provide at least one inclusive bound and order paired bounds.",
  );
const range = z
  .strictObject({
    startSeconds: z.number().nonnegative(),
    endSeconds: z.number().positive(),
  })
  .refine(
    (r) => r.startSeconds < r.endSeconds,
    "Use a nonempty half-open range.",
  );
const metrics = z.record(name, z.number().nullable());
const trial = z.strictObject({
  values: z.record(name, z.number()),
  metrics: metrics.describe(
    "Exactly the goal and constraint keys. Use null for unsupported evidence.",
  ),
  holdoutMetrics: z
    .array(metrics.nullable())
    .max(16)
    .optional()
    .describe(
      "Separate review measurements in holdoutRanges order. Use null for pending ranges.",
    ),
});

export const jointIterationSchema = z.strictObject({
  strategy: z
    .literal("response")
    .optional()
    .describe(
      "Use measured signed responses to propose bounded multi-step moves after isolated probes. Omit for one-step search.",
    ),
  variables: z
    .array(variable)
    .min(1)
    .max(16)
    .describe(
      "Named controls on grids anchored at initial. Isolated probes move one step within bounds.",
    ),
  goals: z
    .array(goal)
    .min(1)
    .max(16)
    .describe(
      "Use signed residuals (measurement minus target). All goals must be measurable.",
    ),
  constraints: z
    .array(constraint)
    .max(16)
    .default([])
    .describe(
      "Hard limits on measured metrics. Equal bounds can guard a locked value.",
    ),
  trainingRange: range.optional(),
  holdoutRanges: z
    .array(range)
    .max(16)
    .default([])
    .describe(
      "Disjoint timeline ranges reserved for review. Exclude them from training metrics.",
    ),
  trialBudget: z
    .number()
    .int()
    .min(1)
    .max(32)
    .describe(
      "Total measurements including the baseline, its repeats and rejected trials.",
    ),
  trials: z
    .array(trial)
    .max(32)
    .default([])
    .describe(
      "Start empty or supply the initial settings first, repeated at least once before distinct candidates.",
    ),
});
export type JointIterationInput = z.output<typeof jointIterationSchema>;

function invalid(message: string): never {
  throw new BridgeError(message, "INVALID_ARGUMENT");
}

function exactKeys(record: object, keys: Set<string>) {
  const fields = Object.keys(record);
  return fields.length === keys.size && fields.every((key) => keys.has(key));
}

export function planJointIteration(
  input: z.output<typeof jointIterationSchema>,
) {
  const {
    variables,
    goals,
    constraints,
    trainingRange,
    holdoutRanges,
    trials,
  } = input;
  const controls = new Set(variables.map((v) => v.name));
  const targets = new Map(goals.map((g) => [g.metric, g.tolerance]));
  const limits = new Set(constraints.map((c) => c.metric));
  if (
    controls.size !== variables.length ||
    targets.size !== goals.length ||
    limits.size !== constraints.length
  )
    invalid("Use distinct names within variables, goals and constraints.");
  if (trials.length > input.trialBudget)
    invalid("The measurement history exceeds trialBudget.");
  for (const { metric, min, max } of constraints) {
    const tolerance = targets.get(metric);
    if (tolerance === undefined) continue;
    if (
      (min !== undefined && min > tolerance) ||
      (max !== undefined && max < -tolerance)
    )
      invalid(
        "A constraint excludes the entire tolerance interval of its goal.",
      );
  }

  const ranges = [...holdoutRanges];
  if (trainingRange) ranges.push(trainingRange);
  ranges.sort((a, b) => a.startSeconds - b.startSeconds);
  if (
    ranges.some((r, i) => i > 0 && r.startSeconds < ranges[i - 1]!.endSeconds)
  )
    invalid("Keep training and holdout ranges disjoint.");

  const keys = new Set([...targets.keys(), ...limits]);
  for (const { values, metrics, holdoutMetrics } of trials) {
    if (!exactKeys(values, controls) || !exactKeys(metrics, keys))
      invalid(
        "Supply exactly the declared variables and metrics in every trial.",
      );
    if (
      holdoutMetrics &&
      (holdoutMetrics.length !== holdoutRanges.length ||
        holdoutMetrics.some((m) => m !== null && !exactKeys(m, keys)))
    )
      invalid("Match holdouts to ranges in order using the same metric keys.");
  }
  return planJointStep(input);
}
