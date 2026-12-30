import { z } from "zod";
import { matchScopes, referenceKinds } from "../audio/voice-types.js";
import { readSource, rightsConfirmed } from "../actions/audio-contract.js";
import {
  indexSchema as index,
  phonemeAttributeSchema,
} from "../actions/schemas.js";

const noteIndices = z
  .array(index)
  .min(1)
  .max(64)
  .refine((ids) => new Set(ids).size === ids.length, "Duplicate note index.");
const context = z.number().int().min(0).max(4).default(1);
export const scoreNote = z.strictObject({
  noteIndex: index,
  onset: z.number().int(),
  duration: index,
  lyrics: z.string().max(1024).default(""),
  phones: z.array(z.string().min(1).max(80)).max(256).default([]),
  phonemeAttributes: z.array(phonemeAttributeSchema).max(256).default([]),
  pitch: z.number().optional(),
  continuation: z.boolean().default(false),
});
const score = z
  .strictObject({
    groupOffsetBlick: z.number().int().default(0),
    blicksPerQuarter: index,
    tempos: z
      .array(
        z.strictObject({
          position: z.number().int(),
          bpm: z.number().positive(),
        }),
      )
      .min(1)
      .max(1000),
    notes: z.array(scoreNote).min(1).max(72),
  })
  .describe(
    "Optional offline score excerpt. Group-relative note blicks and absolute tempo marks. Cannot authorize live edits.",
  );
export const locator = {
  trackIndex: index.optional(),
  groupIndex: index.optional(),
  noteIndices: noteIndices.optional(),
  score: score.optional(),
  contextNotes: z
    .strictObject({ before: context, after: context })
    .prefault({}),
  pvZeroProjectSeconds: z
    .number()
    .default(0)
    .describe("Project seconds of video zero. Independent of WAV trimming."),
};
export const mappedSource = readSource.extend({
  fileStartSeconds: z
    .number()
    .optional()
    .describe(
      "Project seconds at WAV frame 0. Mutually exclusive with sourceStartSeconds and trimFrames.",
    ),
  sourceStartSeconds: z
    .number()
    .optional()
    .describe("Project time before trimming. Defaults to the project origin."),
  trimFrames: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("Frames removed from this source, at its current sample rate."),
  sourceKind: z
    .enum(["lead", "reference", "mix", "processed", "unknown"])
    .default("unknown"),
  effects: z.enum(["applied", "bypassed", "unknown"]).default("unknown"),
  renderId: z.string().min(1).max(128).optional(),
});
export const timelineRequest = z.strictObject({
  ...locator,
  source: mappedSource,
  rightsConfirmed,
});
const label = z.string().min(1).max(80);
const frame = z.number().int().nonnegative();
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/u);
const calibration = z.strictObject({
  provenance: z.enum(["human", "controlledTest"]).describe(
    "Use human only for independent manual marks. Label injected offsets controlledTest.",
  ),
  sourceFingerprint: fingerprint,
  timelineFingerprint: fingerprint,
  modelFingerprint: fingerprint,
  vocabularyFingerprint: fingerprint,
  startFrame: frame,
  endFrameExclusive: frame,
  channel: index.max(2),
  anchors: z
    .array(
      z.strictObject({
        noteIndex: index,
        phonemeIndex: index,
        symbol: label,
        modelPhone: z.string().min(1).max(97),
        expectedOnsetFileFrame: frame.describe(
          "Original HFA onsetFileFrame. Identifies the exact expanded phone.",
        ),
        onsetFileFrame: frame.describe(
          "Marked onset in zero-based native WAV frames, before windowing.",
        ),
      }),
    )
    .min(3)
    .max(32),
});
const forcedAlignment = z.strictObject({
  calibration: calibration.optional().describe(
    "Copy source fingerprints and window from source, channel and both model and vocabulary fingerprints from forcedAlignment in the same analysis. Supply 3–32 accepted phone onsets in time order. Never present score positions or model predictions as manual labels. Adds review-only calibratedOnset estimates.",
  ),
  language: z.string().trim().min(1).max(16),
  channel: index
    .max(2)
    .optional()
    .describe("Select a 1-based channel for stereo input."),
  aliases: z
    .record(label, z.union([label, z.array(label).min(1).max(4)]))
    .refine(
      (entries) => Object.keys(entries).length <= 256,
      "Supply at most 256 phone mappings.",
    )
    .default({})
    .describe(
      "Map source symbols to local vocabulary symbols, without the language prefix.",
    ),
  minWinningShare: z
    .number()
    .min(0)
    .max(1)
    .default(0.5)
    .describe(
      "Minimum fraction of assigned frames that rank this phone first across the full vocabulary.",
    ),
  maxAnchorShiftMs: z
    .number()
    .nonnegative()
    .max(2000)
    .default(200)
    .describe(
      "Permit phone starts and ends this far outside the note interval.",
    ),
  maxBoundaryWidthMs: z
    .number()
    .positive()
    .max(1000)
    .default(80)
    .describe(
      "Abstain when the model onset interval exceeds this many milliseconds.",
    ),
});
export const analysisRequest = z.strictObject({
  ...locator,
  lead: mappedSource,
  reference: mappedSource
    .extend({
      matchScope: z.enum(matchScopes).default("unknown"),
      referenceKind: z.enum(referenceKinds).default("unknown"),
    })
    .optional(),
  rightsConfirmed,
  languageProfile: z.enum(["mandarin", "generic"]).default("generic"),
  forcedAlignment: forcedAlignment
    .optional()
    .describe(
      "Opt in to offline HFA v5 forced alignment. Requires a trusted launcher-configured model and a 0.25–15 second window including context. Estimates are separate from measured acoustic events.",
    ),
  hopMs: z.number().int().min(2).max(5).default(4),
  paddingSeconds: z.number().min(0).max(3).default(0.12),
  measure: z
    .array(
      z.enum([
        "attack",
        "nucleus",
        "nasalCoda",
        "release",
        "overlap",
        "pitchReliability",
      ]),
    )
    .min(1)
    .max(6)
    .optional(),
  maxFindings: z.number().int().min(0).max(5).default(5),
  responseMode: z.enum(["compact", "full"]).default("compact"),
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().min(1).max(32).default(12),
});
const variable = {
  noteIndex: index,
  phonemeIndex: index,
  symbol: z.string().min(1).max(80),
};
const delta = z
  .number()
  .refine((n) => n !== 0, "Supply a signed, nonzero change.");
