import { parseAccessPolicy, type AccessPolicy } from "./access-policy.js";
import { GENERATED_BUILD_METADATA } from "./generated-build-metadata.js";
import os from "node:os";
import path from "node:path";

export const PROTOCOL_VERSION = 3 as const;
export const SERVER_NAME = "synthv-agent-bridge";
export const SERVER_VERSION = GENERATED_BUILD_METADATA.version;

export interface BridgePaths {
  readonly directory: string;
  readonly requestFile: string;
  readonly processingFile: string;
  readonly responseFile: string;
  readonly statusFile: string;
  readonly stopFile: string;
  readonly reloadFile: string;
  readonly installFile: string;
  readonly lockFile: string;
  readonly sessionFile: string;
  readonly sidebarClientStatusFile: string;
  readonly sidebarRuntimeStatusFile: string;
}

export interface BridgeConfig {
  readonly policy?: AccessPolicy;
  readonly paths: BridgePaths;
  readonly timeoutMs: number;
  readonly pollIntervalMs: number;
  readonly lockWaitMs: number;
  readonly staleRequestMs: number;
  readonly statusStaleMs: number;
}

function positiveInteger(
  value: string | undefined,
  fallback: number,
  variableName: string,
): number {
  if (value === undefined || value.trim() === "") {
    return fallback;
  }

  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(
      `${variableName} must be a positive integer; received ${JSON.stringify(value)}`,
    );
  }
  return parsed;
}

export function statusTimeout(env: NodeJS.ProcessEnv = process.env): number {
  return positiveInteger(
    env.SYNTHV_AGENT_BRIDGE_STATUS_STALE_MS,
    5_000,
    "SYNTHV_AGENT_BRIDGE_STATUS_STALE_MS",
  );
}

export function heartbeatAge(updatedAtEpochMs: number, maximumAgeMs: number) {
  const ageMs = Math.max(0, Date.now() - updatedAtEpochMs);
  return { ageMs, fresh: ageMs <= maximumAgeMs };
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  systemTempDirectory: string = os.tmpdir(),
): BridgeConfig {
  const directory = path.resolve(
    env.SYNTHV_AGENT_BRIDGE_DIR?.trim() || systemTempDirectory,
  );
  const prefix = path.join(directory, SERVER_NAME);

  // A cold SynthV host loads the Lua executor and initializes the IPC directory
  // on the first request, which regularly costs more than a warm round trip.
  const timeoutMs = positiveInteger(
    env.SYNTHV_AGENT_BRIDGE_TIMEOUT_MS,
    30_000,
    "SYNTHV_AGENT_BRIDGE_TIMEOUT_MS",
  );
  const pollIntervalMs = positiveInteger(
    env.SYNTHV_AGENT_BRIDGE_POLL_MS,
    10,
    "SYNTHV_AGENT_BRIDGE_POLL_MS",
  );
  const lockWaitMs = positiveInteger(
    env.SYNTHV_AGENT_BRIDGE_LOCK_WAIT_MS,
    1_000,
    "SYNTHV_AGENT_BRIDGE_LOCK_WAIT_MS",
  );
  const staleRequestMs = positiveInteger(
    env.SYNTHV_AGENT_BRIDGE_STALE_REQUEST_MS,
    60_000,
    "SYNTHV_AGENT_BRIDGE_STALE_REQUEST_MS",
  );
  const statusStaleMs = statusTimeout(env);

  if (staleRequestMs <= timeoutMs) {
    throw new Error(
      "SYNTHV_AGENT_BRIDGE_STALE_REQUEST_MS must be greater than " +
        "SYNTHV_AGENT_BRIDGE_TIMEOUT_MS so an active request cannot be recovered as stale.",
    );
  }

  const policy = parseAccessPolicy(env.SYNTHV_AGENT_BRIDGE_POLICY);
  return {
    ...(policy ? { policy } : {}),
    paths: {
      directory,
      requestFile: `${prefix}.request.json`,
      processingFile: `${prefix}.processing.json`,
      responseFile: `${prefix}.response.json`,
      statusFile: `${prefix}.status.json`,
      stopFile: `${prefix}.stop`,
      reloadFile: `${prefix}.reload`,
      installFile: `${prefix}.install.json`,
      lockFile: `${prefix}.lock`,
      sessionFile: `${prefix}.session.json`,
      sidebarClientStatusFile: `${prefix}.sidebar.client-${SERVER_VERSION}.txt`,
      sidebarRuntimeStatusFile: `${prefix}.sidebar.runtime-status.txt`,
    },
    timeoutMs,
    pollIntervalMs,
    // Waiting for the single-writer lock must never outlast the request itself.
    lockWaitMs: Math.min(lockWaitMs, timeoutMs),
    staleRequestMs,
    statusStaleMs,
  };
}
