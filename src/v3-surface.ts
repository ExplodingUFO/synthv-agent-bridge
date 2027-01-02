import { createHash } from "node:crypto";
import { type JsonRecord, asRecord, optionalString } from "./records.js";
import { addNestedContexts } from "./context-capture.js";
import {
  expandContext,
  expandTransactionContexts,
} from "./context-expansion.js";
import {
  normalizePhraseReadInclude,
  type V3IncludeValue,
} from "./phrase-projection.js";
import type { SessionAccess } from "./access-policy.js";
import { previewCommand, previewResult } from "./command-preview.js";
import { countOnly, fitListWindow } from "./query-window.js";
import {
  assertActionCategory,
  catalog,
  describeActionTool,
  publicActionDefinition,
} from "./action-catalog.js";
import type { ActionToolDefinitions } from "./action-registry.js";
import { BridgeError, BridgeProtocolError } from "./errors.js";
import type { GuardTokenStore } from "./guard-token-store.js";
import { pinIpcSession } from "./ipc/request-context.js";
import { V3ContextStore, type V3ContextMode } from "./v3-context-store.js";

import { commandOutcome, traceStage } from "./v3-command-kernel.js";
import { isProjectStateQuery, optionalCommandPolicy } from "./v3-command-policy.js";
import { validateActionInput } from "./v3-input.js";
import { assertV3CapabilityEnabled } from "./v3-capability-stability.js";
import {
  enforceQueryResponseBudget,
  prepareQueryArguments,
  projectQueryResult,
  stripDiagnostics,
  snapshotQueryProjectionSource,
} from "./v3-query-projector.js";

const STATUS_OPERATIONS = {
  bridge: "bridge_status",
  host: "get_host_info",
  ping: "ping",
  reload: "reload_bridge",
} as const;

async function invokeActionTool(
  definitions: ActionToolDefinitions,
  action: string,
  args: JsonRecord,
): Promise<JsonRecord> {
  const tool = definitions.get(action);
  if (tool === undefined) {
    throw new BridgeProtocolError(`Unknown SynthV action: ${action}`);
  }
  return asRecord(await tool.invoke(args), "result");
}

function minimalWriteResult(
  action: string,
  value: unknown,
  contexts: V3ContextStore,
  guardTokens: GuardTokenStore,
  sessionToken: string | undefined,
): JsonRecord {
  const root = asRecord(value, "result");
  const receipt = commandOutcome(action, root);
  addNestedContexts(
    action,
    root,
    contexts,
    guardTokens,
    "writeIntent",
    sessionToken,
  );
  if (typeof root.contextId === "string") receipt.contextId = root.contextId;
  return receipt;
}

export interface V3SessionChange {
  readonly previousSessionToken: string;
  readonly currentSessionToken: string | undefined;
}

export class V3SessionTracker {
  private sessionToken: string | undefined;
  private generation = new AbortController();

  public get invalidated(): AbortSignal {
    return this.generation.signal;
  }

  public invalidate(): void {
    this.generation.abort();
    this.generation = new AbortController();
  }

  public observe(
    sessionToken: string | undefined,
  ): V3SessionChange | undefined {
    sessionToken = sessionToken || undefined;
    if (this.sessionToken === undefined) {
      this.sessionToken = sessionToken;
      return undefined;
    }
    if (this.sessionToken === sessionToken) {
      return undefined;
    }
    const change = {
      previousSessionToken: this.sessionToken,
      currentSessionToken: sessionToken,
    };
    this.sessionToken = sessionToken;
    this.invalidate();
    return change;
  }
}

export async function waitForSessionTokenChange(
  getSessionToken: () => Promise<string | undefined>,
  previousSessionToken: string,
  timeoutMs = 5_000,
  pollIntervalMs = 25,
): Promise<string | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const currentSessionToken = await getSessionToken();
    if (
      currentSessionToken !== undefined &&
      currentSessionToken.length > 0 &&
      currentSessionToken !== previousSessionToken
    ) {
      return currentSessionToken;
    }
    if (Date.now() >= deadline) {
      return undefined;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, pollIntervalMs);
    });
  }
}

interface ActionRequest {
  action: string;
  args: JsonRecord;
  contextId?: string | undefined;
}

