import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as sleep } from "node:timers/promises";

import {
  BridgeError,
  BridgeTimeoutError,
  sessionChangedError,
} from "../errors.js";

interface IpcSession {
  readonly token: string | undefined;
  readonly invalidated?: AbortSignal;
  readonly invalidate?: () => void;
}

interface IpcRequest {
  readonly startedAtMs: number;
  readonly signal: AbortSignal | undefined;
  session?: IpcSession;
}

const requests = new AsyncLocalStorage<IpcRequest>();

/** The budget starts at the public tool boundary, including reads and queueing. */
export function runWithIpcRequest<T>(
  signal: AbortSignal | undefined,
  operation: () => T,
): T {
  return requests.run({ startedAtMs: Date.now(), signal }, operation);
}

/** Waiting for an external render has its own bounded deadline. Only the
 * post-render read gets a new IPC clock. Keep the exact pin and cancel signal. */
export function runRenderReadback<T>(read: () => T): T {
  const request = requests.getStore();
  if (!request) return read();
  return requests.run({ ...request, startedAtMs: Date.now() }, read);
}

export function pinIpcSession(session: IpcSession): void {
  const request = requests.getStore();
  if (!request) return;
  if (
    request.session &&
    (request.session.token !== session.token ||
      request.session.invalidated?.aborted)
  ) {
    throw sessionChangedError();
  }
  request.session = session;
}

export class IpcBudget {
  private readonly request = requests.getStore();
  public readonly session = this.request?.session;
  public readonly signal: AbortSignal;
  private readonly deadline: number;

  public constructor(timeoutMs: number) {
    this.deadline = (this.request?.startedAtMs ?? Date.now()) + timeoutMs;
    const signals = [
      AbortSignal.timeout(Math.max(0, this.deadline - Date.now())),
    ];
    if (this.request?.signal) signals.push(this.request.signal);
    if (this.session?.invalidated) signals.push(this.session.invalidated);
    this.signal = AbortSignal.any(signals);
  }

  public check(): void {
    if (this.signal.aborted || Date.now() >= this.deadline)
      throw this.interruption();
  }

  public interruption(): BridgeError {
    if (this.session?.invalidated?.aborted) return sessionChangedError();
    if (this.request?.signal?.aborted) {
      return new BridgeError("The request was cancelled.", "BRIDGE_CANCELLED");
    }
    return new BridgeTimeoutError("The SynthV request deadline expired.");
  }

  public async wait(ms: number): Promise<void> {
    try {
      await sleep(ms, undefined, { signal: this.signal });
    } catch (error) {
      this.check();
      throw error;
    }
  }
}
