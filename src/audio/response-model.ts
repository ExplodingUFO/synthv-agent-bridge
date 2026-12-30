import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { z } from "zod";

import { BridgeError } from "../errors.js";
import {
  linearGrid,
  type Coordinate,
  type Grid,
  type Observation,
  type ResponseBackend,
} from "./response-model-grid.js";

const name = z.string().trim().min(1).max(64);
const evidence = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^\s/\\]+$/u);
const scope = z
  .strictObject({
    projectId: evidence.describe(
      "Caller-supplied stable project ID, never a file path.",
    ),
    singerId: evidence.describe(
      "Caller label. The host cannot identify a Vocal.",
    ),
    evidenceId: evidence.describe(
      "Stable singer and voicebank revision evidence ID.",
    ),
    singerIdentity: z.enum(["unverified", "userConfirmed"]),
    language: name,
    register: name,
    phoneme: name,
    intensity: name,
  })
  .describe("One exact stratum per model. Keep all other settings fixed.");
const coordinate = {
  value: z.number(),
  interactionValue: z.number().optional(),
};
const quality = {
  quality: z
    .enum(["yes", "review", "no"])
    .describe("Reliability for this metric."),
  stereoPitchConflict: z.boolean().optional(),
};
const observation = z.strictObject({
  ...coordinate,
  ...quality,
  measured: z.number(),
});
const errorStats = z.strictObject({
  n: z.int().positive().max(128),
  mae: z.number().nonnegative(),
  rmse: z.number().nonnegative(),
  maxAbsoluteError: z.number().nonnegative(),
});
const gridSchema = z.strictObject({
  values: z.array(z.number()).min(2).max(128),
  interactionValues: z.array(z.number()).max(64),
  means: z
    .array(z.number())
    .min(2)
    .max(128)
    .describe("Row-major grid, primary parameter varies fastest."),
});
const payload = z.strictObject({
  version: z.literal(1),
  backend: name.describe(
    "Exact installed backend and version, e.g. linearGrid@1.",
  ),
  scope,
  parameter: name,
  interactionParameter: name.optional(),
  metric: name,
  grid: gridSchema,
  tolerance: z.number().nonnegative(),
  training: errorStats,
  validation: errorStats.extend({ n: z.int().positive().max(32) }).nullable(),
});

export const fitResponse = z.strictObject({
  kind: z.literal("fitResponse"),
  scope,
  metric: name,
  interactionParameter: name
    .optional()
    .describe("Supply a complete two-parameter grid."),
  samples: z.array(observation).min(2).max(128),
  holdout: z
    .array(observation)
    .max(32)
    .optional()
    .describe("Unseen in-range settings. Required for reuse."),
  tolerance: z
    .number()
    .nonnegative()
    .describe("Maximum absolute error allowed in metric units."),
});
export const predictResponse = z.strictObject({
  kind: z.literal("predictResponse"),
  scope,
  model: payload
    .extend({ modelFingerprint: z.string().regex(/^[a-f0-9]{64}$/u) })
    .describe(
      "Unmodified model from fitResponse. Only use trusted local records.",
    ),
  ...coordinate,
  ...quality,
});

type Model = z.output<typeof payload>;
type Experiment =
  | z.output<typeof fitResponse>
  | z.output<typeof predictResponse>;

function invalid(message: string): never {
  throw new BridgeError(message, "INVALID_ARGUMENT");
}

// Zod supplies canonical field order after a JSON round trip. This checksum
// detects accidental edits, not malicious replacement or singer identity.
function fingerprint(model: Model) {
  return createHash("sha256").update(JSON.stringify(model)).digest("hex");
}

// Keep validation labels, scope and any other caller data out of prediction.
// Enforce local support before dispatch, regardless of the backend in use.
function evaluate(backend: ResponseBackend, grid: Grid, point: Coordinate) {
  const { value, interactionValue } = point;
  const { values, interactionValues } = grid;
  const paired = interactionValues.length > 0;
  if (
    paired !== (interactionValue !== undefined) ||
    value < values[0]! ||
    value > values.at(-1)! ||
    (interactionValue !== undefined &&
      (interactionValue < interactionValues[0]! ||
        interactionValue > interactionValues.at(-1)!))
  )
    invalid("Point is outside the fitted parameter support.");
  return backend.predict(grid, { value, interactionValue });
}

function errors(backend: ResponseBackend, grid: Grid, samples: Observation[]) {
  const n = samples.length;
  let mae = 0;
  let norm = 0;
  let maxAbsoluteError = 0;
  for (const sample of samples) {
    const delta = Math.abs(evaluate(backend, grid, sample) - sample.measured);
    mae += delta / n;
    norm = Math.hypot(norm, delta / Math.sqrt(n));
    maxAbsoluteError = Math.max(maxAbsoluteError, delta);
  }
  if (!Number.isFinite(norm) || !Number.isFinite(mae))
    invalid("Measurement residuals exceed numeric limits.");
  return { n, mae, rmse: norm, maxAbsoluteError };
}

function reviewReason(model: Model) {
  if (!model.validation) return "missingHoldout";
  if (model.training.maxAbsoluteError > model.tolerance) return "trainingError";
  if (model.validation.maxAbsoluteError > model.tolerance)
    return "validationError";
  return null;
}

