import { isAcousticGoal } from "./acoustic-goals.js";
import { jointIterationSchema } from "../actions/joint-iteration.js";
import path from "node:path";
import { z } from "zod";
import {
  controlsSchema,
  goalSchema,
  budgetSchema,
} from "../actions/iteration.js";
import { audioWindow, clipSource } from "../actions/audio-contract.js";
import { matchScopes, referenceKinds } from "../audio/voice-types.js";
import { pitch } from "../actions/vocal-analysis.js";
import { BridgeError } from "../errors.js";

const index = z.number().int().positive();
const track = { trackIndex: index, trackName: z.string().min(1) };
const group = { ...track, groupIndex: index };
const target = z.discriminatedUnion("kind", [
  z.strictObject({ ...track, kind: z.literal("gain") }),
  z.strictObject({
    ...group,
    kind: z.literal("groupVoice"),
    parameter: z.string().min(1),
  }),
  z.strictObject({
    ...group,
    kind: z.literal("noteDetune"),
    noteIndices: z
      .array(index)
      .min(1)
      .max(512)
      .refine((ids) => new Set(ids).size === ids.length),
  }),
]);
const absolute = z.string().refine(path.isAbsolute);
const shared = z.strictObject({
  ...audioWindow,
  projectFile: absolute,
  reference: clipSource,
  referenceKind: z.enum(referenceKinds).default("unknown"),
  candidateKind: z
    .literal("drySolo")
    .optional()
    .describe("Confirm the selected export is the isolated dry target singer."),
  matchScope: z.enum(matchScopes).default("unknown"),
  transposeSemitones: z.number().int().min(-127).max(127).optional(),
  timbreGuard: z
    .strictObject({
      maxDistanceDb: z.number().nonnegative(),
      maxP90Db: z.number().nonnegative(),
      minCoverage: z.number().min(0).max(1),
    })
    .optional()
    .describe(
      "Protect the first candidate render with caller-selected spectral drift limits.",
    ),
  outputDirectory: absolute,
  suffix: z.string().min(1),
  driver: z.enum(["auto", "native", "desktop"]).default("auto"),
  timeoutMs: z.number().int().min(500).max(300000).default(30000),

  goals: z
    .array(goalSchema.extend({ target: z.number().default(0) }))
    .min(1)
    .max(16)
    .refine((g) => new Set(g.map((x) => x.metric)).size === g.length),
  maxTrials: budgetSchema,
  minVoicedCoverage: z.number().min(0).max(1),
  minPairs: z.number().int().min(3).default(3),
  alignment: z.enum(["timeline", "lag", "elastic"]).default("timeline"),
  maxShiftSeconds: z.number().nonnegative().max(3).default(0.5),
  pitch,
});
const fields = jointIterationSchema.shape.variables.element.shape;
const variable = z
  .strictObject({
    name: fields.name,
    min: fields.min,
    max: fields.max,
    step: fields.step,
  })
  .refine(
    (v) => v.max > v.min && v.step <= v.max - v.min,
    "Use an ordered, reachable grid.",
  );
const holdout = z
  .strictObject({
    startSeconds: z.number().nonnegative(),
    endSeconds: z.number().positive(),
    referenceStartSeconds: z.number().nonnegative(),
  })
  .refine(
    (h) => h.endSeconds > h.startSeconds && h.endSeconds - h.startSeconds <= 30,
    "Invalid holdout range.",
  );
function disjoint(ranges: { startSeconds: number; endSeconds: number }[]) {
  const sorted = [...ranges].sort((a, b) => a.startSeconds - b.startSeconds);
  return sorted.every(
    (r, i) => !i || r.startSeconds >= sorted[i - 1]!.endSeconds,
  );
}
export const loopSchema = z
  .union([
    shared.extend({ target, controls: controlsSchema }),
    shared
      .extend({
        target: z.strictObject({ ...group, kind: z.literal("groupVoice") }),
        variables: z
          .array(variable)
          .min(2)
          .max(16)
          .refine(
            (v) => new Set(v.map((x) => x.name)).size === v.length,
            "Duplicate Voice parameter.",
          ),
        maxTrials: budgetSchema.min(3),
        strategy: jointIterationSchema.shape.strategy,
        holdouts: z.array(holdout).max(16).default([]),
      })
      .refine(
        (c) =>
          disjoint([c, ...c.holdouts]) &&
          disjoint([
            c.reference,
            ...c.holdouts.map((h) => ({
              startSeconds: h.referenceStartSeconds,
              endSeconds:
                h.referenceStartSeconds + (h.endSeconds - h.startSeconds),
            })),
          ]),
        "Holdout and training windows must be disjoint on both clocks.",
      ),
  ])
  .refine(
    ({ startSeconds, endSeconds }) =>
      endSeconds > startSeconds && endSeconds <= startSeconds + 30,
    "Provide a nonempty render window of at most 30 seconds.",
  )
  .refine(
    (c) =>
      !c.goals.some((g) => isAcousticGoal(g.metric)) ||
      (c.referenceKind === "solo" &&
        c.candidateKind === "drySolo" &&
        c.driver !== "desktop" &&
        c.minVoicedCoverage > 0 &&
        c.matchScope === "sameLyrics" &&
        c.alignment === "timeline" &&
        !!c.timbreGuard &&
        Math.abs(
          c.endSeconds -
            c.startSeconds -
            (c.reference.endSeconds - c.reference.startSeconds),
        ) < 1e-6),
    "Acoustic goals require aligned equal-duration same-lyrics solo windows, confirmed drySolo candidate, native FX bypass, positive coverage and a timbre guard.",
  );
export type LoopConfig = z.output<typeof loopSchema>;
export type Call = (
  name: string,
  args: Record<string, unknown>,
  timeoutMs?: number,
) => Promise<unknown>;
export function requireState(
  condition: unknown,
  reason: string,
): asserts condition {
  if (!condition) throw new BridgeError(reason, "TUNING_STATE_CHANGED");
}
