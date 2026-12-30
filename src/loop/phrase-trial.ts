import { z } from "zod";
import { digest } from "../diction/phrase.js";
import { BridgeError } from "../errors.js";
import { type Call, requireState } from "./contract.js";
import {
  compileVariant,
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
  signal?: AbortSignal;
  expectedIdentity?: string;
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
    .object({ remainingWrites: z.number().int().nonnegative().optional() })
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
const comparison = z.object({
  summary: z.record(z.string(), z.unknown()),
  quality: z.object({
    canUseFor: z.record(
      z.enum(["pitch", "rhythm", "diction", "dynamics"]),
      z.enum(["yes", "no", "review"]),
    ),
  }),
  timbre: z.looseObject({ baselineFingerprint: handle, reliable: z.boolean() }),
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
      arguments: z.object({ operation: z.literal("receipt"), traceId: trace }),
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
  const initial = (await readStatus()).status;
  async function check(budget = 0) {
    const host = project.parse(
      await call("sv_query", { action: "get_project_info", args: {} }),
    );
    const now = await readStatus();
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
      include: ["notes", "coordinates", "automation", "pitchControls"],
      fields: Object.keys(phraseRead.shape),
      args: {
        ...where,
        ...window,
        limit: 72,
        rangeMatch: "overlap",
        preferSelectedNotes: false,
        automationParameters: ["loudness"],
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
        context.parameters.length === 1 &&
        context.parameters[0] === "loudness",
      "Unverified group or incomplete phrase guards.",
    );
    const range = phrase.coordinates.sampledRange;
    const left = Math.max(0, range.beginGroupPosition),
      right = range.endGroupPosition;
    const parameter = "loudness";
    const curve = curveRead.parse(
      await query(
        "get_automation",
        { ...where, parameter, rangeBegin: left, rangeEnd: right },
        Object.keys(curveRead.shape),
      ),
    );
    requireState(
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
      sampled.trackIndex === trackIndex && sampled.groupIndex === groupIndex,
      "Wrong boundary target.",
    );
    const boundaries = sampled.samples;
    requireState(
      boundaries[0].position === rangeBegin &&
        boundaries[1].position === rangeEnd,
      "Invalid boundary samples.",
    );
    await check();
    return {
      state: {
        phrase,
        curve,
        boundaries,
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
  const { state: original } = await read();
  const baselineId = digest(original);
  const variants = plan.candidates.map((v, i) => ({
    ...compileVariant(plan, original, v),
    label: "candidate-" + (i + 1),
    candidateId: digest({ plan, baselineId, index: i + 1 }),
  }));
  requireState(
    digest(variants[0]!.expected) !== digest(variants[1]!.expected),
    "Provide two distinct candidates.",
  );
  const verify = async (state: PhraseState) => {
    const current = await read();
    requireState(
      digest(current.state) === digest(state),
      "Observed external changes. Stopping.",
    );
    return current.contextId;
  };
  type Variant = (typeof variants)[number];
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
        impact.automations <= Number(!!v.impact.loudness) &&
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
    await check(stage === "trial" ? 3 : 1);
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
  const impacts = variants.map(({ label, impact }) => ({ label, ...impact }));
  await verify(original);
  active();
  if (options.mode === "preview")
    return { outcome: "preview", baselineId, impacts, undoRecords };
  const files: z.output<typeof wav>[] = [];
  async function render() {
    active();
    const rendered = panel.extend({
      verified: z.literal(true),
      files: z.array(wav).length(1),
    });
    let result: z.output<typeof rendered>;
    try {
      result = rendered.parse(
        await call("sv_command", renderRequest, timeoutMs + 30000),
      );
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
    const file = result.files[0]!;
    requireState(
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
  await check(8);
  await render();
  for (const v of variants) {
    active();
    const current = await write(v, "trial", original);
    // A confirmed failure or cancellation before/after export permits one guarded
    // restore. Never race a pending native render or retry an uncertain write.
    let renderFailure: unknown;
    try {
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
    if (renderFailure) throw renderFailure;
    options.emit?.({
      event: "restored",
      label: v.label,
      undoRecords: { ...undoRecords },
    });
  }
  const sources = files.map(({ filePath, fileFingerprint }, i) => ({
    filePath,
    expectedFileFingerprint: fileFingerprint,
    label: i ? variants[i - 1]!.label : "original",
  }));
  const target = targetRange(plan, original.phrase);
  const windows = [
    { role: "before", startSeconds, endSeconds: target.startSeconds },
    {
      role: "target",
      startSeconds: target.startSeconds,
      endSeconds: target.endSeconds,
    },
    { role: "after", startSeconds: target.endSeconds, endSeconds },
  ].filter((w) => w.endSeconds > w.startSeconds);
  const evidence = [];
  for (const { label, ...source } of sources.slice(1)) {
    for (const { role, ...span } of windows) {
      active();
      const { label: _, ...base } = sources[0]!;
      const reference = { ...base, ...span };
      const result = comparison.parse(
        await call("sv_query", {
          action: "compare_vocal_performance",
          args: {
            reference,
            candidate: { ...source, ...span },
            timbreBaseline: reference,
            rightsConfirmed,
            quality: true,
            matchScope: "sameLyrics",
            alignment: "timeline",
          },
        }),
      );
      requireState(
        result.timbre.baselineFingerprint === base.expectedFileFingerprint,
        "Timbre baseline changed.",
      );
      evidence.push({
        label,
        role,
        ...span,
        ...result,
        insufficient:
          !result.timbre.reliable ||
          Object.values(result.quality.canUseFor).some((x) => x !== "yes"),
      });
    }
  }
  const listening = {
    action: "export_listening_test",
    args: {
      ...window,
      outputDirectory,
      rightsConfirmed,
      sources,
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
      loudnessSpreadLu: z.number().max(0.3),
    })
    .parse(await call("sv_command", listening));
  await verify(original);
  active();
  return {
    outcome: "restored",
    baselineId,
    undoRecords,
    blind,
    outputDirectory,
    evidence,
    candidates: variants.map(({ label, candidateId, impact }) => ({
      label,
      candidateId,
      impact,
    })),
  };
}
