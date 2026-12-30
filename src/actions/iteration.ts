import { z } from "zod";
import type { ActionDependencies } from "./index.js";
import { BridgeError, BridgeProtocolError } from "../errors.js";
import { runRenderReadback } from "../ipc/request-context.js";
import { audioWindow } from "./audio-contract.js";
import { jointIterationSchema, planJointIteration } from "./joint-iteration.js";
import { planIteration } from "../audio/iteration.js";

const metric = z.string().min(1).max(64);
export const controlsSchema = z
  .strictObject({
    min: z.number(),
    max: z.number(),
    resolution: z.number().positive(),
    maxStep: z.number().positive(),
    probeStep: z
      .number()
      .refine((n) => n !== 0, "Provide a signed nonzero probe step."),
  })
  .refine(
    (c) => c.max > c.min && c.resolution <= c.maxStep,
    "Use ordered bounds and a step at least as large as resolution.",
  );
export const goalSchema = z.strictObject({
  metric,
  tolerance: z.number().positive(),
  weight: z.number().positive().default(1),
});
export const budgetSchema = z.number().int().min(1).max(32);
export const iterationSchema = z.strictObject({
  controls: controlsSchema,
  goals: z.array(goalSchema).min(1).max(16),
  maxTrials: budgetSchema,
  trials: z
    .array(
      z.strictObject({
        value: z.number(),
        metrics: z.record(metric, z.number().nullable()),
      }),
    )
    .min(1)
    .max(32),
});

export function registerIteration({ actions, client }: ActionDependencies) {
  actions.define(
    "plan_vocal_iteration",
    {
      title: "Plan a bounded single or joint vocal tuning step",
      description:
        "Use variables with trialBudget, constraints and holdoutRanges for joint search, or controls with maxTrials for a single variable. Pass the baseline then measured trial values and signed residuals (measurement minus goal). Compares tolerance-normalized weighted errors, selects the best supported trial and proposes one untried control value. No writes. A null nextValue stops the search.",
      inputSchema: z.union([iterationSchema, jointIterationSchema]),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (input) => {
      if ("variables" in input) return planJointIteration(input);
      const { controls, goals, trials, maxTrials } = input;
      if (
        new Set(goals.map((g) => g.metric)).size !== goals.length ||
        new Set(trials.map((t) => t.value)).size !== trials.length ||
        trials.length > maxTrials ||
        trials.some(
          (t) =>
            t.value < controls.min ||
            t.value > controls.max ||
            Object.keys(t.metrics).length !== goals.length ||
            goals.some((g) => !Object.hasOwn(t.metrics, g.metric)),
        )
      )
        throw new BridgeError(
          "Use distinct in-range trials within budget and exactly one residual per distinct goal.",
          "INVALID_ARGUMENT",
        );
      return planIteration(input);
    },
  );

  actions.define(
    "render_audio",
    {
      title: "Render the current SynthV project silently",
      description:
        "Check the saved project identity and stopped transport, then use the visible native Render panel on macOS or Windows. Exports all panel-selected outputs using a fresh prefix. suffixes selects which full WAVs to await and verify. The time window bounds verification, not the host export. Preview checks the panel without exporting. No playback or project Undo.",
      inputSchema: z.strictObject({
        ...audioWindow,
        projectFile: z
          .string()
          .min(1)
          .describe(
            "Absolute active project path from get_project_info. Used only for identity.",
          ),
        outputDirectory: z
          .string()
          .min(1)
          .describe(
            "Existing absolute directory already selected in the native panel.",
          ),
        suffixes: z
          .array(z.string().min(1))
          .min(1)
          .max(8)
          .describe(
            "Exact expected filenames after prefix_ and before .wav, in order. For example MixDown.",
          ),
        timeoutMs: z.number().int().min(500).max(300000).default(30000),
      }),
      annotations: {
        readOnlyHint: false,
        openWorldHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async (input, options) => {
      if (!options)
        throw new BridgeProtocolError(
          "Rendering requires a command execution mode.",
        );
      const { renderAudio } = await import("../audio/render.js");
      const { nativePanel } = await import("../audio/render-driver.js");
      return renderAudio(input, options, {
        panel: nativePanel,
        lockFile: client.paths.lockFile + ".render",
        readHost: (phase) => {
          const read = () =>
            client.send<{ fileName?: string; playback?: { status?: string } }>(
              "get_project_info",
            );
          return phase === "readback" ? runRenderReadback(read) : read();
        },
      });
    },
  );
}
