import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SessionAccess } from "../access-policy.js";
import type { PhraseRequest } from "../actions/phrase-trial.js";
import { withLease } from "../audio/render.js";
import { EXECUTOR_BUILD_ID } from "../build-info.js";
import { digest } from "../diction/phrase.js";
import { BridgeError, sessionChangedError } from "../errors.js";
import { pinIpcSession, runWithIpcRequest } from "../ipc/request-context.js";
import type { V3IncludeValue } from "../phrase-projection.js";
import type { JsonRecord } from "../records.js";
import type { V3ContextEntry } from "../v3-context-store.js";
import { failedOutcome } from "../v3-command-kernel.js";
import { isAcousticGoal } from "./acoustic-goals.js";
import type { Call } from "./contract.js";
import {
  targetRange,
  trialParameters,
  type PhraseState,
  type PhraseTrialPlan,
} from "./phrase-plan.js";
import { runPhraseTrial, TrialFailure } from "./phrase-trial.js";

interface Request {
  action: string;
  args: JsonRecord;
  contextId?: string;
}
export interface PhraseDriver {
  access: SessionAccess;
  context: V3ContextEntry;
  invalidated: AbortSignal;
  resolve(id: string): V3ContextEntry;
  status(): Promise<JsonRecord>;
  describe(id: string): Promise<JsonRecord>;
  query(
    input: Request & {
      contextMode?: "writeIntent";
      dense?: "never";
      fields?: string[];
      noteFields?: string[];
      include?: V3IncludeValue[];
    },
  ): Promise<JsonRecord>;
  edit(input: Request, preview: boolean, token?: symbol): Promise<JsonRecord>;
  local(
    input: Request,
    preview: boolean,
    signal: AbortSignal,
    token?: symbol,
  ): Promise<JsonRecord>;
}

function mismatch(): never {
  throw new BridgeError(
    "Refresh the complete phrase and edited curves.",
    "CONTEXT_SCOPE_MISMATCH",
  );
}

// One live preview per runtime generation. A caller-visible baseline digest
// alone cannot attest that the exact plan and Render panel were checked.
const previews = new WeakMap<AbortSignal, { id: string; binding: string }>();

// The engine refreshes its own guards between edits. Those reads may narrow
// the caller's authority, but must never silently authorize another target.
function checkScope(
  plan: PhraseTrialPlan,
  initial: V3ContextEntry,
  fresh: V3ContextEntry,
  state: PhraseState,
) {
  if (fresh.sessionToken !== initial.sessionToken) throw sessionChangedError();
  if (
    fresh.groupUuid !== initial.groupUuid ||
    fresh.trackIndex !== initial.trackIndex ||
    fresh.groupIndex !== initial.groupIndex ||
    fresh.sourceAction !== "get_phrase_context" ||
    (initial.referenceFingerprint &&
      initial.referenceFingerprint !== fresh.referenceFingerprint)
  )
    mismatch();
  for (let n = plan.firstNote; n <= plan.lastNote; n++) {
    const fingerprint = initial.noteFingerprints.get(n);
    if (!fingerprint || fingerprint !== fresh.noteFingerprints.get(n))
      mismatch();
  }
  const { rangeBegin, rangeEnd } = targetRange(plan, state.phrase);
  for (const key of trialParameters(plan.candidates)) {
    const fingerprint = initial.automationFingerprints.get(key);
    if (!fingerprint || fingerprint !== fresh.automationFingerprints.get(key))
      mismatch();
  }
  if (
    !initial.pitchControlsRead ||
    !initial.automationRanges?.some(
      ([a, b]) => a <= rangeBegin && b >= rangeEnd,
    )
  )
    mismatch();
}

