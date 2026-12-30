import assert from "node:assert/strict";
import test from "node:test";
import {
  jointIterationSchema,
  planJointIteration,
  type JointIterationInput,
} from "../src/actions/joint-iteration.js";

type Trial = JointIterationInput["trials"][number];
const plan = (input: unknown) =>
  planJointIteration(jointIterationSchema.parse(input));
const axis = { name: "x", min: -12, max: 12, step: 1, initial: 0 };
const config = {
  strategy: "response",
  variables: [axis, { ...axis, name: "y" }],
  goals: [
    { metric: "difference", tolerance: 0.1 },
    { metric: "sum", tolerance: 0.1 },
  ],
  trialBudget: 5,
};
const trial = (x: number, y: number): Trial => ({
  values: { x, y },
  metrics: { difference: 10 * (x - y), sum: x + y - 16 },
});
const base = trial(0, 0);
const probes = [base, base, trial(1, 0), trial(0, 1)];

test("opt-in response solves a coupled target even when both isolated scores worsen", () => {
  const input = { ...config, trials: probes };
  const legacy = {
    variables: config.variables,
    goals: config.goals,
    trialBudget: 5,
    trials: probes,
  };
  assert.equal("strategy" in jointIterationSchema.parse(legacy), false);
  assert.equal(
    jointIterationSchema.safeParse({ ...input, strategy: "grid" }).success,
    false,
  );
  const old = plan(legacy);
  assert.deepEqual(old.nextValues, { x: -1, y: 0 });
  const step = plan(input);
  assert.deepEqual(Object.keys(step), Object.keys(old));
  assert.equal(step.bestIndex, 1);
  assert.equal(step.reason, "joint");
  assert.deepEqual(step.nextValues, { x: 8, y: 8 });
  assert.deepEqual(step, plan(input));
  const result = plan({ ...input, trials: [...probes, trial(8, 8)] });
  assert.equal(result.bestIndex, 5);
  assert.equal(result.stopReason, "converged");
  assert.equal(result.remainingTrials, 0);
  assert.equal(result.nextValues, null);
});

test("mixed grids and signed steps reach a decimal endpoint in one joint move", () => {
  const trials: Trial[] = [];
  const input = {
    ...config,
    variables: [
      { ...axis, min: 0.1, initial: 0.3, max: 0.3, step: 0.01 },
      { ...axis, name: "y", min: 0, max: 1e12, step: 1000 },
    ],
    trials,
  };
  const sequence = ["baseline", "repeatBaseline", "probe", "probe", "joint"];
  for (const expected of sequence) {
    const { reason, nextValues } = plan(input);
    assert.equal(reason, expected);
    assert.ok(nextValues);
    const x = nextValues.x! - 0.1;
    const y = nextValues.y! - 87000;
    trials.push({ values: nextValues, metrics: { difference: x - y, sum: x + y } });
  }
  const result = plan(input);
  assert.equal(result.stopReason, "converged");
  assert.deepEqual(result.bestValues, { x: 0.1, y: 87000 });
});

test("saturated controls leave the residual for free controls, including redundant columns", () => {
  const trials = probes.map(({ values }) => ({
    values,
    metrics: { sum: values.x! + values.y! - 10 },
  }));
  const input = {
    ...config,
    variables: [{ ...axis, max: 2 }, config.variables[1]],
    goals: [config.goals[1]],
    trials,
  };
  assert.deepEqual(plan(input).nextValues, { x: 2, y: 8 });
});

test("rounding redundant controls preserves a gain smaller than one tick per column", () => {
  const variables = ["x", "y", "z", "w"].map((name) => ({ ...axis, name }));
  const trials: Trial[] = [];
  const input = {
    ...config,
    variables,
    trials,
    goals: [config.goals[1]],
    trialBudget: 7,
  };
  for (let i = 0; i < input.trialBudget; i++) {
    const values = plan(input).nextValues;
    assert.ok(values);
    const sum = Object.values(values).reduce((a, b) => a + b, -2);
    trials.push({ values, metrics: { sum } });
  }
  assert.equal(plan(input).stopReason, "converged");
});

test("new joint evidence shifts the next solve without altering the measurement history", () => {
  const shifted = { ...trial(8, 8), metrics: { difference: 0, sum: -4 } };
  const input = jointIterationSchema.parse({
    ...config,
    trialBudget: 6,
    trials: [...probes, shifted],
  });
  const before = structuredClone(input);
  const step = planJointIteration(input);
  assert.deepEqual(input, before);
  assert.equal(step.bestIndex, 5);
  assert.deepEqual(step.nextValues, { x: 10, y: 10 });
});

test("predict hard limits, back off rejected measurements and never select unsupported evidence", () => {
  const guarded = (t: Trial, guard: number | null): Trial => ({
    ...t, metrics: { ...t.metrics, guard },
  });
  const trials = probes.map((t) => guarded(t, t.values.x! + t.values.y!));
  const input = {
    ...config,
    trials,
    trialBudget: 9,
    constraints: [{ metric: "guard", max: 10 }],
  };
  assert.deepEqual(plan(input).nextValues, { x: 5, y: 5 });
  trials.push(guarded(trial(5, 5), 11));
  const retry = plan(input);
  assert.equal(retry.bestIndex, 1);
  assert.deepEqual(retry.assessments[4]!.violatedConstraints, ["guard"]);
  assert.ok(retry.nextValues);
  assert.ok(retry.nextValues.x! < 5 && retry.nextValues.y! < 5);
  trials.push(guarded(trial(retry.nextValues.x!, retry.nextValues.y!), null));
  const next = plan(input);
  assert.equal(next.bestIndex, 1);
  assert.notDeepEqual(next.nextValues, retry.nextValues);
  assert.deepEqual(next.assessments[5]!.unsupportedMetrics, ["guard"]);
  assert.equal(
    plan({ ...input, trials: [guarded(base, 11)] }).stopReason,
    "constraintViolation",
  );
  const rejected = [trials[0], trials[1], guarded(trial(1, 0), null), trials[3]];
  assert.deepEqual(plan({ ...input, trials: rejected }).nextValues, {
    x: -1,
    y: 0,
  });
});

