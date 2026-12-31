import { setTimeout as delay } from "node:timers/promises";
import { commandPayload } from "../command-preview.js";
import { randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";

import type { BridgeConfig } from "../config.js";
import { heartbeatAge, PROTOCOL_VERSION } from "../config.js";
import { EXECUTOR_BUILD_ID } from "../build-info.js";
import {
  BridgeBusyError,
  BridgeError,
  sessionChangedError,
  BridgeProtocolError,
  BridgeRemoteError,
  BridgeTimeoutError,
  BridgeUnavailableError,
} from "../errors.js";
import {
  parseBridgeRequest,
  parseBridgeResponse,
  parseBridgeStatus,
  ProtocolValidationError,
  safeParseBridgeRequest,
  type BridgeAction,
  type BridgeRequest,
  type BridgeStatus,
} from "../protocol.js";
import {
  currentTraceId,
  traceStage,
} from "../v3-command-kernel.js";
import { optionalCommandPolicy } from "../v3-command-policy.js";
import { acquireChannelLock } from "./channel-lock.js";
import { runTransitionProbe } from "./project-transition.js";
import { IpcReceipts } from "./receipts.js";
import { IpcBudget } from "./request-context.js";
import { SerialExecutor } from "./serial-executor.js";

export interface BridgeStatusSnapshot {
  readonly channel?: "idle" | "pending" | "claimed" | "unavailable";
  readonly connected: boolean;
  readonly fresh: boolean;
  readonly ageMs: number | null;
  readonly status: BridgeStatus | null;
  readonly ipcDirectory: string;
  readonly reason?: string;
  readonly errorCode?: string;
}

async function removeIfExists(filePath: string): Promise<boolean> {
  try {
    await fs.unlink(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    return false;
  }
}

async function fileAgeMs(filePath: string): Promise<number | null> {
  try {
    const stat = await fs.stat(filePath);
    return Math.max(0, Date.now() - stat.mtimeMs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new BridgeUnavailableError("Unable to check the SynthV channel.");
  }
}

export class FileIpcClient {
  private readonly serialExecutor = new SerialExecutor();

  public constructor(private readonly config: BridgeConfig) {}

  public get paths(): BridgeConfig["paths"] {
    return this.config.paths;
  }

  public async getStatus(inspectChannel = false): Promise<BridgeStatusSnapshot> {
    if (!inspectChannel) return this.readHeartbeat(true);
    const [snapshot, channel] = await Promise.all([
      this.readHeartbeat(true),
      this.channelState().catch(() => "unavailable" as const),
    ]);
    return { ...snapshot, channel };
  }

  private async channelState() {
    const { requestFile, processingFile } = this.paths;
    if (await fileAgeMs(requestFile) !== null) return "pending" as const;
    if (await fileAgeMs(processingFile) !== null) return "claimed" as const;
    return "idle" as const;
  }

  private async readHeartbeat(retryMissing: boolean): Promise<BridgeStatusSnapshot> {
    try {
      const raw = await fs.readFile(this.config.paths.statusFile, "utf8");
      const parsedJson: unknown = JSON.parse(raw);
      const status = parseBridgeStatus(parsedJson);
      const { ageMs, fresh } = heartbeatAge(
        status.updatedAtEpochMs,
        this.config.statusStaleMs,
      );
      const connected = fresh && status.state === "running";

      const base = {
        connected,
        fresh,
        ageMs,
        status,
        ipcDirectory: this.config.paths.directory,
      };

      if (connected) {
        return base;
      }

      return {
        ...base,
        reason: fresh
          ? `SynthV bridge reports state ${JSON.stringify(status.state)}.`
          : `SynthV bridge heartbeat is stale (${ageMs} ms old).`,
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Windows may momentarily expose a missing destination while replacing a file.
      if (code === "ENOENT" && retryMissing) {
        await delay(this.config.pollIntervalMs);
        return this.readHeartbeat(false);
      }
      return {
        connected: false,
        fresh: false,
        ageMs: null,
        status: null,
        ipcDirectory: this.config.paths.directory,
        ...(code === "ENOENT" ? {} : {
          errorCode: error instanceof ProtocolValidationError ? error.code : "BRIDGE_UNAVAILABLE",
        }),
        reason:
          code === "ENOENT"
            ? "No bridge heartbeat was found. Run SynthVAgentBridge.lua inside Synthesizer V Studio."
            : "Bridge heartbeat is unreadable.",
      };
    }
  }

  public requestBudget(): IpcBudget {
    return new IpcBudget(this.config.timeoutMs);
  }

  public send<T = unknown>(
    action: BridgeAction,
    payload: Record<string, unknown> = {},
  ): Promise<T> {
    const probe = runTransitionProbe(this.paths, action, async () => {
      // The normal queue may already be waiting for our transition lock.
      const budget = this.requestBudget();
      const snapshot = await this.getStatus();
      const token = snapshot.status?.sessionToken;
      if (snapshot.errorCode) throw new BridgeError("Invalid bridge heartbeat.", snapshot.errorCode);
      if (!snapshot.connected || !token?.trim()) {
        throw new BridgeError("SynthV has no active session.", "BRIDGE_NOT_CONNECTED");
      }
      return this.sendSerial<T>("get_project_info", payload, budget, token, { transitionProbe: true });
    });
    if (probe) return probe;
    payload = commandPayload(payload);
    const budget = this.requestBudget();
    const queuedAtMs = Date.now();
    // Standalone file clients have no facade observation. Capture their
    // heartbeat now, not after a previous request has left the queue.
    const initial = budget.session && action !== "reload_bridge" ? undefined : this.getStatus();
    traceStage("ipcQueued", { action });
    return this.serialExecutor.run(budget, async () => {
      traceStage("ipcDequeued", { action, durationMs: Date.now() - queuedAtMs });
      const snapshot = await initial;
      const token = budget.session?.token ?? snapshot?.status?.sessionToken;
      if (snapshot?.errorCode) throw new BridgeError("Invalid bridge heartbeat.", snapshot.errorCode);
      if (snapshot?.status && (!snapshot.connected || !token)) {
        throw new BridgeError("SynthV has no active session.", "BRIDGE_NOT_CONNECTED");
      }
      // An explicit reload is acknowledged by the OLD executor. Bind that one
      // empty request to its observed build and session, never a caller-supplied ID.
      if (action === "reload_bridge") {
        const build = snapshot?.status?.executorBuildId;
        if (!build || !token || !snapshot?.connected)
          throw new BridgeError("A live v3 executor is required to reload.", "BRIDGE_NOT_CONNECTED");
        if (Object.keys(payload).length)
          throw new BridgeError("Reload takes no arguments.", "INVALID_ARGUMENT");
        return this.sendSerial<T>(action, {}, budget, token, { expectedBuild: build });
      }
      return this.sendSerial<T>(action, payload, budget, token);
    });
  }

  private async checkSession(budget: IpcBudget, token: string | undefined, expectedBuild: string = EXECUTOR_BUILD_ID): Promise<void> {
    budget.check();
    if (!budget.session && !token) return;
    const snapshot = await this.getStatus();
    if (!snapshot.connected || !token || snapshot.status?.sessionToken !== token) {
      budget.session?.invalidate?.();
      if (snapshot.errorCode) throw new BridgeError("Invalid bridge heartbeat.", snapshot.errorCode);
      if (token) throw sessionChangedError();
      throw new BridgeError("SynthV has no active session.", "BRIDGE_NOT_CONNECTED");
    }
    if (snapshot.status.executorBuildId !== expectedBuild) {
      throw new BridgeError("The active executor build changed.", "BUILD_MISMATCH", {
        requiredAction: "reinstall_or_reload_bridge",
      });
    }
    budget.check();
  }

  private async sendSerial<T>(
    action: BridgeAction,
    payload: Record<string, unknown>,
    budget: IpcBudget,
    token: string | undefined,
    options: { expectedBuild?: string; transitionProbe?: true } = {},
  ): Promise<T> {
    const expectedBuild = options.expectedBuild ?? EXECUTOR_BUILD_ID;
    const category = optionalCommandPolicy(action)?.category;
    const write = payload._preview !== true &&
      (category === "edit" || category === "delete" || category === "transaction");
    // Standalone probes can run without a heartbeat. A project write must
    // always be pinned to a session and have a receipt before publication.
    if (write && !token?.trim()) {
      throw new BridgeError("SynthV has no active session.", "BRIDGE_NOT_CONNECTED");
    }
    const envelope = {
      v: PROTOCOL_VERSION,
      id: randomBytes(12).toString("base64url"),
      t: currentTraceId() ?? `tr_${randomBytes(12).toString("base64url")}`,
      b: expectedBuild,
      a: action,
      p: { ...payload, _expectedSessionToken: token },
    };
    const request = parseBridgeRequest(envelope);
    const { requestId } = request;
    const { directory, requestFile, processingFile } = this.paths;
    await fs.mkdir(directory, { recursive: true });
    const lockStart = Date.now();
    const release = options.transitionProbe ? undefined
      : await acquireChannelLock(this.config, requestId, budget);

    try {
      traceStage("ipcLocked", { action, durationMs: Date.now() - lockStart });
      await this.checkSession(budget, token, expectedBuild);
      const receipts = token ? new IpcReceipts(directory, token) : undefined;
      await this.prepareChannel(options.transitionProbe ? undefined : token, receipts);
      const writer = write ? receipts : undefined;
      const raw = JSON.stringify(envelope) + "\n";
      // Persist correlation before Lua can claim the request, even if we exit.
      await writer?.reserve(request);
      try {
        await this.publish(requestFile, raw, budget, token, expectedBuild);
      } catch (error) {
        await writer?.interrupt(request, "withdrawn").catch(() => undefined);
        throw error;
      }
      traceStage("ipcPublished", { action, requestBytes: Buffer.byteLength(raw) });
      try {
        return await this.waitForResponse<T>(request, budget, receipts, write);
      } catch (error) {
        if (error instanceof BridgeRemoteError) throw error;
        // Only a successful unlink proves we won the race with Lua's rename.
        const withdrawn = await this.removeOwnEnvelope(requestFile, request).catch(() => false);
        const state = withdrawn ? "withdrawn"
          : await this.ownsEnvelope(processingFile, request).catch(() => false)
            ? "claimed" : "published";
        // A storage failure must not mask the original uncertain delivery.
        await writer?.interrupt(request, state).catch(() => undefined);
        const details = {
          action, traceId: request.traceId, delivery: state, outcomeUnknown: write && !withdrawn,
          failurePhase: state === "claimed" ? "ipcClaimed" : "ipcPublished",
        };
        if (error instanceof BridgeTimeoutError) throw new BridgeTimeoutError(error.message, details);
        if (error instanceof BridgeError) throw new BridgeError(error.message, error.code, details);
        throw new BridgeUnavailableError("Unable to read the SynthV response.", details);
      }
    } finally {
      await release?.().catch(() => undefined);
    }
  }

  private async prepareChannel(token: string | undefined, receipts?: IpcReceipts): Promise<void> {
    const { requestFile, processingFile, responseFile } = this.paths;
    for (const file of [requestFile, processingFile]) {
      const ageMs = await fileAgeMs(file);
      if (ageMs === null) continue;
      // An old timestamp alone cannot distinguish a stalled editor from a
      // dead one. Never reclaim an operation owned by this live session.
      if (token && ageMs > this.config.staleRequestMs) {
        const old = await this.readEnvelope(file);
        if (old?.expectedSessionToken && old.expectedSessionToken !== token &&
            await this.removeOwnEnvelope(file, old)) continue;
      }
      throw new BridgeBusyError("The SynthV channel is still in use.", { ageMs });
    }
    await receipts?.recordFailure();
    try {
      const raw = await fs.readFile(responseFile, "utf8");
      if (!receipts) throw new BridgeUnavailableError("Cannot archive a reply without a session.");
      await receipts.recordResponse(parseBridgeResponse(JSON.parse(raw)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      if (!(error instanceof SyntaxError || error instanceof ProtocolValidationError)) throw error;
    }
    await removeIfExists(responseFile);
  }

  private async publish(
    destination: string,
    raw: string,
    budget: IpcBudget,
    token: string | undefined,
    expectedBuild: string,
  ): Promise<void> {
    const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;
    try {
      const handle = await fs.open(temporary, "wx");
      try {
        await handle.writeFile(raw, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await this.checkSession(budget, token, expectedBuild);
      budget.check();
      await fs.rename(temporary, destination);
    } catch (error) {
      await removeIfExists(temporary).catch(() => undefined);
      if (error instanceof BridgeError) throw error;
      throw new BridgeUnavailableError("Unable to publish an IPC request.");
    }
  }

  private async waitForResponse<T>(
    request: BridgeRequest,
    budget: IpcBudget,
    receipts: IpcReceipts | undefined,
    write: boolean,
  ): Promise<T> {
    const { processingFile, responseFile } = this.paths;
    for (;;) {
      budget.check();
      let raw: string;
      try {
        raw = await fs.readFile(responseFile, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        await budget.wait(this.config.pollIntervalMs);
        continue;
      }
      let response;
      try {
        response = parseBridgeResponse(JSON.parse(raw));
      } catch (error) {
        if (error instanceof ProtocolValidationError && error.code === "PROTOCOL_MISMATCH") throw error;
        throw new BridgeProtocolError("SynthV bridge returned an invalid response.");
      }
      if (response.requestId !== request.requestId) {
        // Do not unlink an unrelated response: Lua could replace it between
        // the read and unlink. A fresh response supersedes it atomically.
        await receipts?.recordResponse(response);
        await budget.wait(this.config.pollIntervalMs);
        continue;
      }
      if (response.traceId !== request.traceId) {
        throw new BridgeProtocolError("SynthV bridge returned a mismatched trace identifier.");
      }
      if (response.executorBuildId !== request.expectedExecutorBuildId) {
        throw new BridgeProtocolError("SynthV executor build does not match the MCP server build.");
      }
      if (write) await receipts?.recordResponse(response);
      for (const stage of response.telemetry?.stages ?? []) {
        traceStage(`lua${stage.stage[0]?.toUpperCase() ?? ""}${stage.stage.slice(1)}`, {
          action: request.action,
          durationMs: stage.durationMs,
        });
      }
      if (response.telemetry) {
        traceStage("luaCompleted", { action: request.action, luaTotalMs: response.telemetry.totalMs });
      }
      traceStage("ipcResponded", { action: request.action, responseBytes: Buffer.byteLength(raw) });

      await removeIfExists(responseFile);
      await this.removeOwnEnvelope(processingFile, request);
      if (!response.ok) {
        if (response.error.code === "SYNTHV_SESSION_CHANGED") budget.session?.invalidate?.();
        throw new BridgeRemoteError(response.error.code, response.error.message, response.error.details);
      }
      if (request.action !== "reload_bridge") {
        await this.checkSession(budget, request.expectedSessionToken);
      }
      return response.result as T;
    }
  }

  private async readEnvelope(filePath: string): Promise<BridgeRequest | undefined> {
    try {
      const parsed = safeParseBridgeRequest(JSON.parse(await fs.readFile(filePath, "utf8")));
      return parsed.success ? parsed.data : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  private async ownsEnvelope(filePath: string, request: BridgeRequest): Promise<boolean> {
    const actual = await this.readEnvelope(filePath);
    return actual?.requestId === request.requestId &&
      actual.traceId === request.traceId &&
      actual.expectedSessionToken === request.expectedSessionToken;
  }

  private async removeOwnEnvelope(filePath: string, request: BridgeRequest): Promise<boolean> {
    return await this.ownsEnvelope(filePath, request) && removeIfExists(filePath);
  }
}
