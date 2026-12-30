import { z } from "zod";
import type { ActionDependencies } from "./index.js";
import { BridgeProtocolError } from "../errors.js";
import { exportListeningTest } from "../audio/listening.js";
import { compareVocalLayers } from "../audio/layers.js";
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

export function registerListening({ actions }: ActionDependencies) {
  actions.define(
    "export_listening_test",
    {
      title: "Export a loudness-matched listening test",
      description:
        "Save 2–3 pinned local WAV versions on one timeline as faded 24-bit copies. Returns measured loudness, estimated true peaks and relative file names. Use preview first. No overwrite, playback, rendering or project edits.",
      inputSchema: z.strictObject({
        ...audioWindow,
        sources: z
          .array(listeningSource)
          .min(2)
          .max(3)
          .describe(
            "Baseline first, then one or two variants. Pin each full file fingerprint.",
          ),
        outputDirectory: z
          .string()
          .min(1)
          .describe(
            "Existing absolute local directory without symlinks. Each run uses a new random prefix.",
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
        peakCeilingDbtp: z
          .number()
          .min(-24)
          .max(-1)
          .default(-1)
          .describe("Maximum estimated true peak of each output in dBTP."),
      }),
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
      return exportListeningTest(input, options);
    },
  );

  actions.define(
    "compare_vocal_layers",
    {
      title: "Compare synchronous vocal layers",
      description:
        "Compare local WAV energy, timing, 2–4 kHz overlap and tails on a declared common timeline. Supply any available layers. Missing and inactive layers are reported. These measurements do not establish causes.",
      inputSchema: z.strictObject({
        ...audioWindow,
        layers: z
          .strictObject({
            synth: readSource.optional().describe("Raw synthesized lead."),
            dry: readSource
              .optional()
              .describe("Edited or processed dry lead."),
            doubles: readSource
              .optional()
              .describe("Vocal doubles or backing vocals."),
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
