import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { EXECUTOR_BUILD_ID } from "../build-info.js";
import { BridgeError, BridgeTimeoutError } from "../errors.js";
import type {
  BridgeStatusSnapshot,
  FileIpcClient,
} from "../ipc/file-ipc-client.js";
import { pinIpcSession, runWithIpcRequest } from "../ipc/request-context.js";
import type { ProjectDriver, ProjectInspection } from "./driver.js";

export type ProjectState = {
  ready: boolean;
  reason?: string;
  projectId?: string;
  fileName: string;
  dirty: boolean | null;
  native?: ProjectInspection;
};

type Client = Pick<FileIpcClient, "getStatus" | "send">;
type Options = { filePath?: string; timeoutMs?: number; pid?: number };
type Heartbeat = { token: string; file: string; time: number };
type ProjectInfo = { fileName: string; playback?: { status?: string } };

function windows(file: string): boolean {
  return process.platform === "win32" || /^(?:[a-z]:[\\/]|\\\\)/i.test(file);
}

function textKey(text: string, win: boolean): string {
  if (win) return text.toLowerCase();
  return process.platform === "darwin" ? text.normalize("NFC") : text;
}

function pathKey(file: string): string {
  if (!file) return "";
  const win = windows(file);
  return textKey((win ? win32 : posix).normalize(file), win);
}

export function samePath(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b);
}

function matchesTitle(title: string, file: string): boolean {
  const label = title
    .replace(/^\*\s*|\s*\*$/gu, "")
    .replace(
      /^Synthesizer V Studio 2 Pro [-–—] | [-–—] Synthesizer V Studio 2 Pro$/u,
      "",
    )
    .replace(/^\*\s*|\s*\*$/gu, "");
  if (!file)
    return (
      label === "Synthesizer V Studio 2 Pro" ||
      /^(?:Untitled|未命名)(?: [0-9]+)?$/u.test(label)
    );
  if (!label || label === "Synthesizer V Studio 2 Pro") return false;
  const win = windows(file);
  const path = win ? win32 : posix;
  if (path.isAbsolute(label)) return samePath(file, label);
  // Never reduce a different directory or a partial path to a matching name.
  const base = textKey(path.basename(file), win);
  const name = textKey(label, win);
  return name === base || name === base.replace(/\.svp$/i, "");
}

function blocked(
  reason: string,
  fileName: string,
  native?: ProjectInspection,
): ProjectState {
  return {
    ready: false,
    reason,
    fileName,
    dirty: native?.dirty ?? null,
    ...(native && { native }),
  };
}

function heartbeat(
  snapshot: BridgeStatusSnapshot,
  filePath?: string,
): Heartbeat | ProjectState {
  const { status } = snapshot;
  const file = status?.projectFile ?? "";
  if (!snapshot.connected || !status || snapshot.errorCode)
    return blocked("BRIDGE_NOT_CONNECTED", file);
  const directory = (value: string) => pathKey(value).replace(/[\\/]+$/u, "");
  if (directory(snapshot.ipcDirectory) !== directory(status.ipcDirectory))
    return blocked("PROJECT_TARGET_MISMATCH", file);
  if (status.executorBuildId !== EXECUTOR_BUILD_ID)
    return blocked("BUILD_MISMATCH", file);
  if (!status.sessionToken?.trim())
    return blocked("BRIDGE_NOT_CONNECTED", file);
  if (filePath !== undefined && !samePath(filePath, file))
    return blocked("PROJECT_TARGET_MISMATCH", file);
  return { token: status.sessionToken, file, time: status.updatedAtEpochMs };
}

