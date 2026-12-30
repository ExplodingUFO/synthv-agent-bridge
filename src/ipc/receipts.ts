import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import { EXECUTOR_BUILD_ID } from "../build-info.js";
import { readVerifiedEffect } from "../command-effect.js";
import { PROTOCOL_VERSION, SERVER_NAME } from "../config.js";
import { BridgeUnavailableError } from "../errors.js";
import {
  BRIDGE_ACTIONS,
  parseBridgeResponse,
  type BridgeRequest,
  type BridgeResponse,
} from "../protocol.js";

const capacity = 100;
const requestId = z.string().regex(/^[\w-]{16}$/u);
const traceId = z.string().regex(/^tr_[\w-]{16}$/u);
const failureMarker = z.object({
  v: z.literal(PROTOCOL_VERSION),
  id: requestId,
  t: traceId,
  b: z.literal(EXECUTOR_BUILD_ID),
  undoRequired: z.boolean(),
});

// Decode disk data through the same small vocabulary we expose. No arbitrary
// strings (including error messages and verification labels) survive a reload.
const evidence = z.union([
  z.object({
    state: z.enum(["pending", "published", "claimed"]),
    outcome: z.literal("unknown"),
  }),
  z.object({
    state: z.literal("withdrawn"),
    outcome: z.literal("notExecuted"),
  }),
  z
    .object({
      state: z.literal("completed"),
      outcome: z.enum(["changed", "alreadySatisfied"]),
      verified: z.literal(true),
      changedCount: z.int().nonnegative(),
      undoRecords: z.union([z.literal(0), z.literal(1)]),
      verificationScope: z.literal("takeCountAndTrackedIds").optional(),
      activationVerified: z.boolean().optional(),
    })
    .refine((value) =>
      value.changedCount === 0
        ? value.undoRecords === 0 && value.outcome === "alreadySatisfied"
        : value.undoRecords === 1 && value.outcome === "changed",
    ),
  z.object({
    state: z.literal("completed"),
    outcome: z.enum(["unknown", "partial", "failed"]),
    verified: z.literal(false).optional(),
    undoRequired: z.boolean().optional(),
    responsePublishFailed: z.literal(true).optional(),
  }),
]);
const snapshotHeader = z.object({
  scope: z.string().regex(/^[a-f0-9]{64}$/u),
});
const snapshot = snapshotHeader.extend({
  entries: z
    .array(
      z.object({
        requestId,
        traceId,
        action: z.enum(BRIDGE_ACTIONS),
        evidence,
      }),
    )
    .max(capacity),
});
type Evidence = z.infer<typeof evidence>;
type Entry = z.infer<typeof snapshot>["entries"][number];

function completion(response: BridgeResponse): Evidence {
  if (!response.ok) {
    const details = response.error.details as
      | Record<string, unknown>
      | undefined;
    const undoRequired = details?.undoRequired === true;
    return {
      state: "completed",
      outcome:
        undoRequired || details?.partialWritePossible === true
          ? "partial"
          : "failed",
      undoRequired,
    };
  }
  const effect = readVerifiedEffect(response.result);
  if (effect) {
    const { verificationScope, activationVerified } = effect;
    return {
      state: "completed",
      outcome: effect.outcome,
      verified: effect.verified,
      changedCount: effect.changedCount,
      undoRecords: effect.undoRecords,
      ...(activationVerified === undefined ? {} : { activationVerified }),
      ...(verificationScope === "takeCountAndTrackedIds"
        ? { verificationScope }
        : {}),
    };
  }
  const raw = response.result as Record<string, unknown> | null;
  return raw?.undoRecordCount === 1
    ? {
        state: "completed",
        outcome: "partial",
        verified: false,
        undoRequired: true,
      }
    : { state: "completed", outcome: "unknown", verified: false };
}

function pending(entry: Entry) {
  return (
    entry.evidence.state !== "completed" && entry.evidence.state !== "withdrawn"
  );
}

async function readSmallFile(file: string, limit: number) {
  try {
    const handle = await fs.open(file, "r");
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > limit) throw new Error();
      return await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new BridgeUnavailableError("Unable to read IPC receipt evidence.");
  }
}

// A Host crash can leave the last native boundary after the session is gone.
// This advisory record carries neither an outcome nor authority to retry.
const tuningBoundary = z.object({
  schemaVersion: z.literal(1),
  executorBuildId: z.literal(EXECUTOR_BUILD_ID),
  traceId,
  action: z.literal("apply_group_tuning"),
  checkpoint: z.string().regex(
    /^(?:preflight|undo|mutation|verification|automation\.[1-9]\d?\.(?:acquire|clear|add|verify))\.before$/u,
  ),
  updatedAtEpochMs: z.int().positive(),
});

export async function readTuningBoundary(directory: string, trace?: string) {
  try {
    const raw = await readSmallFile(
      join(directory, SERVER_NAME + ".crash-breadcrumb.json"),
      2048,
    );
    if (!raw) return;
    const marker = tuningBoundary.safeParse(JSON.parse(raw)).data;
    if (!marker || (trace !== undefined && marker.traceId !== trace)) return;
    return {
      action: marker.action,
      traceId: marker.traceId,
      checkpoint: marker.checkpoint,
      updatedAtEpochMs: marker.updatedAtEpochMs,
      outcome: "unknown",
    };
  } catch {
    // Diagnostic evidence is optional and can disappear during completion.
    return;
  }
}

function scopeFor(token: string) {
  return createHash("sha256")
    .update(EXECUTOR_BUILD_ID)
    .update("\0")
    .update(token)
    .digest("hex");
}

