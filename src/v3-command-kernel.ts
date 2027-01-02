import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";

import { readVerifiedEffect } from "./command-effect.js";
import {
  BridgeProtocolError,
  UnverifiedRenderError,
  toPublicError,
} from "./errors.js";
import {
  V3_PERFORMANCE_BUDGETS,
  serializedUtf8ByteCount,
} from "./v3-performance.js";

type JsonRecord = Record<string, unknown>;

export type V3Outcome = "changed" | "alreadySatisfied" | "failed";

interface TracedFailure {
  readonly code: string;
  readonly phase: string;
}

export interface TraceContext {
  failure?: TracedFailure;
  readonly traceId: string;
  readonly startedAtMs: number;
  readonly stages: {
    readonly stage: string;
    readonly elapsedMs: number;
    readonly metadata?: Readonly<Record<string, string | number | boolean>>;
  }[];
}

const traceStorage = new AsyncLocalStorage<TraceContext>();
interface StoredTrace {
  readonly failure?: TracedFailure;
  readonly traceId: string;
  readonly startedAtEpochMs: number;
  readonly durationMs: number;
  readonly stages: readonly {
    readonly stage: string;
    readonly elapsedMs: number;
    readonly durationMs: number;
    readonly metadata?: Readonly<Record<string, string | number | boolean>>;
  }[];
}

const recentTraces: StoredTrace[] = [];
export function isTraceCollectionEnabled(
  value = process.env.SYNTHV_AGENT_TRACE_ENABLED,
): boolean {
  const normalized = value?.trim().toLocaleLowerCase("en-US");
  return normalized !== "0" && normalized !== "false" && normalized !== "off";
}

const TRACE_COLLECTION_ENABLED = isTraceCollectionEnabled();
const TRACE_METADATA_KEYS = new Set([
  "action",
  "tool",
  "requestBytes",
  "responseBytes",
  "responseCharacters",
  "durationMs",
  "luaTotalMs",
  "cache",
  "entryCount",
  "outcome",
  "projectionParity",
  "comparedFieldCount",
  "comparedItemCount",
  "differenceCount",
  "privateFieldCount",
  "budgetExceeded",
  "budgetClass",
  "projectionStrategy",
]);
const MAX_TRACE_STAGES = 64;

function createTraceId(): string {
  return `tr_${randomBytes(12).toString("base64url")}`;
}

export function traceIdForCurrentOperation(): string {
  return traceStorage.getStore()?.traceId ?? createTraceId();
}

export async function runWithTrace<T>(operation: () => Promise<T>): Promise<T> {
  const existing = traceStorage.getStore();
  if (existing !== undefined) {
    return operation();
  }
  return traceStorage.run(
    { traceId: createTraceId(), startedAtMs: Date.now(), stages: [] },
    async () => {
      traceStage("accepted");
      try {
        return await operation();
      } finally {
        traceStage("projected");
        const context = traceStorage.getStore();
        if (TRACE_COLLECTION_ENABLED && context !== undefined) {
          let previousElapsedMs = 0;
          recentTraces.push({
            traceId: context.traceId,
            startedAtEpochMs: context.startedAtMs,
            ...(context.failure && { failure: context.failure }),
            durationMs: Date.now() - context.startedAtMs,
            stages: context.stages.map((entry) => {
              const durationMs = Math.max(
                0,
                entry.elapsedMs - previousElapsedMs,
              );
              previousElapsedMs = entry.elapsedMs;
              const metadata = sanitizeTraceMetadata(entry.metadata);
              return {
                stage: entry.stage,
                elapsedMs: entry.elapsedMs,
                durationMs,
                ...(metadata === undefined ? {} : { metadata }),
              };
            }),
          });
          while (recentTraces.length > 100) {
            recentTraces.shift();
          }
        }
      }
    },
  );
}

export function currentTraceId(): string | undefined {
  return traceStorage.getStore()?.traceId;
}

export function traceStage(
  stage: string,
  metadata?: Readonly<Record<string, string | number | boolean>>,
): void {
  if (!TRACE_COLLECTION_ENABLED) {
    return;
  }
  const context = traceStorage.getStore();
  if (context === undefined) {
    return;
  }
  if (context.stages.length >= MAX_TRACE_STAGES) {
    return;
  }
  context.stages.push({
    stage,
    elapsedMs: Date.now() - context.startedAtMs,
    ...(metadata === undefined ? {} : { metadata }),
  });
}

export function recentTraceSummaries(limit = 5): readonly {
  readonly traceId: string;
  readonly durationMs: number;
  readonly stages: readonly string[];
}[] {
  return recentTraces.slice(-Math.max(0, Math.min(limit, 20))).map((trace) => ({
    traceId: trace.traceId,
    durationMs: trace.durationMs,
    stages: trace.stages.map((entry) => entry.stage),
  }));
}