test("repeat noise suppresses extrapolation and holdouts only review the frozen winner", () => {
  const noisy = plan({
    ...config,
    variables: config.variables.map((v) => ({ ...v, min: 0 })),
    goals: [config.goals[1]],
    trials: probes.map(({ values }, i) => ({
      values,
      metrics: { sum: [8, 6, 7, 8][i] },
    })),
  });
  assert.equal(noisy.stopReason, "withinNoise");
  assert.equal(noisy.bestIndex, 1);
  assert.equal(noisy.noiseFloor, 20);
  const input = {
    ...config,
    trainingRange: { startSeconds: 0, endSeconds: 1 },
    holdoutRanges: [{ startSeconds: 1, endSeconds: 2 }],
  };
  const trials = probes.map((t) => ({ ...t, holdoutMetrics: [trial(8, 8).metrics] }));
  assert.deepEqual(plan({ ...input, trials }), plan({ ...input, trials: probes }));
  trials.push({ ...trial(8, 8), holdoutMetrics: [base.metrics] });
  const result = plan({ ...input, trials });
  assert.equal(result.bestIndex, 5);
  assert.equal(result.converged, true);
  assert.equal(result.holdoutRanges[0]!.status, "failed");
});

test("16 huge grids, mixed sensitivities and a finite budget need only one probe per axis", () => {
  const variables = Array.from({ length: 16 }, (_, i) => ({
    ...axis,
    name: "v" + i,
    step: 1e-12,
    min: -1e12,
    max: 1e12,
  }));
  const goals = variables.map(({ name }, i) => ({
    metric: name,
    tolerance: 1e-6,
    weight: i % 2 ? 1e30 : 1,
  }));
  const trials: Trial[] = [];
  const seen = new Set<string>();
  const input = { ...config, variables, goals, trials, trialBudget: 19 };
  for (let k = 0; k < input.trialBudget; k++) {
    const { nextValues } = plan(input);
    assert.ok(nextValues);
    const id = JSON.stringify(nextValues);
    if (k !== 1) assert.ok(!seen.has(id));
    seen.add(id);
    const metrics = Object.fromEntries(
      variables.map(({ name, step }, i) => [
        name,
        nextValues[name]! / step - (i % 2 ? -10000 : 1234),
      ]),
    );
    trials.push({ values: nextValues, metrics });
  }
  assert.equal(plan(input).stopReason, "converged");
});

test("overflow in finite probe differences safely falls back without emitting non-finite values", () => {
  const point = (x: number, sum: number) => ({ values: { x }, metrics: { sum } });
  const first = point(0, Number.MAX_VALUE);
  const result = plan({
    ...config,
    variables: [axis],
    goals: [{ metric: "sum", tolerance: 1 }],
    trials: [first, first, point(1, -Number.MAX_VALUE)],
  });
  assert.deepEqual(result.nextValues, { x: -1 });
  JSON.stringify(result, (_, value) => {
    if (typeof value === "number") assert.ok(Number.isFinite(value));
    return value;
  });
});

const positive = { ...axis, min: 0, max: 20 };

test("predicted limits also block joint and refinement fallbacks", () => {
  const input = {
    strategy: "response",
    variables: [positive, { ...positive, name: "y" }],
    goals: [{ metric: "a", tolerance: 1 }],
    constraints: [{ metric: "g", max: 1 }],
    trialBudget: 10,
    trials: probes.map(({ values }, i) => ({
      values,
      metrics: i < 2 ? { a: -10, g: 0 } : { a: -9, g: 1 },
    })),
  };
  const result = plan(input);
  assert.equal(result.nextValues, null);
  assert.equal(result.stopReason, "exhausted");
  assert.equal(result.bestIndex, 3);
  assert.deepEqual(plan({ ...input, strategy: undefined }).nextValues, { x: 1, y: 1 });

  // Even when the goal changes only within noise, the guard is informative.
  input.trials[1]!.metrics.a = -9;
  assert.equal(plan(input).nextValues, null);
});

test("filter unsafe reverse probes and keep searching for a safe direction", () => {
  const result = plan({
    strategy: "response",
    variables: config.variables,
    goals: [{ metric: "a", tolerance: 1 }],
    constraints: [{ metric: "g", min: 0 }],
    trialBudget: 10,
    trials: probes.map(({ values }) => ({
      values,
      metrics: { a: -10, g: values.x },
    })),
  });
  assert.deepEqual(result.nextValues, { x: 0, y: -1 });
});

test("equal-weight residual movement at the repeat noise floor cannot drive a jump", () => {
  const point = (x: number, a: number) => ({ values: { x }, metrics: { a, b: 0 } });
  const input = {
    strategy: "response",
    variables: [positive],
    goals: [{ metric: "a", tolerance: 1 }, { metric: "b", tolerance: 1 }],
    trialBudget: 10,
    trials: [point(0, 8), point(0, 7), point(1, 7)],
  };
  const result = plan(input);
  assert.equal(result.nextValues, null);
  assert.equal(result.stopReason, "withinNoise");
  assert.equal(result.bestIndex, 1);
  input.trials[2] = point(1, 6);
  assert.deepEqual(plan(input).nextValues, { x: 4 });
});
