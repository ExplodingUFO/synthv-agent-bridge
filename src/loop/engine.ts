import { z } from "zod";
import { BridgeError } from "../errors.js";
import type { planIteration } from "../audio/iteration.js";
import { type LoopConfig, type Call, requireState } from "./contract.js";
import { bindControl } from "./target.js";
import { prepareRender, waitForRender } from "../audio/render-files.js";

interface LoopOptions {
  apply: boolean;
  restore: boolean;
  signal: AbortSignal;
  emit: (event: Record<string, unknown>) => void;
}
interface Trial {
  value: number;
  metrics: Record<string, number | null>;
  filePath: string;
  fileFingerprint: string;
  paired: number;
  needsReview: boolean;
}
const snapshot = z.object({
  connected: z.literal(true),
  access: z
    .object({ remainingWrites: z.number().int().nonnegative().optional() })
    .optional(),
  fresh: z.literal(true),
  coherence: z.object({
    state: z.literal("matched"),
    writesAllowed: z.boolean(),
  }),
  status: z.object({
    sessionToken: z.string().min(1),
    projectFile: z.string(),
    executorBuildId: z.string().min(1),
  }),
});
const identity = z.object({
  fileName: z.string(),
  playback: z.object({ status: z.literal("stopped") }),
});
const file = z.object({
  filePath: z.string(),
  fileFingerprint: z.string().length(64),
});
const analysis = z.object({
  fileFingerprint: z.string().length(64),
  voicedFrames: z.number(),
});
const reliability = z.enum(["yes", "review", "no"]);
const comparison = z.object({
  quality: z.object({
    canUseFor: z.object({
      pitch: reliability,
      rhythm: reliability,
      dynamics: reliability,
      diction: reliability,
    }),
  }),
  summary: z.looseObject({
    pitchPairCount: z.number(),
    referenceVoicedCoverage: z.number().nullable(),
    candidateVoicedCoverage: z.number().nullable(),
  }),
});
const decision = z.object({
  bestIndex: z.number().int().positive(),
  bestValue: z.number(),
  nextValue: z.number().nullable(),
  reason: z.string(),
  converged: z.boolean(),
  scores: z.array(z.number().nullable()),
});
const panelState = z.object({
  bypassGain: z.boolean().nullable(),
  bypassEffects: z.boolean().nullable(),
});

async function prepareDriver(
  config: LoopConfig,
  call: Call,
  opts: LoopOptions,
) {
  const {
    projectFile,
    outputDirectory,
    suffix,
    startSeconds,
    endSeconds,
    timeoutMs,
  } = config;
  const args = {
    projectFile,
    outputDirectory,
    suffixes: [suffix],
    startSeconds,
    endSeconds,
    timeoutMs,
    rightsConfirmed: true,
  };
  const request = { action: "render_audio", args };
  let driver = config.driver;
  let initial: z.output<typeof panelState> | undefined;
  if (driver !== "desktop") {
    try {
      const preview = await call("sv_command", { ...request, preview: true });
      initial = panelState
        .extend({ wrote: z.literal(false), undoRecords: z.literal(0) })
        .parse(preview);
      if (config.target.kind === "gain")
        requireState(
          initial.bypassGain === false,
          "Disable gain bypass for gain tuning.",
        );
      driver = "native";
    } catch (error) {
      if (
        driver !== "auto" ||
        !(error instanceof BridgeError) ||
        error.code !== "RENDER_DRIVER_UNAVAILABLE"
      )
        throw error;
      driver = "desktop";
    }
  }
  if (driver === "desktop") {
    const available = z
      .object({ actions: z.array(z.object({ allowedByClient: z.boolean() })) })
      .parse(await call("sv_describe", { action: "render_audio" }));
    requireState(
      available.actions[0]?.allowedByClient,
      "Rendering is disabled by the launch policy.",
    );
    await prepareRender(outputDirectory, [suffix]);
  }
  async function render() {
    if (driver === "desktop") {
      const target = await prepareRender(outputDirectory, [suffix]);
      opts.emit({
        event: "renderPending",
        folder: target.folder,
        prefix: target.prefix,
        suffix,
        timeoutMs,
      });
      const files = await waitForRender(target, args, {
        timeoutMs,
        signal: opts.signal,
      });
      return files[0]!;
    }
    const result = panelState
      .extend({ verified: z.literal(true), files: z.array(file).length(1) })
      .parse(await call("sv_command", request, timeoutMs + 30000));
    requireState(
      initial &&
        result.bypassGain === initial.bypassGain &&
        result.bypassEffects === initial.bypassEffects,
      "Render panel bypass settings changed.",
    );
    return result.files[0]!;
  }
  return { driver, render };
}

