import { openCheckpoint, type TrialCheckpoint } from "./phrase-checkpoint.js";
import { canConfirm, phraseConfirmations } from "./phrase-confirmation.js";
import { createAssessment } from "./phrase-assessment.js";
import { z } from "zod";
import { digest } from "../diction/phrase.js";
import { BridgeError } from "../errors.js";
import { type Call, requireState } from "./contract.js";
import {
  compileVariant,
  trialParameters,
  curveRead,
  phraseRead,
  phraseTrialSchema,
  samplesRead,
  targetRange,
  verifyTransition,
  type PhraseState,
  projectIdentity,
  protectedNoteFields,
  protectedState,
  trackRead,
} from "./phrase-plan.js";
export {
  projectIdentity,
  phraseTrialSchema,
  type PhraseTrialPlan,
} from "./phrase-plan.js";

type Mode =
  | { mode: "preview" | "trial" | "original" }
  | { mode: "commit"; baselineId: string; candidateId: string };
export type PhraseTrialOptions = Mode & {
  verifyBaseline?: (contextId: string, state: PhraseState) => void;
  confirmPreview?: (baselineId: string, controls: unknown) => void;
  previewCommit?: boolean;
  signal?: AbortSignal;
  expectedIdentity?: string;
  checkpoint?: TrialCheckpoint;
  confirmationDirectory?: string;
  emit?: (event: Record<string, unknown>) => void;
};
const handle = z.string().min(1);
const status = z.object({
  connected: z.literal(true),
  fresh: z.literal(true),
  coherence: z.object({
    state: z.literal("matched"),
    writesAllowed: z.boolean(),
  }),
  access: z
    .object({
      remainingWrites: z.number().int().nonnegative().optional(),
      writesExpireAtMs: z.number().int().nonnegative().optional(),
    })
    .optional(),
  status: z.object({
    sessionToken: handle,
    executorBuildId: handle,
    projectFile: handle,
  }),
});
const project = z.object({
  fileName: handle,
  playback: z.object({ status: z.literal("stopped") }),
});
const count = z.number().int().nonnegative();
const locator = { trackIndex: count.positive(), groupIndex: count.positive() };
const contextRead = z.looseObject({
  targetId: handle,
  mode: z.literal("writeIntent"),
  kind: z.literal("group"),
  source: z.enum(["get_phrase_context", "get_track_notes"]),
  ...locator,
  notes: count,
  pitchControls: count,
  parameters: z.array(handle),
});
const voiceRead = z.strictObject({
  ...locator,
  parameters: z.record(z.string(), z.number().nullable()),
  vocalModes: z.record(z.string(), z.unknown()),
});
const mixerRead = z.strictObject({
  trackIndex: count.positive(),
  trackName: z.string(),
  gainDecibel: z.number(),
  pan: z.number(),
  muted: z.boolean(),
  solo: z.boolean(),
  fx: z.unknown().optional(),
});
const preview = z.object({
  outcome: z.literal("preview"),
  wrote: z.literal(false),
  undoRecords: z.literal(0),
});
const probe = z.strictObject({
  ...preview.shape,
  action: z.literal("apply_group_tuning"),
  traceId: handle,
  wouldChange: z.boolean(),
  plannedChanges: count,
  target: z.strictObject(locator),
  impact: z.strictObject({
    referenceCount: z.literal(1),
    voice: z.literal(false),
    pitchControls: z.literal(0),
    notes: count,
    automations: count,
    requestedItems: count.optional(),
  }),
});
const receipt = z.strictObject({
  ...locator,
  traceId: handle,
  action: z.literal("apply_group_tuning"),
  verified: z.literal(true),
  outcome: z.literal("changed"),
  undoRecords: z.literal(1),
  changedCount: count.positive(),
  voiceChanged: z.literal(false),
  pitchControlChangedCount: z.literal(0),
  noteEditedCount: count,
  automationChangedCount: count,
  curveReports: z.unknown().optional(),
  curveReportOrder: z.literal("preview").optional(),
  contextId: handle.optional(),
  warnings: z.array(z.unknown()).optional(),
});
const panel = z.object({
  bypassGain: z.boolean().nullable(),
  bypassEffects: z.boolean().nullable(),
});
const wav = z.object({
  filePath: handle,
  fileFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  sampleRate: z.number().positive(),
  channels: z.number().positive(),
});
const takeRead = z.object({
  ...locator,
  noteIndex: count.positive(),
  takeCount: count,
  defaultTakeId: z.literal(0),
  trackedTakeIds: z
    .array(count.positive())
    .refine((ids) => new Set(ids).size === ids.length),
  contextId: handle,
});
// Strip only non-state envelope fields. The selected projections below are strict.
function projection(response: unknown) {
  // The projector reports optional columns absent on the current page.
  // rawNote still requires each protected value for every individual note.
  const {
    traceId,
    contextId,
    page,
    projectionWarning,
    availableNoteFields,
    unmatchedNoteFieldIndices,
    ...fields
  } = z
    .looseObject({
      traceId: handle.optional(),
      contextId: handle.optional(),
      page: z.object({}).optional(),
      projectionWarning: z.string().optional(),
      availableNoteFields: z.array(z.string()).optional(),
      unmatchedNoteFieldIndices: z.array(count.positive()).optional(),
    })
    .parse(response);
  return fields;
}

