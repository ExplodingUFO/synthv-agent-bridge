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
  if (error instanceof BridgeError) {
    return error.details === undefined
      ? { code: error.code, message: error.message }
      : { code: error.code, message: error.message, details: error.details };
  }

  if (error instanceof Error) {
    return { code: "INTERNAL_ERROR", message: error.message };
  }

  return { code: "INTERNAL_ERROR", message: String(error) };
}
