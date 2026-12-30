import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";

import { ActionRegistry } from "../src/action-registry.js";
import { registerVocalAnalysis } from "../src/actions/vocal-analysis.js";
import {
  linearGrid,
  type ResponseBackend,
} from "../src/audio/response-model-grid.js";
import { addNestedContexts } from "../src/context-capture.js";
import { GuardTokenStore } from "../src/guard-token-store.js";
import { validateActionInput } from "../src/v3-input.js";

const action = "analyze_parameter_sensitivity";
const scope = {
  projectId: "p1",
  singerId: "A",
  evidenceId: "bank-A-r2",
  singerIdentity: "userConfirmed",
  language: "en",
  register: "mid",
  phoneme: "a",
  intensity: "soft",
};

function isolatedAction(backend?: ResponseBackend) {
  const actions = new ActionRegistry();
  registerVocalAnalysis({ actions }, backend);
  return actions.definitions.get(action)!;
}

async function run(
  experiment: object,
  parameter = "x",
  backend?: ResponseBackend,
) {
  const definition = isolatedAction(backend);
  const args = { parameter, experiment };
  validateActionInput(definition, action, args);
  const result = (await definition.invoke(args)) as Record<string, unknown>;
  addNestedContexts(
    action,
    result,
    {
      issue: () => assert.fail("Analysis must never create a write capability"),
    },
    new GuardTokenStore(),
  );
  // Simulate the caller storing and reloading only JSON, across registries.
  return JSON.parse(JSON.stringify(result));
}

const invalid = { code: "INVALID_ARGUMENT" };
function sample(value: number, measured: number) {
  return { value, measured, quality: "yes" };
}

const fit = {
  kind: "fitResponse",
  metric: "level",
  scope,
  tolerance: 0.01,
  samples: [sample(0, 1), sample(2, 5)],
  holdout: [sample(1, 3)],
};

function predict(model: unknown, overrides: object = {}) {
  return {
    kind: "predictResponse",
    scope,
    model,
    value: 0.5,
    quality: "yes",
    ...overrides,
  };
}

test("existing sensitivity and discoverable model variants share the strict local action", async () => {
  const json = JSON.stringify(
    z.toJSONSchema(isolatedAction().inputSchema, { io: "input" }),
  );
  for (const kind of [
    "measurements",
    "renders",
    "fitResponse",
    "predictResponse",
  ])
    assert.ok(json.includes(kind));
  const result = await run({
    kind: "measurements",
    baseline: { value: 0, metrics: { level: 1 } },
    variants: [{ value: 1, metrics: { level: 4 } }],
  });
  assert.equal(result.metrics[0].localSlope, 3);
  assert.equal(result.model, undefined);
});

test("two-dimensional response recovers mixed partials from synthetic signal levels", async () => {
  function signal(x: number, y: number) {
    const amplitude = 0.125 + x / 16 + y / 32 + (x * y) / 64;
    const pcm = Float64Array.from({ length: 64 }, (_, i) =>
      i % 2 ? amplitude : -amplitude,
    );
    const rms = Math.sqrt(pcm.reduce((s, v) => s + v * v, 0) / pcm.length);
    return { ...sample(x, rms), interactionValue: y };
  }
  const result = await run({
    ...fit,
    metric: "rms",
    interactionParameter: "y",
    samples: [3, 0, 1].flatMap((x) => [4, 0].map((y) => signal(x, y))),
    holdout: [signal(2, 2), signal(0.5, 3)],
  });
  assert.equal(result.reusable, true);
  assert.equal(result.crossProjectAllowed, true);
  assert.deepEqual(result.localRange, {
    value: [0, 3],
    interactionValue: [0, 4],
  });
  assert.deepEqual(result.interactions.coefficients, [[1 / 64, 1 / 64]]);
  assert.equal(result.model.validation.rmse, 0);
  assert.equal(result.model.training.n, 6);
  assert.ok(result.elapsedMs >= 0);
  const next = await run(
    predict(result.model, {
      scope: { ...scope, projectId: "p2" },
      value: 2.25,
      interactionValue: 1,
    }),
  );
  assert.equal(next.predicted, signal(2.25, 1).measured);
  assert.equal(next.modelFingerprint, result.model.modelFingerprint);
  assert.match(next.modelFingerprint, /^[a-f0-9]{64}$/u);
  assert.equal(next.descriptiveOnly, true);
  assert.equal(next.crossProject, true);
  assert.equal(next.identitySource, "caller");
  await assert.rejects(run(predict(result.model)), invalid);
  await assert.rejects(
    run(predict(result.model, { interactionValue: -1 })),
    invalid,
  );
});