async function confirm(
  client: Client,
  driver: ProjectDriver,
  signal: AbortSignal,
  observed: Heartbeat,
  pid?: number,
): Promise<ProjectState> {
  const { token, file } = observed;
  pinIpcSession({ token });
  let native: ProjectInspection;
  try {
    native = await driver(
      { operation: "inspect", ...(pid !== undefined && { pid }) },
      signal,
    );
  } catch (error) {
    signal.throwIfAborted();
    return blocked(
      error instanceof BridgeError ? error.code : "PROJECT_DRIVER_UNAVAILABLE",
      file,
    );
  }
  signal.throwIfAborted();
  if (
    !Number.isSafeInteger(native.pid) ||
    native.pid < 1 ||
    (pid !== undefined && native.pid !== pid) ||
    native.triggered
  )
    return blocked("PROJECT_TARGET_MISMATCH", file);
  if (native.modal) return blocked("PROJECT_DIALOG_PENDING", file, native);
  if (!matchesTitle(native.title, file))
    return blocked("PROJECT_TARGET_MISMATCH", file, native);

  const info = await client.send<ProjectInfo>("get_project_info", {});
  signal.throwIfAborted();
  if (typeof info?.fileName !== "string" || !samePath(info.fileName, file))
    return blocked("PROJECT_TARGET_MISMATCH", file, native);
  if (info.playback?.status !== "stopped")
    return blocked("PLAYBACK_NOT_STOPPED", file, native);

  // The transition lock may run the probe with its own session pin.
  const after = heartbeat(await client.getStatus(), file);
  if ("ready" in after) return after;
  if (after.token !== token) return blocked("SYNTHV_SESSION_CHANGED", file);
  if (after.time < observed.time) return blocked("BRIDGE_NOT_CONNECTED", file);
  const projectId = createHash("sha256")
    .update(
      JSON.stringify([token, file, native.pid, native.title, native.dirty]),
    )
    .digest("hex");
  return {
    ready: true,
    projectId,
    fileName: file,
    dirty: native.dirty,
    native,
  };
}

async function observe(
  client: Client,
  driver: ProjectDriver,
  signal: AbortSignal,
  options: Options,
) {
  const wait = options.timeoutMs !== undefined;
  let previous: Heartbeat | undefined;
  for (;;) {
    signal.throwIfAborted();
    try {
      const current = heartbeat(await client.getStatus(), options.filePath);
      signal.throwIfAborted();
      if ("ready" in current) {
        if (!wait) return current;
        previous = undefined;
      } else {
        // Re-reading the same status file during a load is not a new heartbeat.
        const stable =
          previous &&
          previous.token === current.token &&
          samePath(previous.file, current.file) &&
          current.time > previous.time;
        previous = current;
        if (!wait || stable) {
          const result = await runWithIpcRequest(signal, () =>
            confirm(client, driver, signal, current, options.pid),
          );
          if (!wait || result.ready) return result;
          // A failed cross-check may itself have observed another session.
          previous = undefined;
        }
      }
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof BridgeError) || error.code === "BRIDGE_CANCELLED")
        throw error;
      if (!wait) return blocked(error.code, previous?.file ?? "");
      previous = undefined;
    }
    await sleep(100, undefined, { signal });
  }
}

export async function projectState(
  client: Client,
  driver: ProjectDriver,
  signal: AbortSignal,
  options: Options = {},
): Promise<ProjectState> {
  const { timeoutMs } = options;
  if (
    timeoutMs !== undefined &&
    (!Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > 0x7fffffff)
  )
    throw new BridgeError("Invalid project wait timeout.", "INVALID_ARGUMENT");

  // A heartbeat read may not accept a signal. Bound the caller's wait and
  // prevent late continuations from starting a new probe after cancellation.
  const deadline = new AbortController();
  const timer =
    timeoutMs === undefined
      ? undefined
      : setTimeout(() => deadline.abort(), timeoutMs);
  const stop = AbortSignal.any([signal, deadline.signal]);
  let interrupt!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    interrupt = () =>
      reject(
        signal.aborted
          ? new BridgeError("Project read cancelled.", "BRIDGE_CANCELLED")
          : new BridgeTimeoutError("Timed out waiting for a stable project."),
      );
    if (stop.aborted) interrupt();
    else stop.addEventListener("abort", interrupt, { once: true });
  });
  try {
    const reading = runWithIpcRequest(stop, () =>
      observe(client, driver, stop, options),
    );
    return await Promise.race([interrupted, reading]);
  } finally {
    clearTimeout(timer);
    stop.removeEventListener("abort", interrupt);
  }
}