export const planRequest = z.strictObject({
  analysisId: z.string().min(1),
  goal: z.string().trim().min(1).max(160),
  writeScope: noteIndices,
  variables: z
    .array(
      z.discriminatedUnion("field", [
        z.strictObject({
          ...variable,
          field: z.literal("leftOffset"),
          deltaMs: delta,
        }),
        z.strictObject({ ...variable, field: z.literal("strength"), delta }),
      ]),
    )
    .min(1)
    .max(8),
  allowOnlyListedFields: z.literal(true).default(true),
  requireIsolatedTrial: z.literal(true).default(true),
  trialDesign: z
    .literal("baseline_each_combined")
    .default("baseline_each_combined"),
  maxCandidatesIncludingBaseline: z.number().int().min(2).max(10).default(4),
  autoCommit: z.literal(false).default(false),
});
export const trialRequest = z.strictObject({
  planId: z.string().min(1),
  projectFile: z.string().min(1),
  originalProjectFile: z.string().min(1),
  isolatedProjectConfirmed: z.literal(true),
  rightsConfirmed,
  candidateIndex: index.describe(
    "1 is the baseline. Each call renders one selected candidate and restores the baseline.",
  ),
  outputDirectory: z.string().min(1),
  suffix: z.string().min(1),
  timeoutMs: z.number().int().min(500).max(300000).default(30000),
});
export type MappedSource = z.output<typeof mappedSource>;
export type Locator = z.output<z.ZodObject<typeof locator>>;
export type AnalysisRequest = z.output<typeof analysisRequest>;
export type PlanRequest = z.output<typeof planRequest>;
export type TrialRequest = z.output<typeof trialRequest>;
export type Score = z.output<typeof score>;
export type Note = Score["notes"][number];
export type Attributes = Note["phonemeAttributes"];
