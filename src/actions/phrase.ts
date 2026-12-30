import * as z from "zod/v4";
import {
  compactPhonemeGuards,
  resolvePhraseCursorPayload,
  resolvePhonemeGuardPayload,
} from "../compact-results.js";
import {
  compactPhraseDiscovery,
  V3_INCLUDE_VALUES,
} from "../phrase-projection.js";
import type { ActionDependencies } from "./index.js";
import {
  indexSchema,
  blickSchema,
  fingerprintSchema,
  contextFilledGuardSchema,
  guardTokenSchema,
  groupUuidSchema,
  responseModeSchema,
  phonemePropertyChangesSchema,
  groupLocatorShape,
} from "./schemas.js";

const guardedPhonemeEditSchema = z
  .object({
    noteIndex: indexSchema,
    fingerprint: fingerprintSchema.optional(),
    guardToken: guardTokenSchema
      .optional()
      .describe("Short Guard Token returned by a compact phoneme read."),
    changes: phonemePropertyChangesSchema,
  })
  .refine(
    (value) =>
      value.fingerprint !== undefined || value.guardToken !== undefined,
    { message: "Each edit requires fingerprint or guardToken." },
  );

const retakeNoteShape = {
  ...groupLocatorShape,
  noteIndex: indexSchema,
};

