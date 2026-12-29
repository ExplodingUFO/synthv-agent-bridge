import { readFile } from "node:fs/promises";
import { dirname } from "node:path";

import { EXECUTOR_BUILD_ID } from "../build-info.js";
import {
  parseBridgeResponse,
  type BridgeRequest,
  type BridgeResponse,
} from "../protocol.js";

type Receipt = {
  readonly traceId: string;
  readonly action: string;
  readonly state: "published" | "claimed" | "withdrawn" | "completed";
  readonly outcome:
    | "unknown"
    | "notExecuted"
    | "changed"
    | "alreadySatisfied"
    | "partial"
    | "failed";
  readonly verified?: boolean;
  readonly changedCount?: number;
  readonly undoRecords?: number;
  readonly undoRequired?: boolean;
};

interface Entry {
  readonly requestId: string;
  readonly responseFile: string;
  receipt: Receipt;
}

// Keep only correlation and bounded effect evidence, never action parameters,
// raw errors, project content, or the response body. The channel is single-slot.
const recent = new Map<string, Entry>();
const capacity = 100;

export function recordPublication(
  request: BridgeRequest,
  responseFile: string,
): void {
  const { requestId, traceId, action } = request;
  recent.set(traceId, {
    requestId,
    responseFile,
    receipt: { traceId, action, state: "published", outcome: "unknown" },
  });
  if (recent.size > capacity) recent.delete(recent.keys().next().value!);
}

export function recordInterruption(
  request: BridgeRequest,
  state: "withdrawn" | "claimed" | "published",
): void {
  const entry = recent.get(request.traceId);
  if (
    entry?.requestId !== request.requestId ||
    entry.receipt.state === "completed"
  )
    return;
  entry.receipt = {
    ...entry.receipt,
    state,
    outcome: state === "withdrawn" ? "notExecuted" : "unknown",
  };
}

function completion(
  response: BridgeResponse,
): Omit<Receipt, "state" | "traceId" | "action"> {
  if (!response.ok) {
    const details = response.error.details as
      | Record<string, unknown>
      | undefined;
    const undoRequired = details?.undoRequired === true;
    return {
      outcome:
        undoRequired || details?.partialWritePossible === true
          ? "partial"
          : "failed",
      undoRequired,
    };
  }
  const result = response.result as Record<string, unknown> | null;
  const count = result?.changedCount;
  const undo = result?.undoRecordCount;
  if (
    result?.verified !== true ||
    typeof count !== "number" ||
    !Number.isSafeInteger(count) ||
    count < 0 ||
    typeof undo !== "number" ||
    undo !== (count === 0 ? 0 : 1)
  ) {
    return { outcome: "unknown", verified: false };
  }
  return {
    outcome: count === 0 ? "alreadySatisfied" : "changed",
    verified: true,
    changedCount: count,
    undoRecords: undo,
  };
}

export function recordResponse(
  response: BridgeResponse,
  responseFile: string,
): void {
  const entry = recent.get(response.traceId);
  if (
    !entry ||
    entry.responseFile !== responseFile ||
    entry.requestId !== response.requestId ||
    response.executorBuildId !== EXECUTOR_BUILD_ID ||
    entry.receipt.outcome !== "unknown" ||
    entry.receipt.state === "completed"
  )
    return;
  entry.receipt = {
    ...entry.receipt,
    state: "completed",
    ...completion(response),
  };
}

/** Check late replies without consuming the channel or publishing another request. */
export async function lookupIpcReceipt(
  traceId: string,
  directory: unknown,
): Promise<Receipt | undefined> {
  const entry = recent.get(traceId);
  if (!entry || dirname(entry.responseFile) !== directory) return undefined;
  if (
    entry.receipt.state === "claimed" ||
    entry.receipt.state === "published"
  ) {
    try {
      const raw = await readFile(entry.responseFile, "utf8");
      recordResponse(parseBridgeResponse(JSON.parse(raw)), entry.responseFile);
    } catch {
      // Missing, invalid, or unrelated responses cannot resolve an uncertain write.
    }
  }
  return entry.receipt;
}
