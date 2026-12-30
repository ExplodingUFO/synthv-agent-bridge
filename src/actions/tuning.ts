import * as z from "zod/v4";
import type { ActionDependencies } from "./index.js";
import {
  indexSchema,
  blickSchema,
  fingerprintSchema,
  contextFilledGuardSchema,
  groupUuidSchema,
  phonemePropertyChangesSchema,
  groupLocatorShape,
  noteChangesSchema,
  fingerprintedNoteSchema,
  automationPointSchema,
  pitchControlCreateSchema,
  pitchControlChangesSchema,
} from "./schemas.js";

const groupVoiceParameterChangesSchema = z
  .object({
    loudness: z.number().finite().optional(),
    tension: z.number().finite().optional(),
    breathiness: z.number().finite().optional(),
    gender: z.number().finite().optional(),
    toneShift: z.number().finite().optional(),
  })
  .refine(
    (value) => Object.values(value).some((entry) => entry !== undefined),
    { message: "At least one group voice parameter must be changed." },
  );

const vocalModeChangesSchema = z
  .object({
    name: z.string().min(1).max(200),
    pitch: z.number().finite().optional(),
    timbre: z.number().finite().optional(),
    pronunciation: z.number().finite().optional(),
  })
  .refine(
    (value) =>
      value.pitch !== undefined ||
      value.timbre !== undefined ||
      value.pronunciation !== undefined,
    { message: "At least one Vocal Mode axis must be changed." },
  );

const experimentalUnisonChangesSchema = z
  .object({
    singers: z.number().int().min(1).max(128).optional(),
    spacing: z.number().finite().min(0).max(1).optional(),
  })
  .refine(
    (value) => value.singers !== undefined || value.spacing !== undefined,
    { message: "At least one experimental Unison field must be changed." },
  );

const copyGroupVoiceSourceShape = {
  sourceReferenceFingerprint: fingerprintSchema.optional(),
  sourceTrackIndex: indexSchema.describe("1-based source track storage index."),
  sourceGroupIndex: indexSchema
    .default(1)
    .describe(
      "1-based source group index. Group 1 is always the track's main group.",
    ),
  sourceGroupUuid: groupUuidSchema
    .optional()
    .describe(
      "Optional source group UUID guard. Requires sourceTrackIndex and verifies sourceGroupIndex.",
    ),
};

const currentOrGroupLocatorShape = {
  trackIndex: indexSchema
    .optional()
    .describe(
      "1-based track storage index. Omit all locators to use the current piano-roll Group.",
    ),
  groupIndex: indexSchema
    .optional()
    .describe(
      "1-based group index. Requires trackIndex; omit both to use the current piano-roll Group.",
    ),
  groupUuid: groupUuidSchema
    .optional()
    .describe(
      "Optional group UUID guard. Requires trackIndex and verifies groupIndex.",
    ),
};

const groupTuningNoteEditSchema = z
  .object({
    noteIndex: indexSchema,
    fingerprint: contextFilledGuardSchema,
    changes: noteChangesSchema.optional(),
    phonemeChanges: phonemePropertyChangesSchema.optional(),
  })
  .refine(
    (value) =>
      value.changes !== undefined || value.phonemeChanges !== undefined,
    { message: "Each tuning note edit must change note or phoneme data." },
  );

const fusionSchema = z
  .object({
    mode: z.enum(["replace", "add", "blend"]),
    weight: z.number().min(0).max(1).optional().describe("Required only for blend. Weight of the incoming absolute curve."),
    fadeIn: blickSchema.optional().describe("Transition length inside the left edge in blicks."),
    fadeOut: blickSchema.optional().describe("Transition length inside the right edge in blicks."),
    clamp: z.object({ min: z.number().finite(), max: z.number().finite() }).optional()
      .describe("Opt in to limiting incoming results within this host-valid interval before fading."),
    maxRatePerSecond: z.number().positive().optional().describe("Reject excessive sampled absolute change per project second."),
    maxError: z.number().nonnegative().optional().describe("Absolute approximation tolerance on the verification grid."),
    projectSeconds: z.object({ start: z.number().nonnegative(), end: z.number().nonnegative() }).optional()
      .describe("Resolve project seconds to group positions. Explicit range bounds must agree."),
    noteIndex: indexSchema.optional().describe("Constrain the range to this note."),
    phonemeIndex: indexSchema.optional().describe("1-based computed phone within noteIndex. Caller supplies its estimated range."),
  })
  .refine((v) => (v.mode === "blend") === (v.weight !== undefined), {
    message: "Only blend requires a weight.",
  })
  .refine((v) => v.phonemeIndex === undefined || v.noteIndex !== undefined, {
    message: "phonemeIndex requires noteIndex.",
  });