// Keep recovery metadata without passing through host messages or note data.
const trace = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
const failure = z.object({
  traceId: trace.optional(),
  phase: trace.optional(),
  wrote: z.boolean().nullable().optional(),
  undoRequired: z.boolean().nullable().optional(),
  retry: trace.optional(),
  recovery: z
    .object({
      tool: z.literal("sv_status"),
      arguments: z.discriminatedUnion("operation", [
        z.object({ operation: z.literal("receipt"), traceId: trace }),
        z.object({
          operation: z.literal("bridge"),
          waitForReadyMs: count.optional(),
        }),
      ]),
      nextAction: z.literal("verify_readiness_then_refresh_target").optional(),
    })
    .optional(),
  error: z
    .object({
      code: trace,
      details: z
        .object({
          outcomeUnknown: z.boolean().optional(),
          partialWritePossible: z.boolean().optional(),
          undoRequired: z.boolean().nullable().optional(),
          prefix: trace.optional(),
        })
        .optional(),
    })
    .optional(),
});
export class TrialFailure extends BridgeError {
  constructor(
    message: string,
    readonly report: Record<string, unknown>,
    cause?: unknown,
  ) {
    super(message, "PHRASE_TRIAL_FAILED", report);
    this.cause = cause;
  }
}

export function checkedPayload(value: unknown, isError = false) {
  const row = z.looseObject({}).parse(value);
  if (
    isError ||
    row.error !== undefined ||
    row.outcome === "failed" ||
    row.outcome === "unknown" ||
    row.outcomeUnknown === true ||
    row.partialWritePossible === true ||
    row.undoRequired === true ||
    row.wrote === null ||
    row.undoRequired === null
  ) {
    const details = failure.safeParse(row);
    throw new TrialFailure("Bridge request failed.", {
      ...(details.success ? details.data : {}),
      outcomeUnknown:
        !details.success ||
        row.wrote !== false ||
        row.undoRequired !== false ||
        row.outcomeUnknown === true ||
        row.partialWritePossible === true ||
        row.outcome === "unknown" ||
        details.data.error?.details?.outcomeUnknown === true ||
        details.data.error?.details?.partialWritePossible === true,
    });
  }
  return row;
}