export async function auditionPhrase(
  { plan, previewId, commit }: PhraseRequest,
  driver: PhraseDriver,
  preview: boolean,
  signal: AbortSignal,
  lock: string,
) {
  const { access, context, invalidated } = driver;
  const token = context.sessionToken;
  if (
    !token ||
    !context.groupUuid ||
    context.mode !== "writeIntent" ||
    context.sourceAction !== "get_phrase_context" ||
    context.targetKind !== "group" ||
    context.trackIndex !== plan.trackIndex ||
    context.groupIndex !== plan.groupIndex
  )
    mismatch();
  if (
    !preview &&
    !commit &&
    (!previewId || previews.get(invalidated)?.id !== previewId)
  )
    throw new BridgeError("Preview required.", "PHRASE_PREVIEW_REQUIRED");
  const reads = new Set([
    "get_project_info",
    "get_group_voice",
    "get_track_mixer",
    "get_phrase_context",
    "get_track_notes",
    "get_automation",
    "sample_automation",
    "get_note_retakes",
  ]);
  const commands = new Set(["apply_group_tuning"]);
  if (!commit) {
    commands.add("render_audio");
    commands.add("export_listening_test");
    reads.add("compare_vocal_performance");
    if (plan.feedback && isAcousticGoal(plan.feedback.metric))
      reads.add("analyze_vocal_acoustics");
    if (!preview && access.describe().writeTargets)
      throw new BridgeError(
        "Rendering cannot be scoped to a single target.",
        "ACCESS_DENIED",
      );
  }
  for (const action of [...reads, ...commands]) access.check(action);

  const count = plan.candidates.length;
  const writes = commit ? 1 : 1 + 3 * count + Math.ceil(count / 2);
  let reserved: ReturnType<SessionAccess["reserveWrites"]> | undefined;
  let effects = 0;
  let outstanding = false;
  let restored = false;
  const authorization = AbortSignal.any([access.signal, invalidated]);
  // Like the CLI, let an in-flight edit/export settle before observing a
  // caller cancellation. The engine can then attempt a guarded restoration.
  // An explicit stopWrites, expiry or session change always wins.
  const call: Call = async (tool, input) =>
    runWithIpcRequest(authorization, async () => {
      if (invalidated.aborted) throw sessionChangedError();
      pinIpcSession({ token, invalidated });
      if (tool === "sv_status") {
        const root = await driver.status();
        const host = root.status as JsonRecord | undefined;
        if (
          root.sessionReset ||
          host?.sessionToken !== token ||
          invalidated.aborted
        )
          throw sessionChangedError();
        if (host.executorBuildId !== EXECUTOR_BUILD_ID)
          throw new BridgeError("Executor changed.", "BUILD_MISMATCH");
        if (root.connected !== true || root.fresh !== true)
          throw new BridgeError(
            "A fresh executor is required.",
            "BRIDGE_NOT_CONNECTED",
          );
        const remaining = reserved?.remaining();
        return {
          ...root,
          coherence: {
            state: "matched",
            writesAllowed:
              !authorization.aborted &&
              (remaining === undefined ? access.writesAllowed : remaining > 0),
          },
          access: {
            ...access.describe(),
            ...(remaining === undefined ? {} : { remainingWrites: remaining }),
          },
        };
      }
      if (tool === "sv_describe")
        return driver.describe(String(input.contextId));
      const request = input as unknown as Request;
      const { action } = request;
      if (tool === "sv_query" && reads.has(action))
        return driver.query(request);
      const check = input.preview === true;
      if (
        tool !== "sv_command" ||
        !commands.has(action) ||
        (!check && !reserved)
      )
        throw new BridgeError("Unexpected phrase operation.", "ACCESS_DENIED");
      try {
        const result =
          action === "apply_group_tuning"
            ? await driver.edit(request, check, reserved?.token)
            : await driver.local(
                request,
                check,
                authorization,
                reserved?.token,
              );
        if (!check) {
          effects++;
          if (action === "apply_group_tuning") {
            outstanding = true;
            restored = false;
          }
        }
        // Private post-write guards are for the diction driver only.
        const { postNoteGuards: _, ...publicResult } = result;
        return publicResult;
      } catch (cause) {
        if (check || !(cause instanceof BridgeError)) throw cause;
        return failedOutcome(cause, "verified");
      }
    });
  const execute = async () => {
    if (!preview) reserved = access.reserveWrites(writes);
    try {
      const result = await runPhraseTrial(plan, call, {
        ...(commit
          ? ({ mode: "commit", ...commit, previewCommit: preview } as const)
          : ({ mode: preview ? "preview" : "trial" } as const)),
        signal: AbortSignal.any([signal, authorization]),
        confirmationDirectory: join(homedir(), ".synthv-phrase-confirmations"),
        verifyBaseline(id, state) {
          checkScope(plan, context, driver.resolve(id), state);
        },
        confirmPreview(baselineId, controls) {
          const proof = previews.get(invalidated);
          if (
            !proof ||
            proof.id !== previewId ||
            proof.binding !== digest({ plan, baselineId, controls })
          )
            throw new BridgeError(
              "Preview changed.",
              "PHRASE_PREVIEW_REQUIRED",
            );
          previews.delete(invalidated);
        },
        emit(event) {
          if (event.event === "restored") {
            outstanding = false;
            restored = true;
          }
        },
      });
      const { undoRecords, ...data } = result;
      let issued: string | undefined;
      if (preview && !commit) {
        issued = randomBytes(32).toString("hex");
        previews.set(invalidated, {
          id: issued,
          binding: digest({
            plan,
            baselineId: result.baselineId,
            controls: result.controls,
          }),
        });
      }
      return {
        ...data,
        action: "run_phrase_trial",
        verified: true,
        wrote: !preview,
        undoRecords:
          undoRecords.trial + undoRecords.restore + undoRecords.commit,
        undoBreakdown: undoRecords,
        ...(preview ? { wouldChange: true, projectChanged: false } : {}),
        ...(issued ? { previewId: issued } : {}),
        ...(result.outcome === "restored"
          ? { restored: true, projectChanged: false }
          : {}),
        ...(result.outcome === "committed" ? { projectChanged: true } : {}),
      };
    } catch (cause) {
      if (!effects && !(cause instanceof TrialFailure)) throw cause;
      const report = cause instanceof TrialFailure ? cause.report : {};
      const unknown =
        report.outcomeUnknown === true || report.undoRequired === null;
      const reason = cause instanceof TrialFailure ? cause.cause : cause;
      throw new BridgeError(
        "Inspect the trial before retrying.",
        invalidated.aborted ? "SYNTHV_SESSION_CHANGED" : "PHRASE_TRIAL_FAILED",
        {
          outcomeUnknown: unknown,
          partialWritePossible: effects > 0 || report.wrote === true,
          undoRequired:
            (!unknown && outstanding) || report.undoRequired === true,
          restored: restored && !unknown,
          stage: outstanding
            ? "probeConfirmed"
            : restored
              ? "restored"
              : "probe",
          ...(reason instanceof BridgeError ? { cause: reason.code } : {}),
          residual: unknown
            ? "unknown"
            : outstanding
              ? "probeNotRestored"
              : "none",
        },
      );
    } finally {
      reserved?.release();
    }
  };
  return preview ? execute() : withLease(lock, execute);
}
