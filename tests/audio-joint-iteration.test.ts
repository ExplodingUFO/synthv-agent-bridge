import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  jointIterationSchema,
  planJointIteration,
} from "../src/actions/joint-iteration.js";
import { BridgeError } from "../src/errors.js";

const variable = { name: "x", min: 0, max: 2, initial: 0, step: 1 };
const goal = { metric: "error", tolerance: 0.1 };
const defaults = {
  variables: [variable, { ...variable, name: "y" }],
  goals: [goal],
  trialBudget: 10,
};
const trial = (x: number, y: number, error: number | null) => ({
  values: { x, y },
  metrics: { error },
});
const base = trial(0, 0, 6);
const plan = (input: unknown) =>
  planJointIteration(jointIterationSchema.parse(input));
const invalid = (input: unknown) =>
  assert.throws(
    () => plan(input),
    (error) =>
      error instanceof z.ZodError ||
      (error instanceof BridgeError && error.code === "INVALID_ARGUMENT"),
  );

test("the strict object exposes a serializable, independent action branch", () => {
  const schema = z.toJSONSchema(jointIterationSchema, { io: "input" });
  assert.equal(schema.type, "object");
  assert.equal(schema.additionalProperties, false);
  invalid({ ...defaults, controls: {} });
  invalid({ ...defaults, trials: [{ ...base, value: 0 }] });
  invalid({ ...defaults, variables: [{ ...variable, arbitrary: true }] });
  invalid({ ...defaults, goals: [{ ...goal, tolerance: 0 }] });
  invalid({ ...defaults, goals: [{ ...goal, weight: -1 }] });
  invalid({ ...defaults, goals: [] });
  invalid({ ...defaults, trialBudget: 33 });
});

test("feedback plans baseline, repeat, isolated steps, joint and local refinement", () => {
  const trials: ReturnType<typeof trial>[] = [];
  for (const [reason, x, y] of [
    ["baseline", 0, 0],
    ["repeatBaseline", 0, 0],
    ["probe", 1, 0],
    ["probe", 0, 1],
    ["joint", 1, 1],
    ["refine", 2, 1],
    ["refine", 2, 2],
  ] as const) {
    const input = jointIterationSchema.parse({ ...defaults, trials });
    const before = structuredClone(input);
    const step = planJointIteration(input);
    assert.deepEqual(planJointIteration(input), step);
    assert.deepEqual(input, before);
    assert.equal(step.stopReason, null);
    assert.equal(step.reason, reason);
    assert.deepEqual(step.nextValues, { x, y });
    assert.equal(step.remainingTrials, defaults.trialBudget - trials.length);
    trials.push(trial(x, y, 6 - 2 * x - y));
  }
  const result = plan({ ...defaults, trials, trialBudget: trials.length });
  assert.equal(result.bestIndex, 7);
  assert.deepEqual(result.bestValues, { x: 2, y: 2 });
  assert.equal(result.stopReason, "converged");
  assert.equal(result.nextValues, null);
  assert.equal(result.noiseFloor, 0);
  assert.equal(result.remainingTrials, 0);
  assert.equal(result.requiresReview, true);
});

test("a worse probe reverses direction before combining with a supported step", () => {
  const input = {
    ...defaults,
    variables: [{ ...variable, min: -2 }, defaults.variables[1]],
    trials: [base, base, trial(1, 0, 7), trial(0, 1, 5)],
  };
  assert.deepEqual(plan(input).nextValues, { x: -1, y: 0 });
  input.trials.push(trial(-1, 0, 4));
  const result = plan(input);
  assert.equal(result.reason, "joint");
  assert.deepEqual(result.nextValues, { x: -1, y: 1 });
  assert.equal(result.bestIndex, 5);
});

test("signed repeat spread prevents apparent convergence below or at noise", () => {
  for (const [repeat, error, floor] of [
    [-6, 0, 120],
    [3, 3, 30],
    [3, 4, 30],
  ] as const) {
    const result = plan({
      ...defaults,
      trials: [
        base,
        base,
        trial(0, 0, repeat),
        trial(1, 0, error),
        trial(0, 1, 7),
      ],
    });
    assert.equal(result.baselineCount, 3);
    assert.equal(result.noiseFloor, floor);
    assert.equal(result.converged, false);
    assert.equal(result.bestIndex, 1);
    assert.equal(result.stopReason, "withinNoise");
    assert.equal(result.nextValues, null);
  }
  const pass = trial(0, 0, 0);
  assert.equal(plan({ ...defaults, trials: [pass] }).reason, "repeatBaseline");
  assert.equal(
    plan({ ...defaults, trials: [pass, pass] }).stopReason,
    "converged",
  );
  assert.equal(plan({ ...defaults, trials: [pass, base] }).converged, false);
});

test("two small gains can justify a joint probe without selecting either trial", () => {
  const trials = [base, trial(0, 0, 4), trial(1, 0, 5), trial(0, 1, 5)];
  const probe = plan({ ...defaults, trials });
  assert.equal(probe.bestIndex, 1);
  assert.equal(probe.reason, "joint");
  assert.deepEqual(probe.nextValues, { x: 1, y: 1 });
  trials.push(trial(1, 1, 0));
  const stop = plan({ ...defaults, trials });
  assert.equal(stop.stopReason, "converged");
  assert.equal(stop.bestIndex, 5);
});