const groupTuningAutomationSchema = z
  .object({
    parameter: z.string().min(1).max(200),
    expectedFingerprint: contextFilledGuardSchema,
    interpolationMethod: z.never().optional().describe("Use set_automation_points to change interpolation."),
    clearMode: z.enum(["none", "all", "range"]).default("none"),
    rangeBegin: blickSchema.optional(),
    rangeEnd: blickSchema.optional(),
    fusion: fusionSchema.optional().describe(
      "Use fusion on every curve in the batch. Requires writeIntent, clearMode=range and increasing group-local points. A full curve read can derive omitted bounds from projectSeconds or a whole note. Linear input with constant tails, additive deltas for add. Two blicks at each edge retain the baseline. Matching the last verified fusion on unchanged curves is a no-op.",
    ),
    points: z.array(automationPointSchema).max(10000).default([]),
  })
  .refine((v) => !v.fusion || (v.clearMode === "range" && v.points.length > 0), {
    message: "Fusion requires a closed range and at least one point.",
  })
  .refine((value) => value.points.length > 0 || value.clearMode !== "none", {
    message: "Each automation update must add points or clear a curve.",
  })
  .refine(
    (value) =>
      value.clearMode === "range"
        ? (value.rangeBegin !== undefined && value.rangeEnd !== undefined) ||
          (value.rangeBegin === undefined && value.rangeEnd === undefined &&
            (value.fusion?.projectSeconds !== undefined ||
              (value.fusion?.noteIndex !== undefined && value.fusion.phonemeIndex === undefined)))
        : value.rangeBegin === undefined && value.rangeEnd === undefined,
    {
      message:
        "Provide both bounds for clearMode=range or a resolvable fusion target.",
    },
  );