test("backend selection is local, version-bound and fails closed on degraded output", async () => {
  const backend: ResponseBackend = {
    ...linearGrid,
    version: "testGrid@2",
    predict(grid, point) {
      assert.deepEqual(Object.keys(point).sort(), [
        "interactionValue",
        "value",
      ]);
      return linearGrid.predict(grid, point);
    },
  };
  const { model } = await run(fit, "x", backend);
  assert.equal(model.backend, backend.version);
  await assert.rejects(run(predict(model)), invalid);
  assert.equal((await run(predict(model), "x", backend)).predicted, 2);
  const degraded = await run(predict(model), "x", {
    ...backend,
    predict: () => NaN,
  });
  assert.equal(degraded.reason, "nonFinitePrediction");
  assert.equal(degraded.predicted, undefined);
  const invalidGrid = await run(fit, "x", {
    ...backend,
    fit: () => ({
      values: [1, 2],
      interactionValues: [],
      means: [1, Infinity],
    }),
  });
  assert.equal(invalidGrid.reason, "invalidBackendGrid");
  assert.equal(invalidGrid.model, undefined);
  const expanded = await run(fit, "x", {
    ...backend,
    fit: () => ({
      values: [-1, 3],
      interactionValues: [],
      means: [-1, 7],
    }),
  });
  assert.equal(expanded.reason, "unsupportedBackendLevels");
  assert.equal(expanded.model, undefined);
  await assert.rejects(
    run(predict(model, { value: 3 }), "x", { ...backend, predict: () => 5 }),
    invalid,
  );
});

test("validation uses unseen settings, separates repeat error and blocks poor models", async () => {
  const repeated = await run({
    ...fit,
    samples: [sample(0, 0), sample(0, 2), sample(2, 5)],
  });
  assert.deepEqual(repeated.model.grid.means, [1, 5]);
  assert.equal(repeated.model.training.maxAbsoluteError, 1);
  assert.equal(repeated.model.validation.mae, 0);
  assert.equal(repeated.reason, "trainingError");
  for (const [holdout, reason] of [
    [[], "missingHoldout"],
    [[sample(1, 6)], "validationError"],
  ] as const) {
    const result = await run({ ...fit, holdout });
    assert.equal(result.reason, reason);
    assert.equal(result.reusable, false);
    assert.equal(result.crossProjectAllowed, false);
    const next = await run(predict(result.model));
    assert.equal(next.quality, "review");
    assert.equal(next.predicted, undefined);
  }
  await assert.rejects(run({ ...fit, holdout: [sample(0, 1)] }), invalid);
  await assert.rejects(run({ ...fit, holdout: [sample(3, 7)] }), invalid);
});

test("singer evidence, stratum and project are explicit, exact reuse boundaries", async () => {
  const local = { ...scope, singerIdentity: "unverified" };
  const result = await run({ ...fit, scope: local });
  assert.equal(result.crossProjectAllowed, false);
  assert.equal(
    (await run(predict(result.model, { scope: local }))).predicted,
    2,
  );
  await assert.rejects(
    run(predict(result.model, { scope: { ...local, projectId: "p2" } })),
    invalid,
  );
  await assert.rejects(run(predict(result.model)), invalid);
  const { model } = await run(fit);
  for (const key of [
    "singerId",
    "evidenceId",
    "register",
    "language",
    "phoneme",
    "intensity",
  ]) {
    await assert.rejects(
      run(predict(model, { scope: { ...scope, [key]: "different" } })),
      invalid,
    );
  }
  await assert.rejects(
    run(predict(model, { scope: { ...local, projectId: "p2" } })),
    invalid,
  );
});

test("quality flags suppress fitting and prediction even with favourable residuals", async () => {
  const { model } = await run(fit);
  for (const flag of [
    { quality: "review" },
    { quality: "no" },
    { stereoPitchConflict: true },
  ]) {
    const rejected = await run({
      ...fit,
      holdout: [{ ...sample(1, 3), ...flag }],
    });
    assert.equal(rejected.quality, "review");
    assert.equal(rejected.model, undefined);
    assert.equal((await run(predict(model, flag))).predicted, undefined);
  }
});

test("malformed, changed and incompatible models and unsupported settings fail closed", async () => {
  const { model } = await run(fit);
  const reordered = Object.fromEntries(Object.entries(model).reverse());
  assert.equal((await run(predict(reordered))).predicted, 2);
  for (const changes of [
    { version: 2 },
    { backend: "other" },
    { scope: { ...scope, projectId: "p7" } },
    { grid: { ...model.grid, means: [1, 9] } },
    { tolerance: 10 },
    { unexpected: true },
  ])
    await assert.rejects(run(predict({ ...model, ...changes })), invalid);
  await assert.rejects(run(predict(model), "y"), invalid);
  for (const changes of [{ value: 3 }, { interactionValue: 0 }, { value: NaN }])
    await assert.rejects(run(predict(model, changes)), invalid);
  for (const value of [0, 2])
    assert.equal(
      (await run(predict(model, { value }))).predicted,
      2 * value + 1,
    );
});

test("incomplete grids, numeric overflow, unsupported sizes and missing evidence are rejected", async () => {
  const max = Number.MAX_VALUE;
  for (const changes of [
    { samples: [sample(0, 0), sample(0, 1)] },
    { samples: [sample(-max, 0), sample(max, 2)] },
    { samples: [sample(0, max), sample(0, -max), sample(1, 2)] },
    { samples: Array.from({ length: 129 }, (_, i) => sample(i, i)) },
    { interactionParameter: "x" },
    { interactionParameter: "y" },
    { scope: { ...scope, evidenceId: " " } },
    {
      interactionParameter: "y",
      samples: [
        [0, 0],
        [1, 1],
        [1, 0],
      ].map(([x, y]) => ({
        ...sample(x!, 1),
        interactionValue: y,
      })),
    },
  ])
    await assert.rejects(run({ ...fit, ...changes }), invalid);
});