test("weighted signed residuals retain per-goal tradeoffs and finite scores", () => {
  const evidence = (x: number, y: number, a: number, b: number) => ({
    values: { x, y },
    metrics: { a, b },
  });
  const result = plan({
    ...defaults,
    goals: [
      { metric: "a", weight: 3, tolerance: 2 },
      { metric: "b", weight: 1, tolerance: 0.5 },
    ],
    trials: [
      evidence(0, 0, 4, -2),
      evidence(0, 0, 4, -2),
      evidence(1, 0, 0, 1),
      evidence(0, 1, 3, 0),
    ],
  });
  assert.ok(Math.abs(result.assessments[0]!.score! - Math.sqrt(7)) < 1e-12);
  assert.deepEqual(result.assessments[2]!.missedGoals, ["b"]);
  assert.equal(result.bestIndex, 3);
  assert.equal(result.reason, "joint");
});

test("a supported all-goal match wins over a lower score missing one goal", () => {
  const initial = { values: base.values, metrics: { a: 4, b: 4 } };
  const result = plan({
    ...defaults,
    goals: [
      { metric: "a", tolerance: 1 },
      { metric: "b", tolerance: 1 },
    ],
    trials: [
      initial,
      initial,
      { values: { x: 1, y: 0 }, metrics: { a: 0, b: 1.1 } },
      { values: { x: 0, y: 1 }, metrics: { a: -1, b: 1 } },
    ],
  });
  assert.equal(result.stopReason, "converged");
  assert.equal(result.bestIndex, 4);
});

test("constraints reject lock changes, neighbor damage and absent measurements", () => {
  const evidence = (
    x: number,
    y: number,
    guard: number | null,
    lock: number,
  ) => ({
    values: { x, y },
    metrics: { error: x || y ? 0 : 6, guard, lock },
  });
  const original = evidence(0, 0, 0, 1);
  const input = {
    ...defaults,
    variables: [{ ...variable, min: -1 }, defaults.variables[1]],
    constraints: [
      { metric: "guard", max: 0 },
      { metric: "lock", min: 1, max: 1 },
    ],
    trials: [original, original, evidence(1, 0, 1, 1), evidence(0, 1, 0, 0)],
  };
  const step = plan(input);
  assert.deepEqual(step.nextValues, { x: -1, y: 0 });
  assert.equal(step.bestIndex, 1);
  assert.deepEqual(step.assessments[2]!.violatedConstraints, ["guard"]);
  assert.deepEqual(step.assessments[3]!.violatedConstraints, ["lock"]);
  const stop = plan({
    ...input,
    trials: [...input.trials, evidence(-1, 0, null, 1)],
  });
  assert.equal(stop.stopReason, "noSupportedTrials");
  assert.deepEqual(stop.assessments[4]!.unsupportedMetrics, ["guard"]);
  assert.equal(stop.nextValues, null);
  const unsafe = plan({ ...input, trials: [evidence(0, 0, 0, 2)] });
  assert.equal(unsafe.stopReason, "constraintViolation");
  assert.equal(unsafe.bestIndex, null);
});

test("unsupported baselines fail closed and rejected candidates still consume budget", () => {
  for (const trials of [
    [trial(0, 0, null)],
    [base, trial(0, 0, null), trial(1, 0, 0)],
  ]) {
    const result = plan({ ...defaults, trials });
    assert.equal(result.stopReason, "invalidGoal");
    assert.equal(result.nextValues, null);
    assert.equal(result.bestIndex, null);
    assert.equal(result.converged, false);
  }
  const stop = plan({
    ...defaults,
    trialBudget: 3,
    trials: [base, base, trial(1, 0, null)],
  });
  assert.equal(stop.assessments[2]!.score, null);
  assert.equal(stop.stopReason, "trialBudget");
  assert.equal(stop.remainingTrials, 0);
  assert.equal(stop.nextValues, null);
  assert.equal(stop.bestIndex, 1);
  assert.equal(
    plan({ ...defaults, trialBudget: 1, trials: [base] }).noiseFloor,
    null,
  );
});

test("holdouts cannot influence the search, ranking or training convergence", () => {
  const holdoutRanges = [
    { startSeconds: 4, endSeconds: 5 },
    { startSeconds: 1, endSeconds: 2 },
    { startSeconds: 2, endSeconds: 3 },
  ];
  const input = {
    ...defaults,
    trainingRange: { startSeconds: 0, endSeconds: 1 },
    holdoutRanges,
    trials: [base, base, trial(1, 0, 2)],
  };
  const holdoutMetrics = [{ error: 100 }, { error: 0 }, null];
  const measured = { ...trial(1, 0, 2), holdoutMetrics };
  const observed = { ...input, trials: [base, base, measured] };
  assert.deepEqual(plan(observed), plan(input));
  const stop = plan({ ...observed, trialBudget: 3 });
  assert.equal(stop.bestIndex, 3);
  assert.deepEqual(
    stop.holdoutRanges.map((r) => r.status),
    ["failed", "passed", "pending"],
  );
  assert.equal(stop.requiresReview, true);
  invalid({ ...input, trainingRange: { startSeconds: 0, endSeconds: 1.1 } });
  invalid({ ...input, holdoutRanges: [holdoutRanges[0], holdoutRanges[0]] });
  invalid({ ...input, holdoutRanges: [{ startSeconds: 2, endSeconds: 2 }] });
  invalid({ ...input, trials: [{ ...base, holdoutMetrics: [] }] });
  invalid({
    ...input,
    trials: [{ ...base, holdoutMetrics: [null, null, { other: 0 }] }],
  });
});