interface QueryRequest extends ActionRequest {
  contextMode: V3ContextMode;
  include?: readonly V3IncludeValue[] | undefined;
  fields?: readonly string[] | undefined;
  noteFields?: readonly string[] | undefined;
  dense: "auto" | "never" | "always";
  debug: boolean;
}

export function createV3Runtime(
  definitions: ActionToolDefinitions,
  guardTokens: GuardTokenStore,
  access: SessionAccess,
  getSessionToken?: () => Promise<string | undefined>,
) {
  const contexts = new V3ContextStore();
  const sessionTracker = new V3SessionTracker();
  const observeSessionToken = (
    sessionToken: string | undefined,
  ): V3SessionChange | undefined => {
    const change = sessionTracker.observe(sessionToken);
    if (change !== undefined) {
      access.sessionChanged();
      contexts.clear();
      guardTokens.clear();
    }
    return change;
  };
  // Native project changes can retain the Bridge token. Revoke outstanding
  // reads as well as stored capabilities, even if the driver threw.
  async function refreshProjectSession(force: boolean) {
    if (force) {
      sessionTracker.invalidate();
      contexts.clear();
      guardTokens.clear();
    }
    const generation = sessionTracker.invalidated;
    let token: string | undefined;
    try {
      token = await getSessionToken?.();
    } catch {
      // An unavailable heartbeat must not hide the original driver result.
      token = undefined;
    }
    if (!generation.aborted) return observeSessionToken(token);
  }

  const observeSession = async (write = false) => {
    const token = await getSessionToken?.();
    const sessionChange = observeSessionToken(token);
    const invalidated = sessionTracker.invalidated;
    if (getSessionToken) {
      pinIpcSession({
        token,
        invalidated,
        invalidate: () => {
          if (!invalidated.aborted) observeSessionToken(undefined);
        },
      });
    }
    // Never relabel a late reply with the session observed after its arrival.
    const verifiedSession = (current: string | undefined) => {
      if (!invalidated.aborted) observeSessionToken(current);
      if (invalidated.aborted || current !== token) {
        throw new BridgeError(
          "SynthV changed sessions before the result could be used.",
          "SYNTHV_SESSION_CHANGED",
          {
            cachesCleared: true,
            requiredAction: "read_target_again",
            ...(write ? { outcomeUnknown: true } : {}),
          },
        );
      }
      return token;
    };
    return { sessionChange, verifiedSession };
  };
  const sessionChangedError = (change: V3SessionChange): BridgeError =>
    new BridgeError(
      "SynthV was restarted or the Bridge was reloaded. Cached contexts and Guard Tokens were cleared; read the target again before writing.",
      "SYNTHV_SESSION_CHANGED",
      {
        ...change,
        cachesCleared: true,
        requiredAction: "read_target_again",
      },
    );
  const sessionResetResult = (change: V3SessionChange): JsonRecord => ({
    code: "SYNTHV_SESSION_CHANGED",
    message:
      "SynthV session changed. Cached contexts and Guard Tokens were cleared.",
    ...change,
    cachesCleared: true,
  });

  async function status(operation: keyof typeof STATUS_OPERATIONS) {
    if (operation === "reload") access.check(STATUS_OPERATIONS[operation]);
    const reloadPreviousSessionToken =
      operation === "reload" && getSessionToken !== undefined
        ? await getSessionToken()
        : undefined;
    if (reloadPreviousSessionToken !== undefined) {
      observeSessionToken(reloadPreviousSessionToken);
      pinIpcSession({ token: reloadPreviousSessionToken });
    }
    const result = await invokeActionTool(
      definitions,
      STATUS_OPERATIONS[operation],
      {},
    );
    if (operation === "bridge") {
      const root = result;
      const status = root.status as JsonRecord | null;
      const change = observeSessionToken(
        root.connected === true
          ? optionalString(status?.sessionToken)
          : undefined,
      );
      if (change) return { ...root, sessionReset: sessionResetResult(change) };
    }
    if (
      operation !== "reload" ||
      getSessionToken === undefined ||
      reloadPreviousSessionToken === undefined
    ) {
      return result;
    }
    const currentSessionToken = await waitForSessionTokenChange(
      getSessionToken,
      reloadPreviousSessionToken,
    );
    if (currentSessionToken === undefined) {
      return result;
    }
    const change = observeSessionToken(currentSessionToken);
    const root = result;
    root.previousSessionToken = reloadPreviousSessionToken;
    root.sessionToken = currentSessionToken;
    root.cachesCleared = change !== undefined;
    root.sessionChangeObserved = true;

    return root;
  }

  async function describe(action?: string, contextId?: string) {
    const response: JsonRecord = {};
    if (action) {
      const tool = publicActionDefinition(definitions, action);
      response.actions = [
        {
          ...describeActionTool(action, tool),
          allowedByClient: access.allows(action),
        },
      ];
    }
    if (contextId) {
      const { sessionChange } = await observeSession();
      if (sessionChange) throw sessionChangedError(sessionChange);
      const entry = contexts.resolve(contextId);
      // Stable only within this session. Useful to detect a substituted track
      // or group between trial reads. This digest never authorizes a write.
      const identity = entry.groupUuid ?? entry.trackFingerprint;
      const targetId =
        identity && entry.sessionToken
          ? createHash("sha256")
              .update(
                JSON.stringify([
                  entry.sessionToken,
                  entry.targetKind,
                  entry.trackIndex,
                  entry.groupIndex,
                  identity,
                ]),
              )
              .digest("hex")
          : undefined;
      response.context = {
        ...(targetId ? { targetId } : {}),
        mode: entry.mode,
        source: entry.sourceAction,
        kind: entry.targetKind,
        trackIndex: entry.trackIndex,
        groupIndex: entry.groupIndex,
        libraryIndex: entry.libraryIndex,
        referenceCount: entry.referenceCount,
        notes: entry.noteFingerprints.size,
        pitchControls: entry.pitchControlFingerprints.size,
        parameters: [...entry.automationFingerprints.keys()],
        ranges: entry.automationRanges,
        sampledPositions: entry.sampledPositions?.size,
      };
    }
    if (!action && !contextId)
      return { ...catalog(definitions), access: access.describe() };
    return response;
  }

  async function query(input: QueryRequest, signal?: AbortSignal) {
    assertActionCategory(definitions, input.action, "read");
    access.check(input.action);
    validateActionInput(definitions.get(input.action), input.action, input.args);
    if (isProjectStateQuery(input.action)) {
      if (input.contextId !== undefined)
        throw new BridgeError("Project state has no Context.", "CONTEXT_SCOPE_MISMATCH");
      // Readiness may span a restart. Do not pin the old IPC session or
      // mint a Context from a read that can cross session boundaries.
      const definition = publicActionDefinition(definitions, input.action);
      let root: JsonRecord;
      let change: V3SessionChange | undefined;
      try {
        root = asRecord(await definition.invoke(input.args, {
          preview: true, signal: signal ?? new AbortController().signal,
        }), "result");
      } finally {
        change = await refreshProjectSession(false);
      }
      if (change) root.sessionReset = sessionResetResult(change);
      const projected = projectQueryResult(input.action, root, {
        ...(input.fields ? { fields: input.fields } : {}),
        debug: input.debug,
        dense: input.dense,
        explicitlyScoped: false,
      });
      enforceQueryResponseBudget(input.action, projected);
      return projected.publicProjection;
    }
    const { sessionChange, verifiedSession } = await observeSession();
    if (sessionChange !== undefined && input.contextId !== undefined) {
      throw sessionChangedError(sessionChange);
    }
    const includeWasExplicit =
      input.action === "get_phrase_context" &&
      (input.include !== undefined ||
        Object.prototype.hasOwnProperty.call(input.args, "include"));
    const rawArgs = { ...input.args };
    const include =
      input.action === "get_phrase_context"
        ? normalizePhraseReadInclude(input.include, rawArgs)
        : input.include;
    if (countOnly(input.action, input.fields)) rawArgs.countOnly = true;
    const prepared = prepareQueryArguments(input.action, rawArgs);
    let args = expandContext(
      input.action,
      prepared.args,
      input.contextId,
      contexts,
    );
    if (input.action === "get_phrase_context") {
      args = {
        ...args,
        include,
        automationParameters:
          include?.includes("automation") ||
          include?.includes("automationDefinitions")
            ? args.automationParameters
            : [],
        recommendationLimit: include?.includes("recommendations")
          ? args.recommendationLimit
          : 0,
        pitchAnalysisFrames: include?.includes("pitchAnalysis")
          ? args.pitchAnalysisFrames
          : 0,
      };
    } else if (
      input.action === "get_note_phoneme_data" ||
      input.action === "get_automation" ||
      input.action === "sample_automation"
    ) {
      args.responseMode ??= "compact";
    }
    const liveDiction =
      (input.action === "resolve_vocal_timeline" ||
        input.action === "analyze_sung_diction") &&
      !args.score;
    if (input.action === "plan_harmony_part" || input.action === "review_transcription")
      access.check("get_track_notes");
    if (liveDiction)
      for (const name of [
        "get_project_info",
        "get_phrase_context",
        "get_time_axis",
      ])
        access.check(name);
    const root = await invokeActionTool(definitions, input.action, args);
    const shadowSource = snapshotQueryProjectionSource(input.action, root);
    if (sessionChange !== undefined) {
      root.sessionReset = sessionResetResult(sessionChange);
    }
    const page = contexts.stagePage();
    addNestedContexts(
      input.action,
      root,
      page,
      guardTokens,
      input.contextMode,
      verifiedSession(await getSessionToken?.()),
    );
    if (rawArgs.limit === undefined && input.fields === undefined) {
      fitListWindow(input.action, root, shadowSource);
    }
    const projectionStartedAtMs = Date.now();
    const projected = projectQueryResult(input.action, root, {
      ...(include === undefined ? {} : { include }),
      ...(input.fields === undefined ? {} : { fields: input.fields }),
      ...(input.noteFields ? { noteFields: input.noteFields } : {}),
      dense: input.dense,
      debug: input.debug,
      explicitlyScoped:
        prepared.explicitlyScoped ||
        includeWasExplicit ||
        input.fields !== undefined,
      ...(shadowSource === undefined ? {} : { shadowSource }),
    });
    traceStage("queryProjected", {
      action: input.action,
      durationMs: Date.now() - projectionStartedAtMs,
      responseCharacters: projected.responseCharacters,
      responseBytes: projected.responseBytes,
      budgetExceeded: projected.budgetExceeded,
      budgetClass: projected.budgetClass,
      projectionStrategy: projected.strategy,
    });
    enforceQueryResponseBudget(input.action, projected);
    page.commit(projected.publicProjection);
    const shadow = projected.shadow;
    if (shadow !== undefined) {
      traceStage("shadowProjected", {
        action: input.action,
        projectionParity: shadow.state,
        comparedFieldCount: shadow.comparedFieldCount,
        ...(shadow.comparedItemCount === undefined
          ? {}
          : { comparedItemCount: shadow.comparedItemCount }),
        differenceCount: shadow.differenceCount,
        privateFieldCount: shadow.privateFieldCount,
      });
    }

    return projected.publicProjection;
  }

  async function command(
    input: ActionRequest,
    category: "edit" | "delete" | "transaction",
    preview: boolean,
    reservation?: symbol,
  ) {
    const { action } = input;
    access.check(action);
    assertActionCategory(definitions, action, category);
    assertV3CapabilityEnabled(action, input.args);
    if (preview && category === "transaction") {
      throw new BridgeError(
        "Preview requires an ordinary command.",
        "INVALID_ACTION",
      );
    }
    const { sessionChange, verifiedSession } = await observeSession(!preview);
    if (sessionChange) throw sessionChangedError(sessionChange);
    const args =
      category === "transaction"
        ? expandTransactionContexts(input.args, contexts)
        : expandContext(
            action,
            input.args,
            input.contextId,
            contexts,
            preview ? "preview" : "writeIntent",
          );
    if (
      action === "set_note_phoneme_properties" ||
      action === "set_automation_points"
    ) {
      args.responseMode = preview ? "full" : "compact";
    }
    const invoke = () => invokeActionTool(definitions, action, args);
    if (preview) {
      const result = await previewCommand(invoke);
      verifiedSession(await getSessionToken?.());
      return previewResult(action, result);
    }
    const context = input.contextId
      ? contexts.resolve(input.contextId, "writeIntent")
      : undefined;
    return access.write(
      action,
      args,
      context,
      async () => {
        const result = await invoke();
        const session = verifiedSession(await getSessionToken?.());
        // Capture private evidence only for the reserved trial, before
        // context projection removes the Group UUID. Never project it on
        // an ordinary command, an unbound target or a preview.
        const postNoteGuards =
          reservation !== undefined &&
          action === "apply_group_tuning" &&
          result.trackIndex === args.trackIndex &&
          result.groupIndex === args.groupIndex &&
          result.groupUuid === args.groupUuid
            ? result.postNoteGuards
            : undefined;
        const receipt = minimalWriteResult(
          action,
          result,
          contexts,
          guardTokens,
          session,
        );
        if (postNoteGuards !== undefined)
          receipt.postNoteGuards = postNoteGuards;
        return receipt;
      },
      reservation,
    );
  }

  /** Local effects use the launch policy, never project credentials or Undo. */
  async function localCommand(
    input: ActionRequest,
    preview: boolean,
    requestSignal: AbortSignal,
    reservation?: symbol,
  ) {
    const { action, args } = input;
    access.check(action);
    if (input.contextId !== undefined)
      throw new BridgeError(
        "Local commands do not accept a project Context.",
        "CONTEXT_SCOPE_MISMATCH",
      );
    const definition = definitions.get(action);
    if (!definition)
      throw new BridgeProtocolError("Missing local command definition.");
    const signal = preview
      ? requestSignal
      : AbortSignal.any([requestSignal, access.signal]);
    const project = optionalCommandPolicy(action)?.postconditionStrategy === "projectReadback";
    const invoke = async () => {
      if (!project)
        return asRecord(await definition.invoke(args, { preview, signal }), "result");
      if (!preview) {
        const change = await refreshProjectSession(false);
        if (change) throw sessionChangedError(change);
        if (signal.aborted)
          throw new BridgeError("Project command cancelled.", "BRIDGE_CANCELLED");
      }
      try {
        const value = await definition.invoke(args, { preview, signal });
        const result = asRecord(value, "result");
        if (
          !preview &&
          (result.verified !== true ||
            (result.outcome !== "changed" && result.outcome !== "alreadySatisfied"))
        )
          throw new BridgeProtocolError("Missing verified project readback.");
        return { ...result, undoRecords: 0, undoRequired: false };
      } catch (error) {
        if (preview) throw error;
        const raw = error instanceof BridgeError ? error.details : undefined;
        const details = raw && typeof raw === "object" && !Array.isArray(raw)
          ? raw as JsonRecord : undefined;
        if (
          error instanceof BridgeError &&
          !(error instanceof BridgeProtocolError) &&
          details?.triggered !== true &&
          details?.outcomeUnknown !== true
        ) throw error;
        // A lost or malformed reply cannot refund an action that may have run.
        throw new BridgeError(
          "Unverified native project operation.",
          error instanceof BridgeError ? error.code : "PROJECT_ACTION_FAILED",
          { ...details, failurePhase: "projectReadback", outcomeUnknown: true, undoRequired: false },
        );
      } finally {
        await refreshProjectSession(!preview);
      }
    };
    return preview
      ? invoke()
      : access.write(action, args, undefined, invoke, reservation);
  }

  // An audition delegates every side effect to a normal, policy-checked
  // command. Its analysis and plan handles have no permission of their own.
  async function trial(
    input: ActionRequest,
    preview: boolean,
    signal: AbortSignal,
  ) {
    if (input.action === "run_phrase_trial") {
      const definition = publicActionDefinition(definitions, input.action);
      access.check(input.action);
      if (!input.contextId)
        throw new BridgeError(
          "A phrase writeIntent Context is required.",
          "CONTEXT_REQUIRED",
        );
      const context = contexts.resolve(input.contextId, "writeIntent");
      return asRecord(
        await definition.invoke(input.args, {
          preview,
          signal,
          phraseTrial: {
            access,
            context,
            invalidated: sessionTracker.invalidated,
            resolve: (id) => contexts.resolve(id, "writeIntent"),
            status: () => status("bridge"),
            describe: (id) => describe(undefined, id),
            query: (request) =>
              query({
                contextMode: "readOnly",
                dense: "auto",
                debug: false,
                ...request,
              }),
            edit: (request, check, token) =>
              command(request, "edit", check, token),
            local: localCommand,
          },
        }),
        "result",
      );
    }
    for (const name of [
      input.action,
      "get_project_info",
      "get_time_axis",
      "get_phrase_context",
      "get_track_mixer",
      "get_note_phoneme_data",
      "get_note_retakes",
      "apply_group_tuning",
      "render_audio",
    ])
      access.check(name);
    const definition = definitions.get(input.action);
    if (!definition || !input.contextId)
      throw new BridgeError(
        "Supply a fresh phrase writeIntent Context.",
        "CONTEXT_REQUIRED",
      );
    const context = contexts.resolve(input.contextId, "writeIntent");
    let reservation: ReturnType<typeof access.reserveWrites> | undefined;
    const trial: import("./diction/trial.js").TrialDriver = {
      authorization: access.signal,
      requestSignal: signal,
      verify({ session, host }, scope, writes) {
        if (
          context.sessionToken !== session ||
          context.sourceAction !== "get_phrase_context" ||
          context.groupUuid !== host.groupUuid ||
          context.trackIndex !== host.trackIndex ||
          context.groupIndex !== host.groupIndex ||
          scope.some(
            (n) =>
              !context.noteFingerprints.has(n) ||
              context.noteFingerprints.get(n) !==
                host.notes.find((x) => x.noteIndex === n)?.fingerprint,
          )
        )
          throw new BridgeError(
            "Trial context no longer matches this phrase.",
            "CONTEXT_SCOPE_MISMATCH",
          );
        if (!preview && access.describe().writeTargets)
          throw new BridgeError(
            "Insufficient access for rendering, the trial and its recovery.",
            "ACCESS_DENIED",
          );
        if (!preview) reservation = access.reserveWrites(writes);
      },
      async edit({ host, fileName }, edits, stage, check) {
        const { trackIndex, groupIndex, groupUuid } = host;
        const noteEdits = edits.map((e) => ({
          ...e,
          fingerprint: host.notes.find((n) => n.noteIndex === e.noteIndex)!
            .fingerprint,
        }));
        let contextId = input.contextId;
        if (stage === "restore") {
          const fresh = await query({
            action: "get_phrase_context",
            args: {
              trackIndex,
              groupIndex,
              groupUuid,
              noteIndices: edits.map((e) => e.noteIndex),
            },
            contextMode: "writeIntent",
            include: ["notes"],
            dense: "never",
            debug: false,
          });
          contextId = optionalString(fresh.contextId);
          if (!contextId)
            throw new BridgeError(
              "Cannot recover without a fresh target.",
              "RESTORE_UNVERIFIED",
            );
        }
        return command(
          {
            action: "apply_group_tuning",
            contextId,
            args: {
              trackIndex,
              groupIndex,
              groupUuid,
              noteEdits,
              expectedProjectFile: fileName,
              summary:
                stage === "probe"
                  ? "Audition selected phonemes"
                  : "Restore audition baseline",
            },
          },
          "edit",
          check,
          reservation?.token,
        );
      },
      render: (args, check) =>
        localCommand(
          { action: "render_audio", args },
          check,
          signal,
          reservation?.token,
        ),
    };
    try {
      return asRecord(
        await definition.invoke(input.args, { preview, signal, trial }),
        "result",
      );
    } finally {
      reservation?.release();
    }
  }

  async function ui(input: ActionRequest) {
    assertActionCategory(definitions, input.action, "ui");
    access.check(input.action);
    validateActionInput(definitions.get(input.action), input.action, input.args);
    const { sessionChange, verifiedSession } = await observeSession();
    if (sessionChange !== undefined && input.contextId !== undefined) {
      throw sessionChangedError(sessionChange);
    }
    const result = await invokeActionTool(
      definitions,
      input.action,
      expandContext(input.action, { ...input.args }, input.contextId, contexts),
    );
    if (input.action !== "get_selection" && input.action !== "set_selection") {
      return result;
    }
    const root = result;
    if (sessionChange !== undefined) {
      root.sessionReset = sessionResetResult(sessionChange);
    }
    addNestedContexts(
      "get_selection",
      root,
      contexts,
      guardTokens,
      "readOnly",
      verifiedSession(await getSessionToken?.()),
    );
    stripDiagnostics(root);

    return root;
  }

  const review = () => invokeActionTool(definitions, "sidebar_status", {});
  return { status, describe, query, command, localCommand, trial, ui, review };
}
