import { AsyncLocalStorage } from "node:async_hooks";
import { BridgeProtocolError } from "./errors.js";
import { traceIdForCurrentOperation } from "./v3-command-kernel.js";

// Apply the flag at the transport boundary, after score conversion, argument
// normalization and guard expansion. A mapper must never drop a preview flag.
const preflight = new AsyncLocalStorage<boolean>();

export function previewCommand<T>(operation: () => T): T {
  return preflight.run(true, operation);
}

export function commandPayload(
  input: Record<string, unknown>,
): Record<string, unknown> {
  return preflight.getStore() ? { ...input, _preview: true } : input;
}

export function previewResult(action: string, value: Record<string, unknown>) {
  if (
    value.preview !== true ||
    value.undoRecordCount !== 0 ||
    typeof value.wouldChange !== "boolean"
  ) {
    throw new BridgeProtocolError(
      "Executor did not confirm a write-free preview.",
      {
        outcomeUnknown: true,
      },
    );
  }
  return {
    outcome: "preview",
    action,
    traceId: traceIdForCurrentOperation(),
    wouldChange: value.wouldChange,
    plannedChanges: value.plannedChanges,
    target: value.target,
    impact: value.impact,
    wrote: false,
    undoRecords: 0,
  };
}