export async function runLoop(
  config: LoopConfig,
  call: Call,
  options: LoopOptions,
) {
  const { controls, goals, maxTrials, projectFile } = config;
  const status = async () =>
    snapshot.parse(await call("sv_status", { operation: "bridge" }));
  const start = await status();
  if (options.apply)
    requireState(
      start.coherence.writesAllowed,
      "Writes disabled by the current policy.",
    );
  async function reserveTrial(driver: "native" | "desktop") {
    const { access, coherence } = await status();
    // Keep one write for recovery, even if measuring the new value fails.
    const needed = driver === "native" ? 3 : 2;
    requireState(
      coherence.writesAllowed &&
        (access?.remainingWrites ?? Infinity) >= needed,
      "Insufficient write budget for a probe, its render and safe recovery.",
    );
  }
  async function check() {
    const { status: current } = await status();
    requireState(
      current.sessionToken === start.status.sessionToken &&
        current.executorBuildId === start.status.executorBuildId,
      "SynthV session or executor changed.",
    );
    requireState(
      current.projectFile === projectFile,
      "The active project changed.",
    );
    const active = identity.parse(
      await call("sv_query", { action: "get_project_info", args: {} }),
    );
    requireState(
      active.fileName === projectFile,
      "The active project changed.",
    );
  }
  const checkActive = () => {
    if (options.signal.aborted)
      throw new BridgeError("Tuning cancelled.", "BRIDGE_CANCELLED");
  };
  checkActive();
  const control = await bindControl(config, call, check);
  requireState(
    control.baseline >= controls.min && control.baseline <= controls.max,
    "Baseline is outside the control range.",
  );
  const ref = analysis.parse(
    await call("sv_query", {
      action: "detect_vocal_pitch",
      args: { ...config.reference, rightsConfirmed: true, pitch: config.pitch },
    }),
  );
  requireState(
    ref.voicedFrames >= config.minPairs,
    "Reference has insufficient voiced frames.",
  );
  const reference = {
    ...config.reference,
    expectedFileFingerprint: ref.fileFingerprint,
  };
  const { driver, render } = await prepareDriver(config, call, options);
  const summary = {
    driver,
    baseline: control.baseline,
    referenceFingerprint: ref.fileFingerprint,
    referenceVoicedFrames: ref.voicedFrames,
  };
  if (!options.apply)
    return { ...summary, outcome: "preview", projectWrites: 0 };
  const trials: Trial[] = [];
  const objectives = goals.map(({ metric, tolerance, weight }) => ({
    metric,
    tolerance,
    weight,
  }));
  const observe = async (): Promise<Trial> => {
    checkActive();
    await control.verify();
    const output = await render();
    checkActive();
    await control.verify();
    const candidate = {
      filePath: output.filePath,
      expectedFileFingerprint: output.fileFingerprint,
      startSeconds: config.startSeconds,
      endSeconds: config.endSeconds,
    };
    const { summary: measured, quality } = comparison.parse(
      await call("sv_query", {
        action: "compare_vocal_performance",
        args: {
          reference,
          candidate,
          rightsConfirmed: true,
          pitch: config.pitch,
          alignment: config.alignment,
          quality: true,
          referenceKind: config.referenceKind,
          matchScope: config.matchScope,
          maxShiftSeconds: config.maxShiftSeconds,
        },
      }),
    );
    const supported =
      measured.pitchPairCount >= config.minPairs &&
      (measured.referenceVoicedCoverage ?? 0) >= config.minVoicedCoverage &&
      (measured.candidateVoicedCoverage ?? 0) >= config.minVoicedCoverage;
    const metrics: Record<string, number | null> = Object.create(null);
    let needsReview = false;
    for (const { metric, target } of goals) {
      const observed = measured[metric];
      requireState(
        Object.hasOwn(measured, metric) &&
          (typeof observed === "number" || observed === null),
        "Select a numeric comparison metric.",
      );
      const dimension =
        metric === "rmsDeltaDb" || metric === "dynamicsCorrelation"
          ? "dynamics"
          : metric.toLowerCase().includes("pitch")
            ? "pitch"
            : "rhythm";
      const permitted =
        quality.canUseFor[dimension] === "yes" &&
        (config.target.kind !== "noteDetune" ||
          quality.canUseFor.pitch === "yes");
      metrics[metric] =
        permitted && supported && observed !== null ? observed - target : null;
      if (!permitted) {
        needsReview = true;
        options.emit({
          event: "referenceReview",
          metric,
          canUseFor: quality.canUseFor,
        });
      }
    }
    return {
      value: control.current,
      metrics,
      filePath: output.filePath,
      fileFingerprint: output.fileFingerprint,
      paired: measured.pitchPairCount,
      needsReview,
    };
  };
  let plan: ReturnType<typeof planIteration>;
  try {
    while (true) {
      const trial = await observe();
      trials.push(trial);
      plan = decision.parse(
        await call("sv_query", {
          action: "plan_vocal_iteration",
          args: {
            controls,
            goals: objectives,
            maxTrials,
            trials: trials.map(({ value, metrics }) => ({ value, metrics })),
          },
        }),
      );
      if (trial.needsReview) {
        plan = {
          ...plan,
          reason: "referenceReview",
          nextValue: null,
          bestIndex: 1,
          bestValue: control.baseline,
          converged: false,
        };
      }
      options.emit({
        event: "trial",
        trial: trials.length,
        value: trial.value,
        metrics: trial.metrics,
        paired: trial.paired,
        score: plan.scores.at(-1),
        reason: plan.reason,
      });
      checkActive();
      if (plan.nextValue === null) break;
      requireState(
        trials.length < maxTrials &&
          plan.nextValue >= controls.min &&
          plan.nextValue <= controls.max,
        "Trial outside the tuning budget.",
      );
      await reserveTrial(driver);
      checkActive();
      await control.set(plan.nextValue);
    }
    const chosen = options.restore ? control.baseline : plan.bestValue;
    const revisiting = chosen !== control.current;
    if (revisiting && chosen !== control.baseline) await reserveTrial(driver);
    checkActive();
    if (revisiting) await control.set(chosen);
    await control.verify();
    // Re-measure a re-applied winner. A nondeterministic render may invalidate it.
    let confirmation: Trial | undefined;
    if (revisiting && !options.restore && chosen !== control.baseline) {
      confirmation = await observe();
      const validation = decision.parse(
        await call("sv_query", {
          action: "plan_vocal_iteration",
          args: {
            controls,
            goals: objectives,
            maxTrials: 2,
            trials: [trials[0]!, confirmation].map(({ value, metrics }) => ({
              value,
              metrics,
            })),
          },
        }),
      );
      requireState(
        validation.bestIndex === 2 && (!plan.converged || validation.converged),
        "The reapplied candidate did not reproduce its improvement.",
      );
    }
    return {
      ...summary,
      outcome: options.restore ? "restored" : plan.reason,
      trials,
      ...plan,
      confirmation,
      retainedValue: control.current,
      projectWrites: control.writes,
    };
  } catch (error) {
    if (control.uncertain)
      throw new AggregateError(
        [error],
        "Unverified write. Inspect SynthV and its Undo history before retrying.",
      );
    if (control.current !== control.baseline) {
      try {
        await control.set(control.baseline);
        options.emit({ event: "restored", value: control.current });
      } catch (recovery) {
        throw new AggregateError(
          [error, recovery],
          "Cannot safely restore the target. Inspect SynthV and its Undo history.",
        );
      }
    }
    throw error;
  }
}