function checkGrid(grid: Grid, paired: boolean, count: number) {
  const { values, interactionValues, means } = grid;
  if (
    (paired ? interactionValues.length < 2 : interactionValues.length !== 0) ||
    values.length * (interactionValues.length || 1) !== means.length ||
    means.length > count
  )
    invalid("Inconsistent response model dimensions.");
  for (const axis of [values, interactionValues]) {
    if (
      axis.length &&
      (!Number.isFinite(axis.at(-1)! - axis[0]!) ||
        axis.some((v, i) => i > 0 && v <= axis[i - 1]!))
    )
      invalid("Grid levels must be strictly increasing with a finite span.");
  }
}

function compatible(source: Model["scope"], target: Model["scope"]) {
  if (
    source.singerId !== target.singerId ||
    source.evidenceId !== target.evidenceId ||
    source.singerIdentity !== target.singerIdentity ||
    source.language !== target.language ||
    source.register !== target.register ||
    source.phoneme !== target.phoneme ||
    source.intensity !== target.intensity
  )
    invalid("Singer evidence or response stratum does not match.");
  if (
    source.projectId !== target.projectId &&
    source.singerIdentity !== "userConfirmed"
  )
    invalid(
      "Cross-project use requires confirmed singer identity on both sides.",
    );
}

export function analyzeResponse(
  parameter: string,
  input: Experiment,
  backend: ResponseBackend = linearGrid,
) {
  const started = performance.now();
  const report = () => ({
    backend: backend.version,
    elapsedMs: performance.now() - started,
    singerIdentity: input.scope.singerIdentity,
    identitySource: "caller",
    descriptiveOnly: true,
  });
  const review = (reason: string) => ({
    ...report(),
    quality: "review",
    reason,
    reusable: false,
    crossProjectAllowed: false,
  });
  const observations =
    input.kind === "fitResponse"
      ? [...input.samples, ...(input.holdout ?? [])]
      : [input];
  if (observations.some((p) => p.stereoPitchConflict))
    return review("stereoPitchConflict");
  if (observations.some((p) => p.quality !== "yes"))
    return review("unreliableMeasurement");

  if (input.kind === "predictResponse") {
    const { modelFingerprint: expected, ...model } = input.model;
    if (
      model.parameter !== parameter ||
      model.interactionParameter === parameter ||
      model.backend !== backend.version ||
      fingerprint(model) !== expected
    )
      invalid("Model fingerprint, parameter or backend mismatch.");
    checkGrid(
      model.grid,
      model.interactionParameter !== undefined,
      model.training.n,
    );
    compatible(model.scope, input.scope);
    const reason = reviewReason(model);
    if (reason) return review(reason);
    const predicted = evaluate(backend, model.grid, input);
    if (!Number.isFinite(predicted)) return review("nonFinitePrediction");
    return {
      ...report(),
      quality: "yes",
      metric: model.metric,
      predicted,
      validation: model.validation,
      crossProject: input.scope.projectId !== model.scope.projectId,
      modelFingerprint: expected,
    };
  }

  const {
    samples,
    holdout = [],
    interactionParameter,
    metric,
    tolerance,
  } = input;
  if (parameter === interactionParameter)
    invalid("Choose two distinct parameters.");
  const fitted = gridSchema.safeParse(
    backend.fit(
      samples.map(({ value, interactionValue, measured }) => ({
        value,
        interactionValue,
        measured,
      })),
      interactionParameter !== undefined,
    ),
  );
  if (!fitted.success) return review("invalidBackendGrid");
  const grid = fitted.data;
  checkGrid(grid, interactionParameter !== undefined, samples.length);
  // A replacement backend may smooth the data but cannot enlarge support.
  const columns = new Map(grid.values.map((v, i) => [v, i]));
  const rows = new Map(grid.interactionValues.map((v, i) => [v, i]));
  const observed = new Set<number>();
  for (const point of samples) {
    const column = columns.get(point.value);
    const row =
      point.interactionValue === undefined
        ? 0
        : rows.get(point.interactionValue);
    if (column === undefined || row === undefined)
      return review("unsupportedBackendLevels");
    observed.add(row * columns.size + column);
  }
  if (observed.size !== grid.means.length)
    return review("unsupportedBackendLevels");
  for (const point of holdout) {
    if (
      columns.has(point.value) &&
      (point.interactionValue === undefined || rows.has(point.interactionValue))
    )
      invalid("Holdout settings must not occur in training.");
  }
  const model = payload.parse({
    version: 1,
    backend: backend.version,
    scope: input.scope,
    parameter,
    interactionParameter,
    metric,
    grid,
    tolerance,
    training: errors(backend, grid, samples),
    validation: holdout.length ? errors(backend, grid, holdout) : null,
  });
  const reason = reviewReason(model);
  const span = (axis: number[]) => [axis[0]!, axis.at(-1)!];
  const interactions = backend.interactions(grid);
  if (
    interactions.length !== Math.max(0, grid.interactionValues.length - 1) ||
    interactions.some(
      (row) =>
        row.length !== grid.values.length - 1 || !row.every(Number.isFinite),
    )
  )
    return review("invalidBackendInteractions");
  return {
    ...report(),
    quality: reason ? "review" : "yes",
    reason,
    reusable: !reason,
    crossProjectAllowed:
      !reason && model.scope.singerIdentity === "userConfirmed",
    localRange: {
      value: span(grid.values),
      ...(interactionParameter
        ? { interactionValue: span(grid.interactionValues) }
        : {}),
    },
    interactions: {
      layout: "mixedPartialByInteractionIntervalThenPrimaryInterval",
      coefficients: interactions,
    },
    model: { ...model, modelFingerprint: fingerprint(model) },
  };
}
