import { z } from "zod";
import { BridgeError } from "../errors.js";
import { phraseTrialSchema } from "../loop/phrase-plan.js";
import type { ActionDependencies } from "./index.js";

const id = z.string().regex(/^[a-f0-9]{64}$/u);
const request = z
  .strictObject({
    plan: phraseTrialSchema,
    previewId: id
      .optional()
      .describe("Required to run the exact previewed plan."),
    commit: z
      .strictObject({ baselineId: id, candidateId: id })
      .optional()
      .describe(
        "Only after listening. Reuse the trial plan and a fresh phrase Context.",
      ),
  })
  .refine((input) => !input.commit || !input.previewId);

export type PhraseRequest = z.output<typeof request>;

export function registerPhraseTrial({ actions, client }: ActionDependencies) {
  actions.define(
    "run_phrase_trial",
    {
      title: "Audition and restore phrase variants in a saved trial copy",
      description:
        "Use get_phrase_context writeIntent over the listening window with notes, automation and pitchControls. Include loudness, pitchDelta, gender and all edited lanes. Preview plan first, then repeat with previewId to render 1–8 variants and blind tests. Each probe and restoration has its own Undo. To keep one eligible candidate in the copy, repeat plan with commit instead of previewId. Never replay uncertain writes.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false,
        idempotentHint: false,
      },
      inputSchema: request,
    },
    async (input, options) => {
      if (!options?.phraseTrial)
        throw new BridgeError(
          "Use sv_command with a phrase writeIntent Context.",
          "CONTEXT_REQUIRED",
        );
      const { auditionPhrase } = await import("../loop/phrase-mcp.js");
      return auditionPhrase(
        input,
        options.phraseTrial,
        options.preview,
        options.signal,
        client.paths.lockFile + ".tuning",
      );
    },
  );
}
