import { publicErrorDetails } from "./public-error-details.js";

export class BridgeError extends Error {
  public constructor(
    message: string,
    public readonly code: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/** A native export has no project Undo or IPC write receipt. */
export class UnverifiedRenderError extends BridgeError {
  public constructor(cause: unknown, prefix: string) {
    super(
      "Export may have started. Check the files before retrying.",
      cause instanceof BridgeError ? cause.code : "RENDER_UNVERIFIED",
      {
        partialWritePossible: true,
        outcomeUnknown: true,
        undoRequired: false,
        prefix,
      },
    );
  }
}

export class BridgeBusyError extends BridgeError {
  public constructor(message: string, details?: unknown) {
    super(message, "BRIDGE_BUSY", details);
  }
}

export class BridgeTimeoutError extends BridgeError {
  public constructor(message: string, details?: unknown) {
    super(message, "BRIDGE_TIMEOUT", details);
  }
}

export function sessionChangedError(): BridgeError {
  return new BridgeError(
    "The SynthV session changed. Read the target again before writing.",
    "SYNTHV_SESSION_CHANGED",
    { requiredAction: "read_target_again" },
  );
}

export class BridgeProtocolError extends BridgeError {
  public constructor(message: string, details?: unknown) {
    super(message, "BRIDGE_PROTOCOL_ERROR", details);
  }
}

export class BridgeRemoteError extends BridgeError {
  public constructor(code: string, message: string, details?: unknown) {
    super(message, code, details);
  }
}

export class BridgeUnavailableError extends BridgeError {
  public constructor(message: string, details?: unknown) {
    super(message, "BRIDGE_UNAVAILABLE", details);
  }
}

export interface PublicError {
  readonly code: string;
  readonly message: string;
  readonly details?: unknown;
}

export function toPublicError(error: unknown): PublicError {
  if (!(error instanceof BridgeError)) {
    return { code: "INTERNAL_ERROR", message: "An internal error occurred." };
  }
  const code = /^[A-Z][A-Z0-9_]{0,79}$/u.test(error.code)
    ? error.code : "INTERNAL_ERROR";
  const details = publicErrorDetails(error.details);
  const message = error instanceof UnverifiedRenderError
    ? "Export may have started. Check the files before retrying."
    : publicMessage(code, details);
  return details ? { code, message, details } : { code, message };
}

// Reconstruct diagnostics from public metadata. Even a short exception can
// contain a complete lyric, local filename or capability.
function publicMessage(code: string, details?: Record<string, unknown>): string {
  switch (code) {
    case "PART_OUT_OF_RANGE":
      return "Check overlaps, negative onsets and pitch limits with review_transcription. No notes were changed.";
    case "PART_TARGET_CHANGED":
      return "Choose an empty vocal track with a single unshifted main Group and refresh its Context.";
    case "PHRASE_PREVIEW_REQUIRED":
      return "Preview the current phrase plan and repeat it with the returned previewId.";
    case "PHRASE_TRIAL_FAILED":
      return "Phrase trial interrupted. Inspect the trial copy and output files before continuing. Do not replay an uncertain write.";
    case "PHRASE_COMMIT_UNAVAILABLE":
      return "Choose an eligible candidate from the latest restored trial with its matching plan and baseline.";
    case "UNKNOWN_ACTION":
      return "Unknown SynthV action. Use sv_describe to list public actions.";
    case "INVALID_ACTION":
      return details?.tool && details.action
        ? `Use ${details.tool} for ${details.action}.`
        : "Check the action and its tool using sv_describe.";
    case "INVALID_ARGUMENT":
      if (details?.availableNoteFields)
        return "No requested note column exists on this page. See availableNoteFields.";
      return details?.action
        ? `Invalid arguments for ${details.action}`
        : "Check the request against the schema in sv_describe.";
    case "ACCESS_DENIED":
      return "Check the action, target and write budget in the local client policy.";
    case "EXPERIMENTAL_CAPABILITY_DISABLED":
      return "This operation is disabled. Check stability in sv_describe.";
    case "SHARED_GROUP_WRITE":
      return "Check the Group reference count and sharedGroupPolicy before retrying.";
    case "CONTEXT_NOT_WRITE_CAPABLE":
      return "Read the target again with contextMode=writeIntent.";
    case "BRIDGE_NOT_CONNECTED":
      return "Project writes require a fresh, running SynthV session.";
    case "SYNTHV_SESSION_CHANGED":
      if (details?.residual)
        return "The session changed during a trial. Inspect the original trial copy and outputs. Do not undo in the new session.";
      return "The SynthV session changed. Read the target again before writing.";
    case "QUERY_RESPONSE_BUDGET_EXCEEDED":
      return "Request a narrower page, range, include, or field projection.";
    case "RESTORE_UNVERIFIED":
      return "Recovery unverified. Inspect the isolated project before continuing.";
    default:
      return `SynthV request failed (${code}).`;
  }
}