function sanitizeTraceMetadata(
  metadata: Readonly<Record<string, string | number | boolean>> | undefined,
): Readonly<Record<string, string | number | boolean>> | undefined {
  if (metadata === undefined) {
    return undefined;
  }
  const result: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (!TRACE_METADATA_KEYS.has(key)) {
      continue;
    }
    if (typeof value === "string") {
      result[key] = value.slice(0, 100);
    } else if (
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))
    ) {
      result[key] = value;
    }
  }
  return Object.keys(result).length === 0 ? undefined : result;
}

export interface TraceDiagnosticsOptions {
  readonly level: "support" | "debug";
  readonly traceId?: string;
  readonly limit?: number;
}

export function traceDiagnostics(options: TraceDiagnosticsOptions): JsonRecord {
  const limit = Math.max(1, Math.min(options.limit ?? 5, 20));
  const matching = recentTraces.filter(
    (trace) =>
      options.traceId === undefined || trace.traceId === options.traceId,
  );
  let traces = matching.slice(-limit).map((trace) => ({
    traceId: trace.traceId,
    startedAtEpochMs: trace.startedAtEpochMs,
    ...(trace.failure && { failure: trace.failure }),
    durationMs: trace.durationMs,
    stages: trace.stages.map((entry) =>
      options.level === "support"
        ? {
            stage: entry.stage,
            durationMs:
              typeof entry.metadata?.durationMs === "number"
                ? entry.metadata.durationMs
                : entry.durationMs,
          }
        : {
            stage: entry.stage,
            elapsedMs: entry.elapsedMs,
            durationMs:
              typeof entry.metadata?.durationMs === "number"
                ? entry.metadata.durationMs
                : entry.durationMs,
            ...(entry.metadata === undefined
              ? {}
              : { metadata: entry.metadata }),
          },
    ),
  }));
  const budget =
    options.level === "support"
      ? V3_PERFORMANCE_BUDGETS.supportTraceCharacters
      : V3_PERFORMANCE_BUDGETS.debugTraceCharacters;
  const byteBudget =
    options.level === "support"
      ? V3_PERFORMANCE_BUDGETS.supportTraceBytes
      : V3_PERFORMANCE_BUDGETS.debugTraceBytes;
  const exceedsBudget = (value: JsonRecord): boolean =>
    JSON.stringify(value).length > budget ||
    serializedUtf8ByteCount(value) > byteBudget;
  let result: JsonRecord = {
    level: options.level,
    traceCount: traces.length,
    traces,
  };
  while (traces.length > 1 && exceedsBudget(result)) {
    traces = traces.slice(1);
    result = {
      level: options.level,
      traceCount: traces.length,
      truncated: true,
      traces,
    };
  }
  if (exceedsBudget(result)) {
    result = {
      level: options.level,
      traceCount: 0,
      truncated: true,
      reason: "diagnostic_size_budget",
      traces: [],
    };
  }
  return result;
}

function copyDurableIdentifiers(source: JsonRecord, target: JsonRecord): void {
  let copied = 0;
  for (const [key, value] of Object.entries(source)) {
    if (copied >= 8) {
      break;
    }
    if (
      (typeof value === "string" &&
        value.length <= 128 &&
        /Id$/u.test(key) &&
        !/fingerprint/iu.test(key)) ||
      (typeof value === "number" && /(?:Index|TakeId)$/u.test(key))
    ) {
      target[key] = value;
      copied += 1;
    }
  }
}

function fitsAcknowledgement(value: JsonRecord): boolean {
  const encoded = JSON.stringify(value);
  return (
    encoded.length <= V3_PERFORMANCE_BUDGETS.commandAcknowledgementCharacters &&
    Buffer.byteLength(encoded, "utf8") <= V3_PERFORMANCE_BUDGETS.commandAcknowledgementBytes
  );
}

