import assert from "node:assert/strict";
import test from "node:test";

import { planIteration } from "../src/audio/iteration.js";

const controls = {
  min: -6,
  max: 6,
  resolution: 0.01,
  maxStep: 4,
  probeStep: 1,
};
const defaults = {
  controls,
  goals: [{ metric: "a", tolerance: 0.05, weight: 1 }],
  maxTrials: 12,
};
const trial = (value: number, a: number | null, b: number | null = null) => ({
  value,
  metrics: { a, b },
});
const goals = [
  { metric: "a", tolerance: 2, weight: 3 },
  { metric: "b", tolerance: 0.5, weight: 1 },
];

test("convergence beats a lower weighted RMS, even on the last trial", () => {
  assert.deepEqual(
    planIteration({
      ...defaults,
      maxTrials: 4,
      goals,
      trials: [
        trial(0, 4, -2),
        trial(1, 0, 0.75),
        trial(2, 2, -0.5),
        trial(3, -2, 0.5),
      ],
    }),
    {
      scores: [Math.sqrt(7), 0.75, 1, 1],
      bestIndex: 3,
      bestValue: 2,
      converged: true,
      reason: "converged",
      nextValue: null,
    },
  );
});

test("each trial must supply fresh, finite observations for every goal", () => {
  const trials = [
    trial(0, null, 0),
    trial(1, NaN, 0),
    trial(2, 0, Infinity),
    { value: 3, metrics: { a: 0 } },
    { value: 4, metrics: Object.create({ b: 0 }, { a: { value: 0 } }) },
  ];
  assert.deepEqual(planIteration({ ...defaults, goals, trials }), {
    bestIndex: 1,
    bestValue: 0,
    scores: [null, null, null, null, null],
    nextValue: null,
    reason: "noSupportedData",
    converged: false,
  });
  const result = planIteration({
    ...defaults,
    goals,
    trials: [trial(-1, 4, 0), ...trials],
  });
  assert.equal(result.bestIndex, 1);
  assert.equal(result.nextValue, -2);
  assert.equal(result.converged, false);
});

test("a worse initial probe gives a signed secant in the opposite direction", () => {
  const input = { ...defaults, controls: { ...controls, probeStep: -1 } };
  const trials = [trial(0, -5)];
  assert.equal(planIteration({ ...input, trials }).nextValue, -1);
  trials.push(trial(-1, -7));
  const next = planIteration({ ...input, trials });
  assert.equal(next.bestIndex, 1);
  assert.equal(next.nextValue, 2.5);
  assert.equal(next.reason, "secant");
});

test("fit normalized signed errors jointly, respecting weights and tolerance overlap", () => {
  // The normalized errors are x-2 and 6-x. Their weighted minimum is at 3.
  const result = planIteration({
    ...defaults,
    goals,
    trials: [trial(0, -4, 3), trial(1, -2, 2.5)],
  });
  assert.equal(result.nextValue, 3);
  // With x-2 and 3.8-x, the RMS minimum misses goal b. Both pass at 2.8.
  const feasible = planIteration({
    ...defaults,
    goals,
    trials: [trial(0, -4, 1.9), trial(1, -2, 1.4)],
  });
  assert.ok(Math.abs(feasible.nextValue! - 2.8) < 1e-12);
});

test("round into a feasible interval when the nearest tick would miss it", () => {
  const result = planIteration({
    ...defaults,
    controls: { ...controls, resolution: 0.1 },
    goals,
    trials: [trial(0, -4, 1.905), trial(1, -2, 1.405)],
  });
  // The fit predicts both goals within tolerance from 2.81 through 3.
  assert.ok(Math.abs(result.nextValue! - 2.9) < 1e-12);
});

test("proposals stay on the baseline grid and step from the current best", () => {
  const input = {
    ...defaults,
    controls: {
      ...controls,
      resolution: 0.25,
      maxStep: 0.6,
      probeStep: 8,
      max: 1.2,
    },
  };
  const trials = [trial(0.125, 10)];
  assert.equal(planIteration({ ...input, trials }).nextValue, 0.625);
  trials.push(trial(0.625, 9));
  assert.equal(planIteration({ ...input, trials }).nextValue, 1.125);
  assert.equal(
    planIteration({ ...input, trials: [trial(1.125, 10)] }).nextValue,
    0.625,
  );
});

test("decimal endpoints remain reachable and previously tried positions stay excluded", () => {
  const input = {
    ...defaults,
    controls: { ...controls, min: 0.1, max: 0.3, resolution: 0.1 },
  };
  const trials = [trial(0.1, 1)];
  assert.equal(planIteration({ ...input, trials }).nextValue, 0.3);
  trials.push(trial(0.3, 1));
  assert.equal(planIteration({ ...input, trials }).nextValue, 0.2);
  trials.push(trial(0.2, null));
  assert.equal(planIteration({ ...input, trials }).reason, "exhausted");
});

test("nonlinear feedback converges without repeated guesses", () => {
  const trials = [trial(0, -6)];
  for (let i = 0; i < defaults.maxTrials; i++) {
    const result = planIteration({ ...defaults, trials });
    const x = result.nextValue;
    if (x === null) {
      assert.equal(result.converged, true);
      assert.ok(
        Math.abs(Math.exp(result.bestValue) - 7) <=
          defaults.goals[0]!.tolerance,
      );
      return;
    }
    assert.ok(Math.abs(x - result.bestValue) <= controls.maxStep);
    assert.ok(!trials.some(({ value }) => value === x));
    trials.push(trial(x, Math.exp(x) - 7));
  }
  assert.fail("no stopping decision");
});

test("a flat response probes both directions, shrinks, then stops at budget on a fine grid", () => {
  const input = {
    ...defaults,
    controls: { ...controls, resolution: 1e-12 },
    trials: [trial(0, 1)],
  };
  for (let i = 1; i < input.maxTrials; i++) {
    const first = planIteration(input);
    assert.deepEqual(planIteration(input), first);
    const x = first.nextValue;
    assert.notEqual(x, null);
    assert.ok(!input.trials.some(({ value }) => value === x));
    if (i === 1) assert.equal(x, 1);
    if (i === 2) assert.equal(x, -1);
    if (i === 3) assert.equal(Math.abs(x!), 0.5);
    input.trials.push(trial(x!, 1));
  }
  const stop = planIteration(input);
  assert.equal(stop.reason, "maxTrials");
  assert.equal(stop.nextValue, null);
  assert.equal(stop.bestIndex, 1);
});

test("exhaustion includes narrow windows and gaps outside the nearest trials", () => {
  const input = {
    ...defaults,
    controls: { ...controls, resolution: 1, probeStep: 0.01 },
    trials: [trial(0, 1)],
  };
  assert.equal(
    planIteration({ ...input, controls: { ...input.controls, maxStep: 0.99 } })
      .reason,
    "exhausted",
  );
  for (let i = 0; i < 8; i++) {
    const next = planIteration(input).nextValue;
    assert.ok(next !== null && Math.abs(next) <= 4 && Number.isInteger(next));
    assert.ok(!input.trials.some(({ value }) => value === next));
    input.trials.push(trial(next, 1));
  }
  const stop = planIteration(input);
  assert.equal(stop.reason, "exhausted");
  assert.equal(stop.nextValue, null);
});
