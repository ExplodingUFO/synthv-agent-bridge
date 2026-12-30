import { z } from "zod";
import type { ActionDependencies } from "./index.js";
import { audioWindow, readSource, timelineWindow } from "./audio-contract.js";

const source = readSource.extend({
  kind: z
    .enum(["unknown", "solo", "layered", "separated", "reverberant"])
    .default("unknown")
    .describe(
      "Declare layering, separation residue risk or room effects for reliability flags.",
    ),
});
const segment = z.strictObject({
  ...timelineWindow,
  role: z.enum(["steady", "release", "tail", "phoneme"]),
  noteIndex: z.number().int().positive().optional(),
  phonemeIndex: z.number().int().positive().optional(),
  uncertaintyMs: z.number().nonnegative().max(2000).optional(),
});
export const acousticsRequest = z.strictObject({
  ...audioWindow,
  source,
  reference: source
    .optional()
    .describe("Second WAV on the same timeline. Each uses its own steady RMS."),
  pairedFeedback: z
    .strictObject({
      referenceStartSeconds: z.number().nonnegative(),
      candidateKind: z.literal("drySolo"),
      minPairs: z.int().min(3),
      minVoicedCoverage: z.number().positive().max(1),
    })
    .optional()
    .describe(
      "Compare pinned solo clips at matching relative offsets. Source must be a confirmed dry solo. Use limit 0 without segments or syllables. Only paired deltas can pass the acoustic check.",
    ),
  segments: z
    .array(segment)
    .max(16)
    .default([])
    .describe(
      "At most one steady baseline. Use noteIndex and phonemeIndex together for caller-aligned phoneme spans.",
    ),
  syllables: z
    .array(
      z.strictObject({
        ...timelineWindow,
        noteIndex: z.number().int().positive(),
        phones: z.array(z.string().min(1).max(80)).max(64),
        pitch: z.number().min(0).max(127).optional(),
      }),
    )
    .max(16)
    .default([])
    .describe(
      "Optional score/phone priors in timeline seconds. Infer acoustic boundaries separately for each WAV.",
    ),
  languageProfile: z.enum(["generic", "mandarin"]).default("generic"),
  hopMs: z.union([z.literal(5), z.literal(10)]).default(10),
  offset: z
    .number()
    .int()
    .nonnegative()
    .default(0)
    .describe(
      "Zero-based frame offset. Pin all file fingerprints after page one.",
    ),
  limit: z
    .number()
    .int()
    .min(0)
    .max(64)
    .default(8)
    .describe("Use zero for summaries only."),
});
export type AcousticsRequest = z.output<typeof acousticsRequest>;

export function registerAcoustics({
  actions,
}: Pick<ActionDependencies, "actions">) {
  actions.define(
    "analyze_vocal_acoustics",
    {
      title: "Measure local vocal acoustics and release dynamics",
      description:
        "Analyze authorized WAV frames and optional aligned segments. Compare each release and tail to its own steady level. Noise and resonance candidates require review and cannot determine tuning values.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: acousticsRequest,
    },
    async (input, options) => {
      const { analyzeVocalAcoustics } = await import("../audio/acoustics.js");
      return analyzeVocalAcoustics(input, options?.signal);
    },
  );
}