export async function runPhraseTrial(
  input: unknown,
  invoke: Call,
  options: PhraseTrialOptions,
) {
  const call: Call = async (...args) => checkedPayload(await invoke(...args));
  const plan = phraseTrialSchema.parse(input);
  requireState(
    !options.checkpoint || options.mode === "trial",
    "Checkpoints are only available for trial runs.",
  );
  const {
    trackIndex,
    groupIndex,
    projectFile,
    startSeconds,
    endSeconds,
    outputDirectory,
    suffix,
    timeoutMs,
    rightsConfirmed,
  } = plan;
  const where = { trackIndex, groupIndex };
  const parameters = trialParameters(plan.candidates);
  const window = { startSeconds, endSeconds };
  const undoRecords = { trial: 0, restore: 0, commit: 0 };
  const active = () => {
    if (options.signal?.aborted)
      throw new BridgeError("Phrase trial cancelled.", "BRIDGE_CANCELLED");
  };
  active();
  const identity = await projectIdentity(plan);
  requireState(
    options.expectedIdentity === undefined ||
      options.expectedIdentity === identity,
    "Project identity changed before connection.",
  );
  if (options.mode === "original") return { outcome: "original", undoRecords };
  const readStatus = async () =>
    status.parse(await call("sv_status", { operation: "bridge" }));
  const firstStatus = await readStatus();
  const initial = firstStatus.status;
  let expiresAt = firstStatus.access?.writesExpireAtMs ?? Infinity;
  const renderTimeout = timeoutMs + 30_000;
  // Reserve the entire render call plus time for guarded restore preflight.
  // Never apply this margin to the restore itself.
  const recoveryWindow = renderTimeout + 30_000;
  function checkExpiry(requiredMs: number) {
    requireState(
      expiresAt - Date.now() > requiredMs,
      "Write authorization expires too soon for safe recovery.",
    );
  }
  async function check(budget = 0, requiredMs = 0) {
    const host = project.parse(
      await call("sv_query", { action: "get_project_info", args: {} }),
    );
    const now = await readStatus();
    expiresAt = Math.min(expiresAt, now.access?.writesExpireAtMs ?? Infinity);
    requireState(
      (await projectIdentity(plan)) === identity,
      "Project file identity changed.",
    );
    requireState(
      host.fileName === projectFile &&
        initial.projectFile === projectFile &&
        digest(initial) === digest(now.status),
      "Experiment, session or executor changed.",
    );
    if (budget) checkExpiry(requiredMs);
    requireState(
      !budget ||
        (now.coherence.writesAllowed &&
          (now.access?.remainingWrites ?? Infinity) >= budget),
      "Insufficient write budget for safe recovery.",
    );
  }
  async function read(): Promise<{ state: PhraseState; contextId: string }> {
    await check();
    const query = async (
      action: string,
      args: object,
      fields: string[],
      noteFields?: string[],
    ) =>
      projection(
        await call("sv_query", {
          action,
          args,
          fields,
          dense: "never",
          contextMode: "writeIntent",
          ...(noteFields ? { noteFields } : {}),
        }),
      );
    const voice = voiceRead.parse(
      await query("get_group_voice", where, Object.keys(voiceRead.shape)),
    );
    const mixer = mixerRead.parse(
      await query(
        "get_track_mixer",
        { trackIndex },
        Object.keys(mixerRead.shape),
      ),
    );
    requireState(
      voice.trackIndex === trackIndex &&
        voice.groupIndex === groupIndex &&
        mixer.trackIndex === trackIndex,
      "Wrong Voice or mixer target.",
    );
    const phraseResult = await call("sv_query", {
      action: "get_phrase_context",
      contextMode: "writeIntent",
      dense: "never",
      include: ["notes", "coordinates", "automation", "pitchControls", "voice"],
      fields: Object.keys(phraseRead.shape),
      args: {
        ...where,
        ...window,
        limit: 72,
        rangeMatch: "overlap",
        preferSelectedNotes: false,
        automationParameters: parameters,
      },
    });
    const { traceId, ...body } = z
      .looseObject({ traceId: handle.optional() })
      .parse(phraseResult);
    const { contextId, ...phrase } = phraseRead.parse(body);
    const { rangeBegin, rangeEnd } = targetRange(plan, phrase);
    const page = trackRead.parse(
      await query(
        "get_track_notes",
        {
          ...where,
          offset: phrase.notes[0]!.noteIndex - 1,
          limit: phrase.notes.length,
        },
        Object.keys(trackRead.shape),
        protectedNoteFields,
      ),
    );
    const raw = protectedState(plan, phrase, page);
    const describe = async (id: string) => {
      const { context } = z
        .object({ context: contextRead })
        .parse(await call("sv_describe", { contextId: id }));
      requireState(
        context.trackIndex === trackIndex &&
          context.groupIndex === groupIndex &&
          context.notes === phrase.notes.length,
        "Wrong target or incomplete note guards.",
      );
      return context;
    };
    const context = await describe(contextId);
    const other = await describe(raw.contextId);
    requireState(
      context.source === "get_phrase_context" &&
        other.source === "get_track_notes" &&
        other.targetId === context.targetId &&
        context.pitchControls === phrase.pitchControls.length &&
        context.parameters.length === parameters.length &&
        parameters.every((p) => context.parameters.includes(p)),
      "Unverified group or incomplete phrase guards.",
    );
    const range = phrase.coordinates.sampledRange;
    const left = Math.max(0, range.beginGroupPosition),
      right = range.endGroupPosition;
    const retakes: PhraseState["retakes"] = [];
    for (const { noteIndex, retakeCount: takeCount } of raw.lock.locked) {
      const pin = plan.expectedRetakes?.find((r) => r.noteIndex === noteIndex);
      if (!pin && !takeCount) {
        retakes.push({ noteIndex, takeCount });
        continue;
      }
      const take = takeRead.parse(
        await call("sv_query", {
          action: "get_note_retakes",
          args: { ...where, noteIndex },
          contextMode: "writeIntent",
          dense: "never",
        }),
      );
      const { context: takeContext } = z
        .object({
          context: contextRead.extend({
            source: z.literal("get_note_retakes"),
            notes: z.literal(1),
          }),
        })
        .parse(await call("sv_describe", { contextId: take.contextId }));
      const evidence = {
        noteIndex,
        takeCount,
        trackedTakeIds: take.trackedTakeIds,
      };
      requireState(
        take.trackIndex === trackIndex &&
          take.groupIndex === groupIndex &&
          take.noteIndex === noteIndex &&
          take.takeCount === takeCount &&
          takeContext.targetId === context.targetId &&
          takeContext.trackIndex === trackIndex &&
          takeContext.groupIndex === groupIndex &&
          (!pin || digest(pin) === digest(evidence)),
        "Retake evidence changed.",
      );
      retakes.push(evidence);
    }
    const lanes: PhraseState["lanes"] = {};
    for (const parameter of parameters) {
      const curve = curveRead.parse(
        await query(
          "get_automation",
          { ...where, parameter, rangeBegin: left, rangeEnd: right },
          Object.keys(curveRead.shape),
        ),
      );
      requireState(
        curve.parameter === parameter &&
          (curve.definition.typeName === undefined ||
            curve.definition.typeName === parameter) &&
          curve.trackIndex === trackIndex &&
          curve.groupIndex === groupIndex &&
          left <= rangeBegin &&
          right >= rangeEnd &&
          curve.returnedRange.beginPosition === left &&
          curve.returnedRange.endPosition === right &&
          curve.pointCount === curve.points.length &&
          curve.totalPointCount >= curve.pointCount &&
          curve.points.every(
            (p, i) =>
              p.position >= left &&
              p.position <= right &&
              p.position > (curve.points[i - 1]?.position ?? -1),
          ),
        "Incomplete curve read.",
      );
      const sampled = samplesRead.parse(
        await query(
          "sample_automation",
          { ...where, parameter, positions: [rangeBegin, rangeEnd] },
          Object.keys(samplesRead.shape),
        ),
      );
      requireState(
        sampled.parameter === parameter &&
          sampled.trackIndex === trackIndex &&
          sampled.groupIndex === groupIndex,
        "Wrong boundary target.",
      );
      const boundaries = sampled.samples;
      requireState(
        boundaries[0].position === rangeBegin &&
          boundaries[1].position === rangeEnd,
        "Invalid boundary samples.",
      );
      lanes[parameter] = { curve, boundaries };
    }
    await check();
    return {
      state: {
        phrase,
        lanes,
        retakes,
        locked: digest({
          identity,
          initial,
          context,
          voice,
          mixer,
          raw: raw.lock,
        }),
      },
      contextId,
    };
  }
  const { state: original, contextId: initialContext } = await read();
  const baselineId = digest(original);
  options.verifyBaseline?.(initialContext, original);
  const variants = plan.candidates.map((v, i) => ({
    ...compileVariant(plan, original, v),
    label: "candidate-" + (i + 1),
    candidateId: digest({ plan, baselineId, index: i + 1 }),
  }));
  requireState(
    new Set(variants.map((v) => digest(v.expected))).size === variants.length,
    "Provide distinct candidates.",
  );
  const verify = async (state: PhraseState) => {
    const current = await read();
    requireState(
      digest(current.state) === digest(state),
      "Observed external changes. Stopping.",
    );
    if (state === original)
      options.verifyBaseline?.(current.contextId, original);
    return current.contextId;
  };
  type Variant = (typeof variants)[number];
  const confirmations = phraseConfirmations(
    identity,
    options.confirmationDirectory,
  );
  const binding = (v: Variant) =>
    digest({
      plan,
      baselineId,
      candidateId: v.candidateId,
      apply: v.apply,
      expected: v.expected,
    });
  if (options.mode === "trial" && !options.confirmPreview)
    await confirmations.clear();
  async function prepare(
    v: Variant,
    from: PhraseState,
    restore = false,
    expectChange = true,
  ) {
    const contextId = await verify(from);
    const request = {
      action: "apply_group_tuning",
      contextId,
      args: restore ? v.restore : v.apply,
    };
    const { target, wouldChange, plannedChanges, impact } = probe.parse(
      await call("sv_command", { ...request, preview: true }),
    );
    requireState(
      wouldChange === expectChange &&
        plannedChanges > 0 === expectChange &&
        target.trackIndex === trackIndex &&
        target.groupIndex === groupIndex &&
        (impact.requestedItems ?? 0) === v.impact.noteIndices.length &&
        impact.notes <= v.impact.noteIndices.length &&
        impact.automations <= v.impact.automations.length &&
        plannedChanges === impact.notes + impact.automations,
      "Unexpected tuning preview scope.",
    );
    return { request, impact };
  }
  async function write(
    v: Variant,
    stage: keyof typeof undoRecords,
    from: PhraseState,
  ) {
    const restoring = stage === "restore";
    const { request, impact } = await prepare(v, from, restoring);
    // Recheck the protected neighbors after preflight, retaining the original
    // Context so hidden changes to the write target still invalidate its guard.
    await verify(from);
    if (stage === "trial") await check(3, recoveryWindow);
    else await check(1);
    if (!restoring) active();
    let result: unknown;
    let confirmed = false;
    try {
      result = await call("sv_command", {
        ...request,
        expectedEffect: "mustChange",
      });
      const ack = receipt.parse(result);
      requireState(
        ack.trackIndex === trackIndex &&
          ack.groupIndex === groupIndex &&
          ack.noteEditedCount === impact.notes &&
          ack.automationChangedCount === impact.automations &&
          ack.changedCount === impact.notes + impact.automations,
        "Write does not match preview.",
      );
      confirmed = true;
      undoRecords[stage]++;
      const { state } = await read();
      if (restoring)
        requireState(
          digest(state) === baselineId,
          "Baseline restoration mismatch.",
        );
      else verifyTransition(from, v.expected, state);
      return state;
    } catch (cause) {
      const id = z.object({ traceId: trace }).safeParse(result);
      const report =
        !confirmed && cause instanceof TrialFailure
          ? cause.report
          : {
              wrote: confirmed ? true : null,
              undoRequired: null,
              outcomeUnknown: !confirmed,
              ...(id.success ? id.data : {}),
            };
      throw new TrialFailure(
        "Unverified project write. Inspect the experiment before continuing.",
        { ...report, stage, undoRecords, readbackVerified: false },
        cause,
      );
    }
  }
  if (options.mode === "commit") {
    const v = variants.find((item) => item.candidateId === options.candidateId);
    requireState(
      v && options.baselineId === baselineId,
      "Confirm the exact baseline and candidate.",
    );
    active();
    const eligible = options.previewCommit
      ? await confirmations.has(binding(v))
      : await confirmations.consume(binding(v));
    if (!eligible)
      throw new BridgeError(
        "Confirm a measured, restored and eligible candidate from the latest trial.",
        "PHRASE_COMMIT_UNAVAILABLE",
      );
    if (options.previewCommit) {
      const { impact } = await prepare(v, original);
      return {
        outcome: "preview",
        baselineId,
        candidateId: v.candidateId,
        impact,
        undoRecords,
      };
    }
    await write(v, "commit", original);
    return {
      outcome: "committed",
      baselineId,
      candidateId: v.candidateId,
      undoRecords,
    };
  }
  requireState(
    options.mode === "trial" || options.mode === "preview",
    "Invalid trial mode.",
  );
  for (const v of variants) {
    active();
    await prepare(v, original);
    // Ask the executor to validate the exact inverse while it must still be a no-op.
    await prepare(v, original, true, false);
  }
  const renderRequest = {
    action: "render_audio",
    args: {
      ...window,
      projectFile,
      outputDirectory,
      suffixes: [suffix],
      timeoutMs,
      rightsConfirmed,
    },
  };
  const settings = preview
    .extend(panel.shape)
    .parse(await call("sv_command", { ...renderRequest, preview: true }));
  requireState(
    (!plan.dryBaseline && !plan.feedback?.candidateKind) ||
      settings.bypassEffects === true,
    "Dry baseline comparison and dry solo feedback require bypassed effects.",
  );
  const impacts = variants.map(({ label, impact }) => ({ label, ...impact }));
  await verify(original);
  active();
  const budget = {
    renders: 1 + variants.length,
    listeningTests: Math.ceil(variants.length / 2),
    writes: 1 + 3 * variants.length + Math.ceil(variants.length / 2),
  };
  const controls = {
    retakes: original.retakes,
    activeTake: "unverified",
    seed: "unverified",
    singerIdentity: "unverified",
    guardedParameters: parameters,
    renderStrategy: "fullThenCrop",
    bypassEffects: settings.bypassEffects,
    bypassGain: settings.bypassGain,
    requestedWindow: window,
    trackIdentity: "unverified",
  };
  if (options.mode === "preview")
    return {
      outcome: "preview",
      baselineId,
      impacts,
      undoRecords,
      budget,
      controls,
    };
  if (options.confirmPreview) {
    options.confirmPreview(baselineId, controls);
    await confirmations.clear();
  }
  const journal = options.checkpoint
    ? await openCheckpoint(
        options.checkpoint,
        plan,
        baselineId,
        controls,
        variants.map((v) => v.candidateId),
        active,
      )
    : undefined;
  const files: z.output<typeof wav>[] = [];
  let reused = 0;
  async function render() {
    active();
    requireState(files.length < budget.renders, "Render budget exhausted.");
    const rendered = panel.extend({
      renderStrategy: z.literal("fullThenCrop").optional(),
      verifiedWindow: z
        .object({
          startSeconds: z.literal(startSeconds),
          endSeconds: z.literal(endSeconds),
        })
        .optional(),
      verified: z.literal(true),
      files: z.array(wav).length(1),
    });
    let response: unknown;
    try {
      response = await call("sv_command", renderRequest, renderTimeout);
      z.object({ verified: z.literal(true) }).parse(response);
    } catch (cause) {
      if (
        cause instanceof TrialFailure &&
        cause.report.outcomeUnknown === false
      )
        throw cause;
      throw new TrialFailure(
        "Render outcome unknown. Inspect the experiment and outputs.",
        {
          ...(cause instanceof TrialFailure ? cause.report : {}),
          stage: "render",
          outcomeUnknown: true,
          undoRecords,
          restored: undoRecords.trial === undoRecords.restore,
        },
        cause,
      );
    }
    // A completed export with the wrong window or file is unsuitable
    // for analysis, but no longer races restoration.
    const result = rendered.parse(response);
    const file = result.files[0]!;
    requireState(
      (plan.dryBaseline === undefined || result.bypassEffects === true) &&
        result.bypassGain === settings.bypassGain &&
        result.bypassEffects === settings.bypassEffects &&
        files.every(
          (f) =>
            f.filePath !== file.filePath &&
            f.channels === file.channels &&
            f.sampleRate === file.sampleRate,
        ),
      "Render outputs or panel settings changed.",
    );
    files.push(file);
    active();
  }
  const cachedCount = journal?.cached.length ?? 0;
  await check(
    budget.writes - 3 * cachedCount,
    cachedCount < variants.length ? recoveryWindow : renderTimeout,
  );
  await render();
  await journal?.baseline(files[0]!);
  await verify(original);
  const source = (file: z.output<typeof wav>, label: string) => ({
    filePath: file.filePath,
    expectedFileFingerprint: file.fileFingerprint,
    label,
  });
  const sources = [source(files[0]!, "original")];
  const assessment = await createAssessment(
    plan,
    original,
    sources[0]!,
    call,
    active,
  );
  const completed = [];
  const eligible: string[] = [];
  let stopReason = "completed";
  for (const [i, v] of variants.entries()) {
    active();
    const cached = journal?.cached[i];
    if (cached) {
      await verify(original);
      files.push(cached);
      reused++;
      options.emit?.({ event: "reused", label: v.label });
    } else {
      checkExpiry(recoveryWindow);
      await journal?.start(i);
      options.emit?.({
        event: "trialStarting",
        baselineId,
        label: v.label,
      });
      const current = await write(v, "trial", original);
      // A confirmed failure or cancellation before/after export permits one guarded
      // restore. Never race a pending native render or retry an uncertain write.
      let renderFailure: unknown;
      try {
        // The write readback refreshed the deadline. Skip export and restore
        // immediately if the time available has shrunk during the write.
        checkExpiry(recoveryWindow);
        await render();
      } catch (cause) {
        if (cause instanceof TrialFailure && cause.report.outcomeUnknown)
          throw cause;
        renderFailure = cause;
      }
      try {
        await write(v, "restore", current);
      } catch (cause) {
        throw new TrialFailure(
          "Unsafe or unverified restore. Inspect the experiment. No Undo attempted.",
          {
            ...(cause instanceof TrialFailure ? cause.report : {}),
            stage: "restore",
            undoRecords,
            restored: false,
          },
          cause,
        );
      }
      if (!renderFailure) await journal?.restored(i, files.at(-1)!);
      options.emit?.({
        event: "restored",
        label: v.label,
        undoRecords: { ...undoRecords },
      });
      if (renderFailure) throw renderFailure;
    }
    const audio = source(files.at(-1)!, v.label);
    sources.push(audio);
    const evidenceStart = assessment.evidence.length;
    const evaluation = await assessment.evaluate(audio);
    // Checkpoint WAVs can be remeasured, but a caller-controlled journal
    // alone cannot attest that this process verified a guarded restoration.
    const commitEligible = !cached && canConfirm(evaluation);
    if (commitEligible) eligible.push(binding(v));
    completed.push({
      commitEligible,
      label: v.label,
      candidateId: v.candidateId,
      impact: v.impact,
      evaluation,
    });
    options.emit?.({
      event: "candidateEvaluated",
      baselineId,
      label: v.label,
      candidateId: v.candidateId,
      reused: !!cached,
      restored: true,
      fileFingerprint: audio.expectedFileFingerprint,
      evaluation: structuredClone(evaluation),
      evidence: structuredClone(assessment.evidence.slice(evidenceStart)),
      undoRecords: { ...undoRecords },
    });
    if (evaluation.stop) {
      stopReason = "targetReached";
      break;
    }
  }
  // Keep ties and unscored trials with the baseline. Ranking is advisory:
  // only an explicitly chosen candidate ID may be committed.
  const winner = completed.reduce<(typeof completed)[number] | undefined>(
    (best, row) =>
      (row.evaluation.improvement ?? 0) > (best?.evaluation.improvement ?? 0)
        ? row
        : best,
    undefined,
  );
  const blindTests = [];
  for (let i = 1; i < sources.length; i += 2) {
    const batch = [sources[0]!, ...sources.slice(i, i + 2)];
    const listening = {
      action: "export_listening_test",
      args: {
        ...window,
        outputDirectory,
        rightsConfirmed,
        sources: batch,
        blind: true,
      },
    };
    active();
    preview.parse(await call("sv_command", { ...listening, preview: true }));
    await verify(original);
    await check(1);
    active();
    const blind = z
      .object({
        verified: z.literal(true),
        blind: z.literal(true),
        manifestFile: handle,
        revealFile: handle,
        loudnessSpreadLu: z.number().nonnegative().max(0.3),
      })
      .parse(await call("sv_command", listening));
    blindTests.push({ ...blind, labels: batch.map((s) => s.label) });
    await verify(original);
    active();
  }
  active();
  await confirmations.issue(eligible);
  return {
    outcome: "restored",
    baselineId,
    undoRecords,
    controls,
    verifiedWindow: window,
    budget,
    renders: files.length - reused,
    checkpointId: journal?.id,
    reused,
    sources,
    stopReason,
    blind: blindTests[0]!,
    blindTests,
    outputDirectory,
    evidence: assessment.evidence,
    baselineFeedback: assessment.baselineFeedback,
    recommendation: !plan.feedback
      ? undefined
      : winner
        ? {
            label: winner.label,
            candidateId: winner.candidateId,
            improvement: winner.evaluation.improvement,
          }
        : { label: "original", candidateId: null },
    candidates: completed,
  };
}
