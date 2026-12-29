import * as z from "zod/v4";

export const indexSchema = z.number().int().min(1);

export const blickSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const durationSchema = z
  .number()
  .int()
  .min(1)
  .max(Number.MAX_SAFE_INTEGER);

export const midiPitchSchema = z.number().int().min(0).max(127);

export const fingerprintSchema = z.string().min(1);

export const contextFilledGuardSchema = fingerprintSchema
  .optional()
  .describe(
    "Optional with a writeIntent contextId: the Runtime fills this guard from that Context. Required without a contextId; a value that disagrees with the Context fails with CONTEXT_SCOPE_MISMATCH.",
  );

export const guardTokenSchema = z.string().min(1).max(128);

export const groupUuidSchema = z.string().min(1);

export const responseModeSchema = z.enum(["full", "compact"]).default("full");

// Identifiers from SynthV's 2.3.0 phoneme reference and voice catalog. The
// host stores any string, so the Lua executor re-checks this list and rejects
// french/german/italian/portuguese on hosts older than 2.3.0.
export const languageOverrideSchema = z.enum([
  "",
  "mandarin",
  "japanese",
  "english",
  "cantonese",
  "korean",
  "spanish",
  "french",
  "german",
  "italian",
  "portuguese",
]);

export const rapAccentSchema = z.enum(["", "1", "2", "3", "4", "5"]);

export const phonemeAttributeSchema = z
  .object({
    leftOffset: z.number().finite().optional(),
    position: z.number().finite().min(0).max(1).optional(),
    activity: z.number().finite().min(0).max(1).optional(),
    strength: z.number().finite().min(-1).max(1).optional(),
  })
  .refine(
    (value) => Object.values(value).some((entry) => entry !== undefined),
    { message: "Each phoneme attribute must change at least one field." },
  );

export const phonemePropertyChangesSchema = z
  .object({
    phonemeSequence: z.string().max(4000).optional(),
    languageOverride: languageOverrideSchema.optional(),
    phonesetOverride: z.string().max(200).optional(),
    evenSyllableDuration: z.boolean().optional(),
    phonemeAttributes: z.array(phonemeAttributeSchema).max(256).optional(),
  })
  .refine(
    (value) => Object.values(value).some((entry) => entry !== undefined),
    { message: "At least one phoneme property must be changed." },
  );

export const groupLocatorShape = {
  trackIndex: indexSchema.describe("1-based track storage index."),
  groupIndex: indexSchema
    .default(1)
    .describe("1-based group index. Group 1 is always the track's main group."),
  groupUuid: groupUuidSchema
    .optional()
    .describe(
      "Optional group UUID. When present, the bridge verifies that it matches groupIndex.",
    ),
};

export const trackGuardShape = {
  trackIndex: indexSchema.describe("1-based track storage index."),
  trackFingerprint: fingerprintSchema
    .optional()
    .describe("Latest track fingerprint from list_tracks or get_track_notes."),
};

export const noteCreateSchema = z.object({
  restBefore: z
    .boolean()
    .optional()
    .describe(
      "Set true for an intentional gap after the preceding note in this batch.",
    ),
  onset: blickSchema.describe("Group-local onset in blicks."),
  duration: durationSchema.describe("Duration in blicks."),
  pitch: midiPitchSchema.describe("Group-local MIDI pitch."),
  lyrics: z.string().default("la"),
  phonemes: z.string().optional(),
  detune: z.number().finite().optional().describe("Detune in cents."),
  languageOverride: languageOverrideSchema
    .optional()
    .describe(
      "Optional per-note language; an empty string uses the group default.",
    ),
  musicalType: z.enum(["sing", "rap"]).optional(),
  pitchAutoMode: z.boolean().optional(),
  rapAccent: rapAccentSchema.optional(),
  attributes: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      "Partial SynthV note attribute object passed to Note:setAttributes.",
    ),
});

export const noteChangesSchema = z
  .object({
    onset: blickSchema.optional(),
    duration: durationSchema.optional(),
    pitch: midiPitchSchema.optional(),
    lyrics: z.string().optional(),
    phonemes: z.string().optional(),
    detune: z.number().finite().optional(),
    languageOverride: languageOverrideSchema.optional(),
    musicalType: z.enum(["sing", "rap"]).optional(),
    pitchAutoMode: z.boolean().optional(),
    rapAccent: rapAccentSchema.optional(),
    attributes: z.record(z.string(), z.unknown()).optional(),
  })
  .refine(
    (value: Record<string, unknown>) =>
      Object.values(value).some((entry) => entry !== undefined),
    {
      message: "At least one note property must be changed.",
    },
  );

export const fingerprintedNoteSchema = z.object({
  noteIndex: indexSchema.describe("Current 1-based note index."),
  fingerprint: contextFilledGuardSchema,
});

export const automationPointSchema = z.object({
  position: blickSchema.describe("Group-local position in blicks."),
  value: z.number().finite(),
});

export const pitchControlCurvePointSchema = z.object({
  offset: z
    .number()
    .int()
    .min(Number.MIN_SAFE_INTEGER)
    .max(Number.MAX_SAFE_INTEGER),
  value: z.number().finite().min(-127).max(127),
});

export const pitchControlCreateSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("point"),
    position: blickSchema,
    pitch: z.number().finite().min(-127).max(127),
  }),
  z.object({
    kind: z.literal("curve"),
    position: blickSchema,
    pitch: z.number().finite().min(-127).max(127),
    points: z.array(pitchControlCurvePointSchema).max(10000),
  }),
]);

export const pitchControlChangesSchema = z
  .object({
    position: blickSchema.optional(),
    pitch: z.number().finite().min(-127).max(127).optional(),
    points: z.array(pitchControlCurvePointSchema).max(10000).optional(),
  })
  .refine(
    (value) => Object.values(value).some((entry) => entry !== undefined),
    { message: "At least one pitch-control field must be changed." },
  );