export function registerTuning({ actions, client }: ActionDependencies): void {
  actions.define(
    "get_group_voice",
    {
      title: "Get SynthV Group Voice",
      description:
        "Read one vocal group's documented voice parameters, Vocal Modes, raw host properties, experimental Unison fields, and current/selected editor context. Omit all locators to use the current piano-roll Group. This does not expose or select the singer database.",
      inputSchema: z.object(currentOrGroupLocatorShape),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (input) => client.send("get_group_voice", input),
  );

  actions.define(
    "set_group_voice",
    {
      title: "Set SynthV Group Voice",
      description:
        "Safely update group voice parameters and Vocal Mode axes within sv_status(operation=host).editCapabilities without changing the singer or voice database. The official SynthV scripting API does not expose singer identity read/assignment; the response reports this capability boundary. An empty vocalModes read means no non-default values are stored, not unsupported modes. Use exact names supplied by the user or identified from their panel screenshot, batch them in one call, and do not probe guesses. If VOCAL_MODE_NOT_FOUND is returned, ask once for the current singer's exact names. Experimental Unison fields are accepted only when the host returns and retains them.",
      inputSchema: z.object({
        ...groupLocatorShape,
        referenceFingerprint: fingerprintSchema.describe(
          "Latest reference fingerprint from get_group_voice or get_track_notes.",
        ),
        requireCurrentEditorGroup: z
          .boolean()
          .default(false)
          .describe(
            "Reject unless this target is the current piano-roll group. Use when the user refers to the current or selected singer/group.",
          ),
        parameters: groupVoiceParameterChangesSchema.optional(),
        vocalModes: z.array(vocalModeChangesSchema).min(1).max(64).optional(),
        experimentalUnison: experimentalUnisonChangesSchema.optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => client.send("set_group_voice", input),
  );

  actions.define(
    "copy_group_voice",
    {
      title: "Copy SynthV Group Voice",
      description:
        "Merge documented Group Voice parameters and Vocal Mode axes stored on the source vocal Group Reference into the target through the same guarded, one-Undo update path as set_group_voice. Target values absent from the source are preserved, including target-only Vocal Modes and omitted axes; this is not a full Voice snapshot replacement or a reset to defaults. If the selected source fields contain no stored values, the request fails without writing. This does not read or change singer or voicebank identity; select and review the target voicebank manually in SynthV. The response includes warnings about merge semantics and manual voicebank selection.",
      inputSchema: z
        .object({
          ...copyGroupVoiceSourceShape,
          ...groupLocatorShape,
          referenceFingerprint: fingerprintSchema.describe(
            "Latest target reference fingerprint from get_group_voice or get_track_notes.",
          ),
          copyParameters: z.boolean().default(true),
          copyVocalModes: z.boolean().default(true),
        })
        .refine((value) => value.copyParameters || value.copyVocalModes, {
          message:
            "At least one of copyParameters or copyVocalModes must be true.",
        }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => client.send("copy_group_voice", input),
  );

  actions.define(
    "apply_group_tuning",
    {
      title: "Apply SynthV Group Tuning Batch",
      description:
        "Prevalidate and apply one same-Group tuning pass: Group Voice/Vocal Modes, fingerprint-guarded note and phoneme edits, multiple fingerprint-guarded automation curves, and Smart Pitch controls. The Lua host validates the complete batch before creating exactly one SynthV undo record; an unexpected execution failure explicitly requires one SynthV Undo.",
      inputSchema: z.object({
        ...groupLocatorShape,
        summary: z.string().min(1).max(1000),
        fusionRevision: z.string().min(1).max(200).optional().describe(
          "For fusion, preview first with the exact target and resend the same batch with impact.fusionRevision and fresh writeIntent. Only the latest fusion preview is retained.",
        ),
        expectedProjectFile: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Require an exact match with the active saved project file and stopped playback for preview and execution.",
          ),
        referenceFingerprint: fingerprintSchema
          .optional()
          .describe("Required when voice changes are included."),
        requireCurrentEditorGroup: z
          .boolean()
          .default(false)
          .describe(
            "Reject unless this target is the current piano-roll Group.",
          ),
        voice: z
          .object({
            parameters: groupVoiceParameterChangesSchema.optional(),
            vocalModes: z
              .array(vocalModeChangesSchema)
              .min(1)
              .max(64)
              .optional(),
            experimentalUnison: experimentalUnisonChangesSchema.optional(),
          })
          .optional(),
        noteEdits: z
          .array(groupTuningNoteEditSchema)
          .min(1)
          .max(512)
          .optional(),
        automations: z
          .array(groupTuningAutomationSchema)
          .min(1)
          .max(32)
          .refine((rows) => rows.every((row) => !!row.fusion === !!rows[0]?.fusion), {
            message: "Fusion must protect every automation in the same batch.",
          })
          .optional(),
        pitchControls: z
          .object({
            add: z.array(pitchControlCreateSchema).min(1).max(512).optional(),
            edits: z
              .array(
                z.object({
                  pitchControlIndex: indexSchema,
                  fingerprint: contextFilledGuardSchema,
                  changes: pitchControlChangesSchema,
                }),
              )
              .min(1)
              .max(512)
              .optional(),
            deletes: z
              .array(
                z.object({
                  pitchControlIndex: indexSchema,
                  fingerprint: contextFilledGuardSchema,
                }),
              )
              .min(1)
              .max(512)
              .optional(),
          })
          .refine(
            (value) =>
              value.add !== undefined ||
              value.edits !== undefined ||
              value.deletes !== undefined,
            {
              message:
                "Smart Pitch tuning must add, edit, or delete at least one control.",
            },
          )
          .optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => client.send("apply_group_tuning", input),
  );

  actions.define(
    "apply_expression_preset",
    {
      title: "Apply SynthV Expression Preset",
      description:
        "Vibrato requires notes and strength. For scoop, falloff, crescendo or breathiness supply beginPosition, endPosition, startValue and endValue. The two endpoints replace the selected closed automation interval.",
      inputSchema: z.object({
        ...groupLocatorShape,
        preset: z.enum([
          "scoop",
          "falloff",
          "vibrato",
          "crescendo",
          "breathiness",
        ]),
        notes: z.array(fingerprintedNoteSchema).min(1).max(512).optional(),
        expectedAutomationFingerprint: fingerprintSchema.optional(),
        beginPosition: blickSchema.optional(),
        endPosition: blickSchema.optional(),
        strength: z.number().finite().optional().describe("Vibrato only."),
        startValue: z.number().finite().optional(),
        endValue: z.number().finite().optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => client.send("apply_expression_preset", input),
  );
}