async function load(file: string, scope: string): Promise<Entry[]> {
  const raw = await readSmallFile(file, 64 * 1024);
  if (raw === undefined) return [];
  try {
    const data: unknown = JSON.parse(raw);
    // A different session/build may have used a different action vocabulary.
    if (snapshotHeader.parse(data).scope !== scope) return [];
    return snapshot.parse(data).entries;
  } catch {
    throw new BridgeUnavailableError("Invalid IPC receipt store.");
  }
}

async function readFailure(prefix: string) {
  const raw = await readSmallFile(prefix + ".response-failure.json", 1024);
  if (raw === undefined) return undefined;
  try {
    return failureMarker.safeParse(JSON.parse(raw)).data;
  } catch {
    return undefined;
  }
}

function match(entries: Entry[], id: string, trace: string) {
  return entries.find(
    (entry) =>
      entry.requestId === id && entry.traceId === trace && pending(entry),
  );
}

function applyFailure(entries: Entry[], marker: z.infer<typeof failureMarker>) {
  const entry = match(entries, marker.id, marker.t);
  if (!entry) return false;
  entry.evidence = {
    state: "completed",
    outcome: marker.undoRequired ? "partial" : "unknown",
    responsePublishFailed: true,
    ...(marker.undoRequired ? { undoRequired: true } : {}),
  };
  return true;
}

/** One instance per channel lock. Never cache a snapshot across lock releases.
 * Readers need no lock: replacement is atomic and the staging name is bounded. */
export class IpcReceipts {
  private readonly prefix: string;
  private readonly file: string;
  private readonly scope: string;
  private entries?: Entry[];

  constructor(directory: string, token: string) {
    this.prefix = join(directory, SERVER_NAME);
    this.file = this.prefix + ".receipts.json";
    this.scope = scopeFor(token);
  }

  private async read() {
    return (this.entries ??= await load(this.file, this.scope));
  }

  private async save(entries: Entry[]) {
    const temporary = this.file + ".tmp";
    try {
      // Reclaim a staging file left by a dead lock owner. Never follow it.
      const raw = JSON.stringify({ scope: this.scope, entries });
      const stage = () =>
        fs.writeFile(temporary, raw, { flag: "wx", mode: 0o600 });
      try {
        await stage();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        await fs.unlink(temporary);
        await stage();
      }
      await fs.rename(temporary, this.file);
    } catch {
      throw new BridgeUnavailableError(
        "Unable to persist IPC receipt evidence.",
      );
    }
  }

  async reserve(request: BridgeRequest) {
    if (
      !request.expectedSessionToken ||
      scopeFor(request.expectedSessionToken) !== this.scope ||
      request.expectedExecutorBuildId !== EXECUTOR_BUILD_ID
    ) {
      throw new BridgeUnavailableError("Mismatched IPC receipt identity.");
    }
    const entries = await this.read();
    // Several writes may share a facade trace. Only its latest request owns it.
    const index = entries.findIndex(
      (entry) => entry.traceId === request.traceId,
    );
    if (index >= 0) entries.splice(index, 1);
    if (entries.length >= capacity) entries.shift();
    entries.push({
      requestId: request.requestId,
      traceId: request.traceId,
      action: request.action,
      evidence: { state: "pending", outcome: "unknown" },
    });
    await this.save(entries);
  }

  async interrupt(
    request: BridgeRequest,
    state: "withdrawn" | "claimed" | "published",
  ) {
    const entries = await this.read();
    const entry = match(entries, request.requestId, request.traceId);
    if (!entry) return;
    entry.evidence =
      state === "withdrawn"
        ? { state, outcome: "notExecuted" }
        : { state, outcome: "unknown" };
    await this.save(entries);
  }

  async recordResponse(response: BridgeResponse) {
    if (response.executorBuildId !== EXECUTOR_BUILD_ID) return;
    const entries = await this.read();
    const entry = match(entries, response.requestId, response.traceId);
    if (!entry) return;
    entry.evidence = completion(response);
    await this.save(entries);
  }

  async recordFailure() {
    const marker = await readFailure(this.prefix);
    if (!marker) return;
    const entries = await this.read();
    if (!applyFailure(entries, marker)) return;
    await this.save(entries);
    // Still holding the channel lock. No handler can replace the marker
    // until publication of the next request.
    await fs.unlink(this.prefix + ".response-failure.json").catch(() => undefined);
  }
}

/** Read-only projection. A competing client persists evidence before unlinking
 * the response, so re-read the snapshot if the live slot was already replaced. */
export async function lookupIpcReceipt(
  trace: string,
  directory: unknown,
  token: string | undefined,
) {
  if (
    !token ||
    typeof directory !== "string" ||
    !traceId.safeParse(trace).success
  )
    return;
  const prefix = join(directory, SERVER_NAME);
  const file = prefix + ".receipts.json";
  const scope = scopeFor(token);
  const entries = await load(file, scope);
  let entry = entries.find((item) => item.traceId === trace);
  if (!entry) return;
  if (pending(entry)) {
    try {
      const raw = await fs.readFile(prefix + ".response.json", "utf8");
      const response = parseBridgeResponse(JSON.parse(raw));
      if (
        response.executorBuildId === EXECUTOR_BUILD_ID &&
        match(entries, response.requestId, response.traceId) === entry
      ) {
        entry.evidence = completion(response);
      }
    } catch {
      // Unrelated or unreadable replies cannot establish an outcome.
    }
    if (pending(entry)) {
      const marker = await readFailure(prefix);
      if (marker) applyFailure(entries, marker);
    }
    if (pending(entry)) {
      entry = (await load(file, scope)).find((item) => item.traceId === trace);
      if (!entry) return;
    }
  }
  return { traceId: trace, action: entry.action, ...entry.evidence };
}
