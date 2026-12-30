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
  readonly recoveryDeadlineMs?: number;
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
  if (!request || request.recoveryDeadlineMs !== undefined) return read();
  return requests.run({ ...request, startedAtMs: Date.now() }, read);
}

/** One compensating operation under the original session and write policy.
 * Caller cancellation is deliberately excluded. This grants no write access:
 * the operation must still use the reserved, guarded command path. */
export async function runWithIpcRecovery<T>(
  sessionToken: string,
  authorization: AbortSignal,
  timeoutMs: number,
  operation: (budget: IpcBudget) => Promise<T>,
): Promise<T> {
  const parent = requests.getStore();
  const session = parent?.session ?? { token: sessionToken };
  if (
    !sessionToken ||
    session.token !== sessionToken ||
    session.invalidated?.aborted
  )
    throw sessionChangedError();
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2 ** 31 - 1)
    throw new RangeError("Invalid recovery timeout.");
  if (parent?.recoveryDeadlineMs !== undefined)
    throw new BridgeError("Recovery is already in progress.", "ACCESS_DENIED");
  const startedAtMs = Date.now();
  return requests.run(
    {
      startedAtMs,
      signal: authorization,
      session,
      recoveryDeadlineMs: startedAtMs + timeoutMs,
    },
    async () => {
      const budget = new IpcBudget(timeoutMs);
      budget.check();
      // Heartbeat reads need not be abortable. Bound the wait as well as
      // every IPC publication, including late continuations after timeout.
      let interrupt!: () => void;
      const interrupted = new Promise<never>((_, reject) => {
        interrupt = () => reject(budget.interruption());
        budget.signal.addEventListener("abort", interrupt, { once: true });
      });
      try {
        const result = await Promise.race([operation(budget), interrupted]);
        budget.check();
        return result;
      } finally {
        budget.signal.removeEventListener("abort", interrupt);
      }
    },
  );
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
    this.deadline = Math.min(
      (this.request?.startedAtMs ?? Date.now()) + timeoutMs,
      this.request?.recoveryDeadlineMs ?? Infinity,
    );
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
      if (this.request.recoveryDeadlineMs !== undefined)
        return new BridgeError("Recovery authorization ended.", "ACCESS_DENIED");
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