test("history and keyed evidence must be unambiguous and within budget", () => {
  const candidate = trial(1, 0, 1);
  for (const trials of [
    [candidate],
    [base, candidate],
    [base, base, candidate, base],
    [base, base, candidate, candidate],
    [base, base, trial(1.5, 0, 0)],
    [base, base, trial(3, 0, 0)],
    [{ ...base, values: { x: 0 } }],
    [{ ...base, values: { x: 0, y: 0, z: 0 } }],
    [{ ...base, metrics: {} }],
    [{ ...base, metrics: { error: 2, extra: 1 } }],
    [{ ...base, metrics: Object.create({ error: 1 }) }],
    [trial(0, 0, NaN)],
    [trial(0, 0, Infinity)],
  ])
    invalid({ ...defaults, trials });
  invalid({ ...defaults, trials: [base, base], trialBudget: 1 });
  invalid({ ...defaults, variables: [variable, variable] });
  invalid({ ...defaults, goals: [goal, goal] });
  invalid({ ...defaults, constraints: [{ metric: "a" }] });
  invalid({ ...defaults, constraints: [{ metric: "a", min: 2, max: 1 }] });
  invalid({
    ...defaults,
    constraints: [
      { metric: "a", min: 1 },
      { metric: "a", max: 2 },
    ],
  });
  invalid({ ...defaults, constraints: [{ metric: "error", min: 1 }] });
  for (const name of [
    "__proto__",
    "constructor",
    " ",
    " x",
    "x ",
    "x".repeat(65),
  ]) {
    invalid({ ...defaults, variables: [{ ...variable, name }] });
    invalid({ ...defaults, goals: [{ ...goal, metric: name }] });
  }
});

test("decimal endpoints, small steps and extreme finite input stay safe", () => {
  const input = {
    ...defaults,
    variables: [{ ...variable, min: 0.1, max: 0.3, initial: 0.3, step: 0.1 }],
  };
  const point = (x: number, error: number) => ({
    values: { x },
    metrics: { error },
  });
  const first = point(0.3, 6);
  const trials = [first, first, point(0.2, 3)];
  assert.deepEqual(plan({ ...input, trials }).nextValues, { x: 0.1 });
  invalid({ ...input, trials: [...trials, point(0.3 - 0.1, 0)] });
  for (const change of [
    { step: 0 },
    { step: -1 },
    { step: 3 },
    { initial: 3 },
    { min: 2 },
    { min: -Infinity },
    { step: Number.MIN_VALUE, initial: 1 },
  ])
    invalid({ ...defaults, variables: [{ ...variable, ...change }] });
  const huge = trial(0, 0, Number.MAX_VALUE);
  const overflow = plan({ ...defaults, trials: [huge, huge] });
  assert.equal(overflow.stopReason, "invalidGoal");
  assert.equal(overflow.assessments[0]!.score, null);
  const spread = plan({
    ...defaults,
    goals: [{ ...goal, tolerance: 1, weight: Number.MAX_VALUE }],
    trials: [huge, trial(0, 0, -Number.MAX_VALUE)],
  });
  assert.equal(spread.stopReason, "invalidGoal");
  assert.equal(spread.noiseFloor, null);
});

test("wide grids cost only a bounded number of local probes", () => {
  const variables = Array.from({ length: 16 }, (_, i) => ({
    name: `v${i}`,
    initial: 0,
    step: 1e-12,
    min: -1e12,
    max: 1e12,
  }));
  const trials: {
    values: Record<string, number>;
    metrics: { error: number };
  }[] = [];
  const seen = new Set<string>();
  const input = { ...defaults, variables, trialBudget: 32, trials };
  for (let i = 0; i < input.trialBudget; i++) {
    const result = plan(input);
    const values = result.nextValues;
    assert.ok(values);
    const coords = variables.map(({ name }) => values[name]!);
    const id = coords.join(",");
    if (i !== 1) assert.equal(seen.has(id), false);
    seen.add(id);
    assert.ok(coords.every((v) => Math.abs(v) <= 1e-12));
    assert.equal(coords.filter(Boolean).length, i < 2 ? 0 : 1);
    trials.push({ values, metrics: { error: 1 } });
  }
  const stop = plan(input);
  assert.equal(stop.stopReason, "trialBudget");
  assert.equal(stop.nextValues, null);
  assert.equal(stop.bestIndex, 1);
});