// Keep all curves in preview order, even for 32 long, multi-byte mode names.
// Only project scalar readback evidence and bounded clamp locations.
function projectFusionReports(receipt: JsonRecord, value: unknown): void {
  const invalid = (): never => {
    throw new BridgeProtocolError("Invalid fusion readback evidence.", {
      ...(receipt.undoRecords === 1
        ? { partialWritePossible: true, undoRequired: true }
        : { outcomeUnknown: true }),
    });
  };
  if (!Array.isArray(value) || !value.length || value.length > 32)
    return invalid();
  const rows = value.map((entry: unknown) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      return invalid();
    const row = entry as JsonRecord;
    if (
      typeof row.parameter !== "string" ||
      !row.parameter ||
      typeof row.maxOutsideDelta !== "number" ||
      !Number.isFinite(row.maxOutsideDelta) ||
      row.maxOutsideDelta < 0
    )
      return invalid();
    const report: JsonRecord = {
      parameter: row.parameter,
      maxOutsideDelta: row.maxOutsideDelta,
    };
    for (const key of [
      "maxInsideDelta", "maxError", "clampedCount", "afterCount",
      "rangeBegin", "rangeEnd", "beforeCount", "insideSamples",
      "outsideSamples", "min", "max", "maxRatePerSecond",
    ]) {
      if (Number.isFinite(row[key])) report[key] = row[key];
    }
    if (typeof row.changed === "boolean") report.changed = row.changed;
    if (typeof row.alreadyApplied === "boolean")
      report.alreadyApplied = row.alreadyApplied;
    if (row.mode === "add" || row.mode === "replace" || row.mode === "blend")
      report.mode = row.mode;
    if (typeof row.interpolation === "string" && row.interpolation.length <= 32)
      report.interpolation = row.interpolation;
    if (Array.isArray(row.clampedPositions))
      report.clampedPositions = row.clampedPositions.slice(0, 16).filter(Number.isSafeInteger);
    return report;
  });
  receipt.curveReports = rows;
  if (fitsAcknowledgement(receipt)) return;
  receipt.curveReports = rows.map(row => ({
    parameter: row.parameter,
    maxOutsideDelta: row.maxOutsideDelta,
    maxInsideDelta: row.maxInsideDelta,
    maxError: row.maxError,
    clampedCount: row.clampedCount,
    afterCount: row.afterCount,
  }));
  if (fitsAcknowledgement(receipt)) return;
  receipt.curveReports = rows.map(({ parameter, maxOutsideDelta }) => ({
    parameter, maxOutsideDelta,
  }));
  if (fitsAcknowledgement(receipt)) return;

  receipt.curveReportOrder = "preview";
  receipt.curveReports = rows.map(({ maxOutsideDelta }) => ({ maxOutsideDelta }));
  if (!fitsAcknowledgement(receipt)) {
    // Reserve the worst case (32 full-precision deltas) over optional metadata.
    delete receipt.verificationScope;
    delete receipt.activationVerified;
    if (!fitsAcknowledgement(receipt)) invalid();
  }
}

export function commandOutcome(action: string, result: JsonRecord): JsonRecord {
  const effect = readVerifiedEffect(result);
  if (!effect) {
    const knownUndo = result.undoRecordCount === 1;
    throw new BridgeProtocolError(
      "The executor did not return a consistent, verified command receipt.",
      {
        action,
        ...(knownUndo
          ? { partialWritePossible: true, undoRequired: true }
          : { outcomeUnknown: true }),
      },
    );
  }
  const projected: JsonRecord = {
    ...effect,
    traceId: traceIdForCurrentOperation(),
    action,
  };
  for (const key of [
    "voiceChanged",
    "noteEditedCount",
    "automationChangedCount",
    "pitchControlChangedCount",
  ]) {
    const value = result[key];
    if (typeof value === "boolean" || typeof value === "number")
      projected[key] = value;
  }
  if (action === "apply_group_tuning" && result.curveReports !== undefined) {
    const { trackIndex, groupIndex } = result;
    copyDurableIdentifiers({ trackIndex, groupIndex }, projected);
    projectFusionReports(projected, result.curveReports);
  } else {
    copyDurableIdentifiers(result, projected);
    if (typeof result.contextId === "string") {
      projected.contextId = result.contextId;
    }
  }
  const warnings = [
    ...(Array.isArray(result.warnings) ? result.warnings : []),
    ...(Array.isArray(result.manualReviewWarnings)
      ? result.manualReviewWarnings
      : []),
  ];
  if (warnings.length > 0) {
    projected.warnings = warnings
      .slice(0, 4)
      .map((warning) => redactValue(warning));
  }
  if (!fitsAcknowledgement(projected)) {
    projected.warnings = [
      "Additional warnings were omitted to satisfy the public response budget.",
    ];
    if (!fitsAcknowledgement(projected)) delete projected.warnings;
  }
  return projected;
}

const SENSITIVE_KEY =
  /(?:fingerprint|guardToken|uuid|lyrics?|phonemes?|notes?|points?|automation|pitchCurve|traceback|requestedValue|actualValue)/iu;

