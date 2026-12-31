import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";

import { loadConfig, type BridgePaths } from "../config.js";
import {
  BridgeBusyError,
  BridgeError,
  BridgeUnavailableError,
} from "../errors.js";
import type { BridgeAction } from "../protocol.js";
import { acquireChannelLock } from "./channel-lock.js";
import { IpcBudget, runWithIpcRequest } from "./request-context.js";

interface Transition {
  readonly lockFile: string;
  readonly signal: AbortSignal;
  pending?: Promise<unknown>;
}

const transitions = new AsyncLocalStorage<Transition>();

async function assertIdle(paths: BridgePaths): Promise<void> {
  // Check in claim order. Even a stale envelope or dangling link is suspect.
  for (const file of [paths.requestFile, paths.processingFile]) {
    try {
      await fs.lstat(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new BridgeUnavailableError("Unable to check the SynthV channel.");
    }
    throw new BridgeBusyError("The SynthV channel is still in use.");
  }
}

export async function withProjectTransition<T>(
  directory: string,
  signal: AbortSignal,
  task: () => Promise<T>,
): Promise<T> {
  if (transitions.getStore())
    throw new BridgeBusyError("Nested project transition.");
  const config = loadConfig({}, directory);
  const budget = runWithIpcRequest(
    signal,
    () => new IpcBudget(config.timeoutMs),
  );
  budget.check();
  await fs.mkdir(config.paths.directory, { recursive: true });
  const release = await acquireChannelLock(
    { ...config, lockWaitMs: config.timeoutMs },
    randomBytes(12).toString("base64url"),
    budget,
  );
  const lifetime = new AbortController();
  const scope: Transition = {
    lockFile: config.paths.lockFile,
    signal: AbortSignal.any([signal, lifetime.signal]),
  };
  try {
    await assertIdle(config.paths);
    budget.check();
    return await transitions.run(scope, task);
  } finally {
    // Detached continuations inherit the store. Revoke and drain before unlocking.
    lifetime.abort();
    await scope.pending?.catch(() => undefined);
    await release().catch(() => undefined);
  }
}

/** Only the transition's own project read may borrow its channel lock. */
export function runTransitionProbe<T>(
  paths: BridgePaths,
  action: BridgeAction,
  read: () => Promise<T>,
): Promise<T> | undefined {
  const scope = transitions.getStore();
  if (!scope) return undefined;
  if (
    scope.lockFile !== paths.lockFile ||
    action !== "get_project_info" ||
    scope.signal.aborted
  ) {
    return Promise.reject(
      new BridgeError("Project transition probe denied.", "ACCESS_DENIED"),
    );
  }
  if (scope.pending)
    return Promise.reject(new BridgeBusyError("Project probe in progress."));
  // A fresh request context excludes the caller's old session pin and deadline.
  const pending = runWithIpcRequest(scope.signal, async () => {
    await assertIdle(paths);
    return read();
  }).finally(() => {
    delete scope.pending;
  });
  scope.pending = pending;
  return pending;
}
