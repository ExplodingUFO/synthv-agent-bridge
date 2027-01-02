import { z } from "zod";
import { BridgeError } from "./errors.js";
import type { V3ContextEntry } from "./v3-context-store.js";
import type { ActionToolDefinitions } from "./action-registry.js";
import { describeV3CapabilityStability } from "./v3-capability-stability.js";
import {
  contextRolesForAction,
  optionalCommandPolicy,
} from "./v3-command-policy.js";

const index = z.number().int().positive();
const policySchema = z.strictObject({
  actions: z.array(z.string().min(1)).optional(),
  maxWrites: z.number().int().nonnegative().optional(),
  writeDurationMs: z
    .number()
    .int()
    .positive()
    .max(2 ** 31 - 1)
    .optional(),
  writeTargets: z
    .array(
      z.strictObject({
        trackIndex: index,
        groupIndex: index.optional(),
      }),
    )
    .optional(),
});

export type AccessPolicy = z.infer<typeof policySchema>;

export function parseAccessPolicy(raw?: string): AccessPolicy | undefined {
  if (!raw?.trim()) return undefined;
  try {
    return policySchema.parse(JSON.parse(raw));
  } catch {
    throw new Error(
      "Invalid SYNTHV_AGENT_BRIDGE_POLICY. Expected a JSON object with actions, maxWrites, writeDurationMs or writeTargets.",
    );
  }
}

function denied(message: string): never {
  throw new BridgeError(message, "ACCESS_DENIED", { failurePhase: "guarded" });
}

type Args = Record<string, unknown>;

/** Only the launching client sets this ceiling. Incoming requests can narrow it. */
export class SessionAccess {
  private readonly allowed?: Set<string>;
  private readonly cancelled = new AbortController();
  private readonly expiresAt?: number;
  private readonly boundTargets = new Map<string, string>();
  private remaining: number | undefined;
  private readonly reservations = new Map<symbol, number>();
  private readonly canWrite: boolean;
  readonly signal: AbortSignal;

  constructor(
    definitions: ActionToolDefinitions,
    private readonly policy?: AccessPolicy,
  ) {
    if (policy?.actions) {
      this.allowed = new Set(policy.actions);
      for (const name of this.allowed) {
        if (!definitions.has(name))
          throw new Error("Unknown action in SYNTHV_AGENT_BRIDGE_POLICY");
      }
    }
    this.canWrite =
      (!policy?.writeTargets || policy.writeTargets.length > 0) &&
      [...definitions.keys()].some((name) => {
        const category = optionalCommandPolicy(name)?.category;
        return (
          this.allows(name) &&
          (category === "edit" || category === "delete") &&
          describeV3CapabilityStability(name)?.availability !==
            "experimentalDisabled"
        );
      });
    this.remaining = policy?.maxWrites;
    const duration = policy?.writeDurationMs;
    if (duration) this.expiresAt = Date.now() + duration;
    this.signal = duration
      ? AbortSignal.any([this.cancelled.signal, AbortSignal.timeout(duration)])
      : this.cancelled.signal;
  }

  allows(name: string): boolean {
    return this.allowed?.has(name) ?? true;
  }

  check(name: string) {
    if (!this.allows(name))
      denied("This action is outside the local client's policy.");
  }

  stopWrites() {
    this.cancelled.abort();
    this.boundTargets.clear();
  }

  sessionChanged() {
    if (this.policy) this.stopWrites();
  }

  private get active() {
    return (
      this.canWrite &&
      !this.signal.aborted &&
      (this.expiresAt === undefined || Date.now() < this.expiresAt)
    );
  }

  get writesAllowed() {
    return this.active && this.remaining !== 0;
  }

  /** Reserve the complete audition before its first side effect. A reservation
   * never overrides a stop, expiry, action restriction or target guard. */
  reserveWrites(count: number) {
    if (
      !this.active ||
      !Number.isSafeInteger(count) ||
      count < 1 ||
      (this.remaining !== undefined && count > this.remaining)
    )
      denied("Insufficient budget for the audition and its recovery.");
    if (this.remaining !== undefined) this.remaining -= count;
    const token = Symbol();
    this.reservations.set(token, count);
    return {
      token,
      remaining: () => this.reservations.get(token) ?? 0,
      release: () => {
        const unused = this.reservations.get(token) ?? 0;
        this.reservations.delete(token);
        if (this.remaining !== undefined) this.remaining += unused;
      },
    };
  }

  describe() {
    return {
      writesAllowed: this.writesAllowed,
      stopped: this.signal.aborted,
      ...(this.allowed ? { actions: [...this.allowed] } : {}),
      ...(this.policy?.writeTargets
        ? { writeTargets: this.policy.writeTargets }
        : {}),
      ...(this.remaining === undefined
        ? {}
        : { remainingWrites: this.remaining }),
      ...(this.expiresAt ? { writesExpireAtMs: this.expiresAt } : {}),
    };
  }

  private checkTarget(action: string, args: Args, context?: V3ContextEntry) {
    const targets = this.policy?.writeTargets;
    if (!targets) return;
    // Match the resolved destination, never untrusted positional arguments alone.
    const target = targets.find(
      (item) =>
        item.trackIndex === context?.trackIndex &&
        item.groupIndex === context.groupIndex,
    );
    const identity = context?.groupUuid ?? context?.trackFingerprint;
    if (
      !target ||
      !identity ||
      args.trackIndex !== target.trackIndex ||
      args.groupIndex !== target.groupIndex ||
      args.sharedGroupPolicy === "allowAllReferences" ||
      contextRolesForAction(action) ||
      optionalCommandPolicy(action)?.cloneIntents
    ) {
      denied(
        "This write requires a single matching local target and a fresh Context.",
      );
    }
    const key = JSON.stringify([target.trackIndex, target.groupIndex]);
    const bound = this.boundTargets.get(key);
    if (bound && identity !== bound)
      denied("The object at the configured position has changed.");
    this.boundTargets.set(key, identity);
  }

  async write<T extends Args>(
    action: string,
    args: Args,
    context: V3ContextEntry | undefined,
    execute: () => Promise<T>,
    reservation?: symbol,
  ): Promise<T> {
    this.check(action);
    const available = reservation
      ? (this.reservations.get(reservation) ?? 0)
      : this.remaining;
    if (!this.active || available === 0)
      denied("Writes have stopped, expired or reached the local budget.");
    this.checkTarget(action, args, context);
    // Reserve synchronously so concurrent callers cannot spend the same slot.
    if (reservation) this.reservations.set(reservation, available! - 1);
    else if (this.remaining !== undefined) this.remaining--;
    let spent = true;
    try {
      const result = await execute();
      spent = result.outcome !== "alreadySatisfied";
      return result;
    } catch (error) {
      if (error instanceof BridgeError) {
        const details = error.details as Args | undefined;
        spent =
          details?.undoRequired === true ||
          details?.partialWritePossible === true ||
          details?.outcomeUnknown === true;
      }
      throw error;
    } finally {
      if (!spent && this.remaining !== undefined) this.remaining++;
    }
  }
}
