import { z } from "zod";
import type { Call, LoopConfig } from "./contract.js";
import { BridgeError } from "../errors.js";

export const acousticMetrics = [
  "hnrDeltaDb",
  "cppDeltaDb",
  "aperiodicityDelta",
  "tiltDeltaDbPerOctave",
  "h1MinusH2DeltaDb",
] as const;
export const isAcousticGoal = (
  metric: string,
): metric is (typeof acousticMetrics)[number] =>
  acousticMetrics.some((name) => name === metric);

export function supportsAcousticGoals(
  quality: {
    voiceReliability?: string | undefined;
    timeAlignment?: string | undefined;
    discarded?: { stereoPitchConflict?: number | undefined } | undefined;
    canUseFor: { pitch: string; diction: string; dynamics: string };
  },
  filtered: { pitchPairs: number; coverage: number | null } | undefined,
  minPairs: number,
  minVoicedCoverage: number,
) {
  return (
    quality.voiceReliability === "consistent" &&
    quality.timeAlignment === "consistent" &&
    (quality.discarded?.stereoPitchConflict ?? 0) === 0 &&
    quality.canUseFor.pitch === "yes" &&
    quality.canUseFor.diction === "yes" &&
    quality.canUseFor.dynamics === "yes" &&
    filtered !== undefined &&
    Number.isSafeInteger(filtered.pitchPairs) &&
    filtered.pitchPairs >= minPairs &&
    filtered.coverage !== null &&
    filtered.coverage >= minVoicedCoverage &&
    filtered.coverage <= 1
  );
}

const side = z.object({
  fileFingerprint: z.string(),
  frameCount: z.int().positive(),
  warnings: z.array(z.string()),
  kind: z.literal("solo"),
});
const measurement = z.object({
  requiresReview: z.literal(false),
  startSeconds: z.number(),
  endSeconds: z.number(),
  source: side,
  reference: side,
  comparison: z.object({
    direction: z.literal("sourceMinusReference"),
    paired: z.object({
      referenceStartSeconds: z.number(),
      canUseForFeedback: z.literal(true),
      usablePairs: z.int().positive(),
      coverage: z.number().positive().max(1),
      deltas: z.record(z.string(), z.number().nullable()),
    }),
  }),
});
type Clip = {
  filePath: string;
  expectedFileFingerprint: string;
  startSeconds: number;
  endSeconds: number;
  fileStartSeconds?: number;
};

export function acousticFeedback(
  config: Pick<LoopConfig, "minPairs" | "minVoicedCoverage"> & {
    goals: readonly { metric: string }[];
    referenceKind?: string | undefined;
    candidateKind?: string | undefined;
  },
  call: Call,
) {
  const goals = config.goals.filter((g) => isAcousticGoal(g.metric));
  const { minPairs, minVoicedCoverage } = config;
  return async (reference: Clip, candidate: Clip) => {
    const metrics: Record<string, number | null> = Object.create(null);
    for (const { metric } of goals) metrics[metric] = null;
    const { startSeconds, endSeconds, ...file } = candidate;
    const {
      startSeconds: referenceStartSeconds,
      endSeconds: refEnd,
      ...ref
    } = reference;
    if (
      config.referenceKind !== "solo" ||
      config.candidateKind !== "drySolo" ||
      Math.abs(endSeconds - startSeconds - (refEnd - referenceStartSeconds)) >
        1e-6
    )
      return metrics;
    const result = measurement.safeParse(
      await call("sv_query", {
        action: "analyze_vocal_acoustics",
        args: {
          source: { ...file, kind: "solo" },
          reference: { ...ref, kind: "solo" },
          pairedFeedback: {
            referenceStartSeconds,
            candidateKind: config.candidateKind,
            minPairs,
            minVoicedCoverage,
          },
          startSeconds,
          endSeconds,
          rightsConfirmed: true,
          limit: 0,
        },
      }),
    );
    if (!result.success) return metrics;
    const {
      source,
      reference: other,
      comparison: { paired },
    } = result.data;
    if (
      source.fileFingerprint !== file.expectedFileFingerprint ||
      other.fileFingerprint !== ref.expectedFileFingerprint ||
      result.data.startSeconds !== startSeconds ||
      result.data.endSeconds !== endSeconds ||
      paired.referenceStartSeconds !== referenceStartSeconds
    )
      throw new BridgeError(
        "Acoustic evidence belongs to another file or window.",
        "TUNING_STATE_CHANGED",
      );
    const total = Math.max(source.frameCount, other.frameCount);
    if (
      paired.usablePairs < minPairs ||
      paired.usablePairs > Math.min(source.frameCount, other.frameCount) ||
      paired.usablePairs / total < minVoicedCoverage ||
      paired.coverage < minVoicedCoverage ||
      [source, other].some((s) =>
        s.warnings.some(
          (w) => w === "stereoPitchConflict" || w === "possibleClipping",
        ),
      )
    )
      return metrics;
    for (const { metric } of goals)
      metrics[metric] = paired.deltas[metric] ?? null;
    return metrics;
  };
}