function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 4) {
    return "[truncated]";
  }
  if (Array.isArray(value)) {
    return { redactedArrayLength: value.length };
  }
  if (typeof value !== "object" || value === null) {
    return typeof value === "string" && value.length > 256
      ? { redactedStringLength: value.length }
      : value;
  }
  const result: JsonRecord = {};
  for (const [key, child] of Object.entries(value)) {
    if (
      (key === "expected" || key === "actual") &&
      typeof child === "string" &&
      child.length > 0
    ) {
      result[key] = {
        redactedStringLength: child.length,
      };
      continue;
    }
    if (SENSITIVE_KEY.test(key)) {
      result[key] = "[redacted]";
      continue;
    }
    if (
      (key === "issues" || key === "warnings" || key === "path") &&
      Array.isArray(child)
    ) {
      result[key] = child
        .slice(0, 16)
        .map((entry) => redactValue(entry, depth + 1));
      continue;
    }
    result[key] = redactValue(child, depth + 1);
  }
  return result;
}

export function failedOutcome(error: unknown, phase: string): JsonRecord {
  const publicError = toPublicError(error);
  const details =
    typeof publicError.details === "object" &&
    publicError.details !== null &&
    !Array.isArray(publicError.details)
      ? (publicError.details as JsonRecord)
      : undefined;
  // A success-stage fallback is not evidence of execution.
  if (phase === "verified" && publicError.code !== "HOST_POSTCONDITION_FAILED") {
    phase = details?.undoRequired || details?.partialWritePossible
      ? "mutated"
      : "resolved";
  }
  const renderPending = error instanceof UnverifiedRenderError;
  const unknown = details?.outcomeUnknown === true;
  const interrupted =
    publicError.code === "BRIDGE_TIMEOUT" ||
    publicError.code === "BRIDGE_CANCELLED" ||
    publicError.code === "BRIDGE_BUSY";
  if (renderPending) phase = "renderReadback";
  else if (interrupted && !details?.delivery) phase = "ipcQueued";
  const traceId = traceIdForCurrentOperation();
  const trace = traceStorage.getStore();
  if (trace) trace.failure = { code: publicError.code, phase };
  const checkBridge = interrupted || ["BUILD_MISMATCH", "BRIDGE_NOT_CONNECTED", "BRIDGE_UNAVAILABLE", "PROTOCOL_MISMATCH"].includes(publicError.code);
  const queryAgain =
    interrupted ||
    publicError.code === "SYNTHV_SESSION_CHANGED" ||
    publicError.code.startsWith("STALE_");
  const result: JsonRecord = {
    outcome: "failed",
    traceId,
    phase,
    wrote: unknown
      ? null
      : details?.partialWritePossible === true ||
        details?.undoRequired === true,
    undoRequired:
      unknown && !renderPending ? null : details?.undoRequired === true,
    retry: renderPending
      ? "inspect_render_outputs"
      : unknown
        ? "check_receipt_then_query"
        : details?.undoRequired === true
          ? "undo_once_then_query_again"
          : queryAgain
            ? "query_again"
            : "correct_request",
    ...(unknown && !renderPending
      ? {
          recovery: {
            tool: "sv_status",
            arguments: { operation: "receipt", traceId },
          },
        }
      : {}),
    ...(checkBridge && !unknown && !renderPending ? {
      recovery: {
        tool: "sv_status",
        arguments: { operation: "bridge", waitForReadyMs: interrupted ? 3000 : 0 },
        nextAction: "verify_readiness_then_refresh_target",
      },
    } : {}),
    error: publicError,
  };
  if (!unknown && (publicError.code === "PHRASE_TRIAL_FAILED" ||
      (publicError.code === "SYNTHV_SESSION_CHANGED" && details?.residual)))
    result.retry = "inspect_trial_copy";
  if (
    JSON.stringify(result).length >
      V3_PERFORMANCE_BUDGETS.publicErrorCharacters ||
    serializedUtf8ByteCount(result) > V3_PERFORMANCE_BUDGETS.publicErrorBytes
  ) {
    result.error = {
      code: publicError.code,
      message:
        "Request failed; details were omitted to satisfy the public response budget.",
      details: {
        redacted: true,
        reason: "public_error_size_budget",
      },
    };
  }
  if (
    JSON.stringify(result).length >
      V3_PERFORMANCE_BUDGETS.publicErrorCharacters ||
    serializedUtf8ByteCount(result) > V3_PERFORMANCE_BUDGETS.publicErrorBytes
  ) {
    return {
      outcome: "failed",
      traceId: result.traceId,
      phase,
      wrote: result.wrote,
      undoRequired: result.undoRequired,
      retry: result.retry,
      error: {
        code: publicError.code,
        message: "Request failed within the bounded public error envelope.",
      },
    };
  }
  return result;
}