export function registerPhrase({
  actions,
  client,
  guardTokens,
}: ActionDependencies): void {
  actions.define(
    "get_note_phoneme_data",
    {
      title: "Get SynthV Note Phoneme Data",
      description:
        "Read user phoneme overrides, phoneset and per-phoneme attributes together with computed phonemes and selection state. Prefer responseMode compact with noteIndices or startSeconds/endSeconds for tuning; compact notes return short Guard Tokens.",
      inputSchema: z.object({
        ...groupLocatorShape,
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(1000).default(64),
        noteIndices: z
          .array(indexSchema)
          .min(1)
          .max(512)
          .optional()
          .describe("Optional exact 1-based note indices to return."),
        startSeconds: z
          .number()
          .finite()
          .min(0)
          .optional()
          .describe("Optional absolute range start; supply endSeconds too."),
        endSeconds: z
          .number()
          .finite()
          .min(0)
          .optional()
          .describe("Optional absolute range end; supply startSeconds too."),
        rangeMatch: z
          .enum(["overlap", "onset"])
          .default("overlap")
          .describe(
            "overlap preserves notes sustained across the range start; onset enables a faster binary seek and returns onset-only coverage.",
          ),
        includeComputedPhonemes: z
          .boolean()
          .optional()
          .describe(
            "Defaults true. Set false for a faster guard/override refresh that does not need host-computed phonemes.",
          ),
        includeRawAttributes: z
          .boolean()
          .optional()
          .describe("Defaults true in full mode and false in compact mode."),
        includeComputedAttributes: z
          .boolean()
          .optional()
          .describe("Defaults true in full mode and false in compact mode."),
        responseMode: responseModeSchema,
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      const result = await client.send("get_note_phoneme_data", input);
      return input.responseMode === "compact"
        ? compactPhonemeGuards(result, guardTokens)
        : result;
    },
  );

  actions.define(
    "get_phrase_context",
    {
      title: "Get Compact SynthV Phrase Context",
      description:
        "Read a selected phrase or absolute time range. Defaults to the current piano-roll Group. With contextMode=writeIntent, include notes, pitchControls and automation together to edit them in one apply_group_tuning command.",
      inputSchema: z.object({
        useArrangementSelection: z
          .boolean()
          .optional()
          .describe(
            "Read exactly one vocal Group selected in the arrangement, independently of piano-roll focus. Omit locators and Context. For later pages pass just the cursorToken.",
          ),
        trackIndex: indexSchema
          .optional()
          .describe(
            "Optional 1-based track index. Omit to use the current piano-roll Group.",
          ),
        groupIndex: indexSchema.optional(),
        groupUuid: groupUuidSchema.optional(),
        cursorToken: guardTokenSchema
          .optional()
          .describe(
            "Continue a previous page without repeating its Group locator or numeric offset.",
          ),
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(256).default(64),
        noteIndices: z
          .array(indexSchema)
          .min(1)
          .max(256)
          .optional()
          .describe("Optional exact 1-based note indices."),
        startSeconds: z
          .number()
          .finite()
          .min(0)
          .optional()
          .describe("Optional absolute phrase start; supply endSeconds too."),
        endSeconds: z
          .number()
          .finite()
          .min(0)
          .optional()
          .describe("Optional absolute phrase end; supply startSeconds too."),
        ranges: z
          .array(
            z.object({
              startSeconds: z.number().finite().min(0),
              endSeconds: z.number().finite().min(0),
              label: z.string().min(1).max(200).optional(),
            }),
          )
          .min(1)
          .max(32)
          .optional()
          .describe(
            "Optional disjoint absolute ranges analyzed with one bounded Group sweep and one shared note array.",
          ),
        rangeMatch: z
          .enum(["overlap", "onset"])
          .default("overlap")
          .describe(
            "overlap gives complete crossing-sustain coverage; onset enables binary-seek coverage.",
          ),
        preferSelectedNotes: z
          .boolean()
          .default(true)
          .describe(
            "Without explicit notes or ranges, page the current Group's selected notes by offset and limit. Compare page.selectionRevision across reads.",
          ),
        includeComputedPhonemes: z
          .boolean()
          .default(true)
          .describe(
            "Disable for a faster pitch/rhythm/Guard refresh that does not need host-computed phonemes.",
          ),
        automationParameters: z
          .union([
            z.literal("all"),
            z
              .array(z.string().min(1).max(200))
              .max(32, "Request at most 32 curves per phrase."),
          ])
          .default(["loudness", "tension", "breathiness"])
          .describe(
            "Up to 32 exact curve IDs or all (10 built-ins plus candidate and visible Vocal Modes, not a complete singer inventory). Include automation for summaries and automationDefinitions for host ranges. Bare mode names are not aliases.",
          ),
        vocalModeCandidates: z
          .array(z.string().min(1).max(190))
          .max(32)
          .optional()
          .describe(
            "Panel names such as Airy to probe as vocalMode_Airy. At most 32 distinct curves including automationParameters.",
          ),
        includeAutomationGuards: z
          .boolean()
          .optional()
          .describe(
            "Defaults true. Set false for lightweight inventory without curve fingerprints. Keep true for preview or writeIntent.",
          ),
        pitchAnalysisFrames: z
          .number()
          .int()
          .min(0)
          .max(256)
          .default(0)
          .describe(
            "Optional computed-pitch frames to summarize without returning the raw contour. Zero skips the host pitch computation.",
          ),
        breathGapSeconds: z.number().finite().min(0.05).max(2).default(0.18),
        recommendationLimit: z.number().int().min(0).max(32).default(12),
        include: z
          .array(z.enum(V3_INCLUDE_VALUES))
          .max(V3_INCLUDE_VALUES.length)
          .optional()
          .describe(
            "Defaults to notes, voice and analysis. coordinates adds project and Group times, reference offsets and tempo. pitchControls selects anchors inside the sampled windows. automationDefinitions returns host parameter definitions. computationState reports coverage of requested data, not synthesis freshness. Include pitchAnalysis with pitchAnalysisFrames to sample pitch.",
          ),
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      const payload = resolvePhraseCursorPayload(input, guardTokens);
      const result = await client.send("get_phrase_context", payload);
      return compactPhraseDiscovery(
        result,
        guardTokens,
        input.includeAutomationGuards !== false,
      );
    },
  );

  actions.define(
    "get_computed_group_data",
    {
      title: "Get Computed SynthV Group Data",
      description:
        "Read SynthV's computed phoneme/rap attributes and optionally sample the rendered pitch contour for one group. Computation may still be pending.",
      inputSchema: z.object({
        ...groupLocatorShape,
        includeAttributes: z.boolean().default(true),
        offset: z.number().int().min(0).default(0),
        limit: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .default(64)
          .describe(
            "Maximum computed phoneme/attribute entries returned for this page.",
          ),
        pitchSample: z
          .object({
            absoluteStart: blickSchema,
            interval: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
            frames: z.number().int().min(1).max(10000),
          })
          .optional(),
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (input) => client.send("get_computed_group_data", input),
  );

  actions.define(
    "set_note_phoneme_properties",
    {
      title: "Set SynthV Note Phoneme Properties",
      description:
        "Safely edit fingerprint- or Guard-verified phoneme sequences, language/phoneset overrides, syllable timing, and per-phoneme timing/strength attributes. Compact mode returns only counts and fresh Guard Tokens.",
      inputSchema: z.object({
        ...groupLocatorShape,
        requireCurrentEditorGroup: z
          .boolean()
          .default(false)
          .describe(
            "Reject unless this target is the current piano-roll group.",
          ),
        requireSelectedNotes: z
          .boolean()
          .default(false)
          .describe(
            "Reject unless every edited note is currently selected in the target piano-roll group.",
          ),
        responseMode: responseModeSchema,
        edits: z.array(guardedPhonemeEditSchema).min(1).max(512),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      const payload = resolvePhonemeGuardPayload(input, guardTokens);
      const result = await client.send("set_note_phoneme_properties", payload);
      return input.responseMode === "compact"
        ? compactPhonemeGuards(result, guardTokens)
        : result;
    },
  );

  actions.define(
    "get_note_retakes",
    {
      title: "Get SynthV Note Retakes",
      description:
        "Read a note's retake count and the take IDs previously generated and tracked by this bridge.",
      inputSchema: z.object(retakeNoteShape),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (input) => client.send("get_note_retakes", input),
  );

  actions.define(
    "generate_note_retake",
    {
      title: "Generate SynthV Note Retake",
      description:
        "Generate a fingerprint-verified AI retake with independent duration, pitch, and timbre variation controls.",
      inputSchema: z.object({
        ...retakeNoteShape,
        fingerprint: contextFilledGuardSchema,
        newDuration: z.boolean().default(true),
        newPitch: z.boolean().default(true),
        newTimbre: z.boolean().default(true),
        activate: z.boolean().default(false),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => client.send("generate_note_retake", input),
  );

  actions.define(
    "activate_note_retake",
    {
      title: "Activate SynthV Note Retake",
      description:
        "Activate the default take or a take ID generated and tracked by this bridge.",
      inputSchema: z.object({
        ...retakeNoteShape,
        fingerprint: contextFilledGuardSchema,
        takeId: z.number().int().min(0),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => client.send("activate_note_retake", input),
  );

  actions.define(
    "delete_note_retake",
    {
      title: "Delete SynthV Note Retake",
      description:
        "Delete a non-default take ID generated and tracked by this bridge.",
      inputSchema: z.object({
        ...retakeNoteShape,
        fingerprint: contextFilledGuardSchema,
        takeId: z.number().int().min(1),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => client.send("delete_note_retake", input),
  );
}
