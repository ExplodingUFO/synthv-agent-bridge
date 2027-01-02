import * as z from "zod/v4";
import type { ActionDependencies } from "./index.js";
import {
  indexSchema,
  contextFilledGuardSchema,
  groupLocatorShape,
  noteCreateSchema,
  noteChangesSchema,
  fingerprintedNoteSchema,
} from "./schemas.js";

const noteTransformSchema = z
  .object({
    onsetOffsetBlick: z
      .number()
      .int()
      .min(-Number.MAX_SAFE_INTEGER)
      .max(Number.MAX_SAFE_INTEGER)
      .optional()
      .describe("Signed Group-local musical-time offset in blicks."),
    onsetOffsetSeconds: z
      .number()
      .finite()
      .optional()
      .describe(
        "Signed absolute-time offset in seconds. Mutually exclusive with onsetOffsetBlick; note durations remain in blicks.",
      ),
    durationScale: z
      .number()
      .finite()
      .min(0.000001)
      .max(1000)
      .optional()
      .describe(
        "Multiply each original duration before applying durationOffsetBlick.",
      ),
    durationOffsetBlick: z
      .number()
      .int()
      .min(-Number.MAX_SAFE_INTEGER)
      .max(Number.MAX_SAFE_INTEGER)
      .optional()
      .describe(
        "Signed blick offset applied after durationScale and rounding.",
      ),
    pitchOffsetSemitones: z
      .number()
      .int()
      .min(-127)
      .max(127)
      .optional()
      .describe("Signed MIDI-semitone offset."),
  })
  .refine(
    (value) =>
      value.onsetOffsetBlick === undefined ||
      value.onsetOffsetSeconds === undefined,
    {
      message:
        "onsetOffsetBlick and onsetOffsetSeconds are mutually exclusive.",
    },
  )
  .refine(
    (value) =>
      (value.onsetOffsetBlick ?? 0) !== 0 ||
      (value.onsetOffsetSeconds ?? 0) !== 0 ||
      (value.durationScale ?? 1) !== 1 ||
      (value.durationOffsetBlick ?? 0) !== 0 ||
      (value.pitchOffsetSemitones ?? 0) !== 0,
    { message: "At least one non-identity note transform is required." },
  );

export function registerNotes({ actions, client }: ActionDependencies): void {
  actions.define(
    "get_track_notes",
    {
      title: "Get SynthV Track Notes",
      description:
        "Read one bounded Group/note page from a track, or one explicit Group. Returns private group/note guards for safe edit/delete Contexts.",
      inputSchema: z.object({
        trackIndex: indexSchema.describe("1-based track storage index."),
        groupIndex: indexSchema
          .optional()
          .describe("Optional single 1-based Group page target."),
        groupOffset: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe("Zero-based Group page offset when groupIndex is omitted."),
        groupLimit: z
          .number()
          .int()
          .min(1)
          .max(128)
          .default(1)
          .describe("Maximum Groups returned when groupIndex is omitted."),
        offset: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe("Number of notes to skip per group."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(5000)
          .default(64)
          .describe("Maximum notes returned per Group."),
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (input) => client.send("get_track_notes", input),
  );

  actions.define(
    "add_notes",
    {
      title: "Add SynthV Notes",
      description:
        "Add notes to a target group. With grouping=ensureNonMain, a main-group target is replaced by a new reusable non-main group/reference so its Voice and Vocal Modes can be edited. Onset and pitch remain target-group-local. The operation is one undo record.",
      inputSchema: z.object({
        ...groupLocatorShape,
        notes: z.array(noteCreateSchema).min(1).max(512),
        requireEmptyTrack: z.literal(true).optional().describe(
          "With ensureNonMain, require a sole empty main Group at zero time and pitch offsets. Use for independent parts.",
        ),
        grouping: z
          .enum(["target", "ensureNonMain"])
          .optional()
          .describe(
            "target writes to the exact target group. ensureNonMain creates a reusable non-main group/reference when the target is the track main group.",
          ),
        groupName: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe("Optional name for an automatically created note group."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => client.send("add_notes", input),
  );

  actions.define(
    "edit_notes",
    {
      title: "Edit SynthV Notes",
      description:
        "Safely edit notes in one group. Read with sv_query contextMode=writeIntent and pass that contextId; each edit then needs only noteIndex and changes.",
      inputSchema: z.object({
        ...groupLocatorShape,
        edits: z
          .array(
            z.object({
              noteIndex: indexSchema.describe(
                "Current 1-based note index inside the target group.",
              ),
              fingerprint: contextFilledGuardSchema,
              changes: noteChangesSchema,
            }),
          )
          .min(1)
          .max(512)
          .describe(
            "The SynthV host is fragile with large note batches: keep each call at or below 60 items. One writeIntent contextId can serve multiple batches while every targeted note guard remains fresh; query again after STALE_* or an index-shifting add/delete. The 512 ceiling is a protocol bound, not a safe batch size.",
          ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => client.send("edit_notes", input),
  );

  actions.define(
    "transform_notes",
    {
      title: "Transform SynthV Notes",
      description:
        "Apply one explicit numeric transform to a fingerprint-guarded note batch. The Bridge performs only deterministic onset, duration, and pitch mechanics; the Agent remains responsible for choosing targets and values. With MCP v3, args.target=contextNotes expands every note from a fresh writeIntent contextId without repeating note indices.",
      inputSchema: z.object({
        ...groupLocatorShape,
        notes: z.array(fingerprintedNoteSchema).min(1).max(512),
        transform: noteTransformSchema,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => client.send("transform_notes", input),
  );

  actions.define(
    "delete_notes",
    {
      title: "Delete SynthV Notes",
      description:
        "Safely delete notes in one group. Read with sv_query contextMode=writeIntent and pass that contextId; each target then needs only noteIndex.",
      inputSchema: z.object({
        ...groupLocatorShape,
        notes: z
          .array(
            z.object({
              noteIndex: indexSchema,
              fingerprint: contextFilledGuardSchema,
            }),
          )
          .min(1)
          .max(512)
          .describe(
            "The SynthV host is fragile with large note batches: keep each call at or below 60 items. One writeIntent contextId can serve multiple batches while every targeted note guard remains fresh; query again after STALE_* or an index-shifting add/delete. The 512 ceiling is a protocol bound, not a safe batch size.",
          ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => client.send("delete_notes", input),
  );

  actions.define(
    "humanize_notes",
    {
      title: "Humanize SynthV Note Timing",
      description:
        "Apply deterministic, fingerprint-guarded onset and duration variation to a note set. Chords can share one onset offset so their internal timing remains aligned.",
      inputSchema: z.object({
        ...groupLocatorShape,
        notes: z.array(fingerprintedNoteSchema).min(1).max(512),
        seed: z.number().int().min(0).max(2_147_483_647).default(1),
        maxOnsetOffset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
        maxDurationOffset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
        preserveChords: z.boolean().default(true),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => client.send("humanize_notes", input),
  );

  actions.define(
    "fit_lyrics",
    {
      title: "Fit Lyrics to SynthV Notes",
      description:
        "Assign one supplied lyric syllable and optional phoneme sequence to each fingerprint-verified note in one undo record.",
      inputSchema: z.object({
        ...groupLocatorShape,
        notes: z.array(fingerprintedNoteSchema).min(1).max(512),
        syllables: z.array(z.string().max(1000)).min(1).max(512),
        phonemes: z.array(z.string().max(4000)).max(512).optional(),
        fillRemainder: z.enum(["reject", "keep", "hyphen"]).default("reject"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => client.send("fit_lyrics", input),
  );
}
