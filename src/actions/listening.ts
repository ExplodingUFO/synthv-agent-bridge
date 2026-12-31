import { z } from "zod";
import type { ActionDependencies } from "./index.js";
import { BridgeProtocolError } from "../errors.js";
import {
  exportLeadSeparation,
  exportListeningTest,
} from "../audio/listening.js";
import { compareVocalLayers } from "../audio/layers.js";
import { MAX_LAYER_WINDOWS } from "../audio/masking.js";
import {
  audioWindow,
  readSource,
  timelineWindow,
  waveSource,
} from "./audio-contract.js";

const listeningSource = waveSource.extend({
  label: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .describe("Distinct version label. Never used in a file name."),
  changeSummary: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .optional()
    .describe(
      "Optional caller-provided description of the changes in this version.",
    ),
});

const exportWindow = {
  ...audioWindow,
  outputDirectory: z
    .string()
    .min(1)
    .describe(
      "Existing absolute local directory without symlinks. Each run uses a new random prefix.",
    ),
  peakCeilingDbtp: z
    .number()
    .min(-24)
    .max(-1)
    .default(-1)
    .describe("Maximum estimated true peak of each output in dBTP."),
};

const listeningTest = z.strictObject({
  ...exportWindow,
  sources: z
    .array(listeningSource)
    .min(2)
    .max(3)
    .describe(
      "Baseline first, then one or two variants. Pin each full file fingerprint.",
    ),
  phrase: z
    .strictObject(timelineWindow)
    .optional()
    .describe(
      "Enclosing gain reference on the same timeline. Required for clips under 400 ms. Only the selected clip is exported.",
    ),
  blind: z
    .boolean()
    .default(false)
    .describe(
      "Randomize the listening order. Open the separate reveal JSON only after listening.",
    ),
  fadeMs: z
    .number()
    .min(0.5)
    .max(20)
    .default(5)
    .describe(
      "Raised-cosine fade at both edges, shortened for very short clips.",
    ),
  targetLufs: z
    .number()
    .min(-60)
    .max(0)
    .optional()
    .describe(
      "Defaults to the quietest version. All versions share any reduction for peak protection.",
    ),
});

const separation = z.strictObject({
  ...exportWindow,
  mode: z.literal("separateLead"),
  mixture: waveSource.describe("Layered mono or stereo WAV to split."),
  guide: waveSource.describe(
    "Synchronous dry solo WAV for pitch evidence only. Both files must span the selection.",
  ),
});

export function registerListening({ actions }: ActionDependencies) {
  actions.define(
    "export_listening_test",
    {
      title: "Export a listening test or guided lead estimate",
      description:
        "Preview first. Match 2–3 pinned WAV versions as faded 24-bit copies, or use mode separateLead with mixture and guide for complementary lead and residual estimates. Review coverage and leakage. No overwrite, playback, rendering or project edits.",
      inputSchema: z.union([listeningTest, separation]),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input, options) => {
      if (!options)
        throw new BridgeProtocolError(
          "File command requires an explicit execution mode.",
        );
      if ("mode" in input) return exportLeadSeparation(input, options);
      return exportListeningTest(input, options);
    },
  );

  actions.define(
    "compare_vocal_layers",
    {
      title: "Compare synchronous vocal layers",
      description:
        "Compare local WAV timing, energy, overlap and tails. Optional word or phoneme windows add band masking evidence, onset balance, pitch, lag, stereo phase and mono fold loss. No automatic alignment or intelligibility verdict.",
      inputSchema: z.strictObject({
        ...audioWindow,
        windows: z
          .array(
            z.strictObject({
              ...timelineWindow,
              label: z.string().trim().min(1).max(80).optional(),
              phoneme: z.string().trim().min(1).max(40).optional(),
            }),
          )
          .min(1)
          .max(MAX_LAYER_WINDOWS)
          .optional()
          .describe(
            "Caller-labeled intervals inside the selection on the same timeline. Minimum 10 ms each, up to 30 s in total including overlaps.",
          ),
        layers: z
          .strictObject({
            synth: readSource.optional().describe("Raw synthesized lead."),
            dry: readSource
              .optional()
              .describe("Edited or processed dry lead."),
            doubles: readSource
              .optional()
              .describe("Vocal doubles or backing vocals."),
            doubleLeft: readSource.optional().describe("Left vocal double."),
            doubleRight: readSource.optional().describe("Right vocal double."),
            lowOctave: readSource.optional().describe("Lower octave vocal."),
            effects: readSource
              .optional()
              .describe("Isolated spatial effects return."),
            accompaniment: readSource
              .optional()
              .describe("Instrumental backing."),
            mix: readSource.optional().describe("Full mix."),
          })
          .describe(
            "At least one time-aligned layer. Use fileStartSeconds for trimmed stems.",
          ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    compareVocalLayers,
  );
}
