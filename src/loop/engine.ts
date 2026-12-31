import {
  acousticFeedback,
  isAcousticGoal,
  supportsAcousticGoals,
} from "./acoustic-goals.js";
import { z } from "zod";
import { BridgeError } from "../errors.js";
import { bindSearch } from "./search.js";
import { type LoopConfig, type Call, requireState } from "./contract.js";
import { bindControl, matchesValue, type ControlValue } from "./target.js";
import { prepareRender, waitForRender } from "../audio/render-files.js";
import { expressionDimensions } from "../audio/expression.js";

interface LoopOptions {
  apply: boolean;
  restore: boolean;
  signal: AbortSignal;
  emit: (event: Record<string, unknown>) => void;
}
interface Trial {
  value: ControlValue;
  metrics: Record<string, number | null>;
  filePath: string;
  fileFingerprint: string;
  paired: number;
  needsReview: boolean;
  timbre?: z.output<typeof timbreEvidence>;
  timbreBlocked?: boolean;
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
const timbreEvidence = z.object({
  baselineFingerprint: z.string().length(64),
  reliable: z.boolean(),
  distanceDb: z.number().nonnegative().nullable(),
  p90Db: z.number().nonnegative().nullable(),
  coverage: z.number().min(0).max(1),
  reasons: z.array(z.string()),
});
const comparison = z.object({
  rawAndFiltered: z
    .object({
      transposeSemitones: z.number().nullable(),
      filtered: z.object({
        pitchPairs: z.number().int().nonnegative(),
        coverage: z.number().nullable(),
        pitchOffsetCents: z.number().nullable(),
        pitchMaeCents: z.number().nullable(),
        pitchRmseCents: z.number().nullable(),
      }),
    })
    .optional(),
  expression: z
    .object({
      metrics: z.record(z.string(), z.number().nullable()),
      coverage: z.object({
        pitchPairs: z.number().nonnegative(),
        pitchFraction: z.number().nullable(),
        dynamicsPairs: z.number().nonnegative(),
        dynamicsFraction: z.number().nullable(),
        voicedPairs: z.number().nonnegative(),
        voicedFraction: z.number().nullable(),
      }),
    })
    .optional(),
  timbre: timbreEvidence.optional(),
  quality: z.object({
    voiceReliability: z.string().optional(),
    timeAlignment: z.string().optional(),
    discarded: z
      .object({ stereoPitchConflict: z.number().optional() })
      .optional(),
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
  if (config.goals.some((g) => isAcousticGoal(g.metric)))
    requireState(
      driver === "native" &&
        initial?.bypassEffects === true &&
        config.candidateKind === "drySolo",
      "Acoustic feedback requires a confirmed isolated vocal with verified effect bypass.",
    );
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
  const { goals, maxTrials, projectFile } = config;
  const status = async () =>
    snapshot.parse(await call("sv_status", { operation: "bridge" }));
  const start = await status();
  if (options.apply)
    requireState(
      start.coherence.writesAllowed,
      "Writes disabled by the current policy.",
    );
  async function reserveTrial(driver: "native" | "desktop", edit = true) {
    const { access, coherence } = await status();
    // Keep one write for recovery, even if measuring the new value fails.
    const needed = 1 + Number(edit) + Number(driver === "native");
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
  const planStep = bindSearch(config, call, control.baseline);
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
  const getAcoustics = goals.some((g) => isAcousticGoal(g.metric))
    ? acousticFeedback(config, call)
    : undefined;
  const expressionRequested = goals.some(({ metric }) =>
    Object.hasOwn(expressionDimensions, metric),
  );
  const observe = async () => {
    checkActive();
    await control.verify();
    const output = await render();
    checkActive();
    await control.verify();
    return measure(output);
  };
  const measure = async (
    output: z.output<typeof file>,
    range?: {
      startSeconds: number;
      endSeconds: number;
      referenceStartSeconds: number;
    },
  ): Promise<Trial> => {
    const source = range
      ? {
          ...reference,
          startSeconds: range.referenceStartSeconds,
          endSeconds:
            range.referenceStartSeconds +
            (range.endSeconds - range.startSeconds),
        }
      : reference;
    const candidate = {
      filePath: output.filePath,
      expectedFileFingerprint: output.fileFingerprint,
      startSeconds: range?.startSeconds ?? config.startSeconds,
      endSeconds: range?.endSeconds ?? config.endSeconds,
    };
    const guard = config.timbreGuard;
    const first = trials[0];
    const timbreBaseline =
      guard && first
        ? {
            ...candidate,
            filePath: first.filePath,
            expectedFileFingerprint: first.fileFingerprint,
          }
        : candidate;
    const {
      summary: measured,
      rawAndFiltered,
      quality,
      expression,
      timbre,
    } = comparison.parse(
      await call("sv_query", {
        action: "compare_vocal_performance",
        args: {
          reference: source,
          candidate,
          rightsConfirmed: true,
          pitch: config.pitch,
          alignment: config.alignment,
          quality: true,
          ...(expressionRequested ? { expression: true } : {}),
          ...(guard ? { timbreBaseline } : {}),
          ...(config.transposeSemitones === undefined
            ? {}
            : { transposeSemitones: config.transposeSemitones }),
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
    let timbreBlocked = false;
    if (guard) {
      requireState(
        timbre &&
          timbre.baselineFingerprint === timbreBaseline.expectedFileFingerprint,
        "Missing or mismatched original singer evidence.",
      );
      timbreBlocked =
        !timbre.reliable ||
        timbre.coverage < guard.minCoverage ||
        timbre.distanceDb === null ||
        timbre.p90Db === null ||
        timbre.distanceDb > guard.maxDistanceDb ||
        timbre.p90Db > guard.maxP90Db;
      if (timbreBlocked) options.emit({ event: "timbreReview", timbre, guard });
    }
    const stereoConflict = quality.voiceReliability === "stereoPitchConflict";
    const acousticAllowed =
      supported &&
      rawAndFiltered?.transposeSemitones ===
        (config.transposeSemitones ?? null) &&
      supportsAcousticGoals(
        quality,
        rawAndFiltered?.filtered,
        config.minPairs,
        config.minVoicedCoverage,
      );
    const acoustic =
      getAcoustics && acousticAllowed && !timbreBlocked
        ? await getAcoustics(source, candidate)
        : undefined;
    let needsReview = false;
    for (const { metric, target } of goals) {
      if (isAcousticGoal(metric)) {
        const value = acoustic?.[metric];
        const usable = value != null && Number.isFinite(value - target);
        metrics[metric] = usable ? value - target : null;
        if (!usable && !timbreBlocked) {
          needsReview = true;
          options.emit({
            event: "referenceReview",
            metric,
            canUseFor: quality.canUseFor,
          });
        }
        continue;
      }
      const isExpression = Object.hasOwn(expressionDimensions, metric);
      const residual =
        metric === "pitchOffsetCents" ||
        metric === "pitchMaeCents" ||
        metric === "pitchRmseCents";
      if (residual)
        requireState(
          rawAndFiltered &&
            rawAndFiltered.transposeSemitones ===
              (config.transposeSemitones ?? null),
          "Reliable pitch residuals at the requested transposition are required.",
        );
      const source: Record<string, unknown> | undefined = isExpression
        ? expression?.metrics
        : residual
          ? rawAndFiltered?.filtered
          : measured;
      const observed = source?.[metric];
      requireState(
        source &&
          Object.hasOwn(source, metric) &&
          (typeof observed === "number" || observed === null),
        "Select a numeric comparison metric.",
      );
      const dimension = isExpression
        ? expressionDimensions[metric]!
        : metric === "rmsDeltaDb" || metric === "dynamicsCorrelation"
          ? "dynamics"
          : metric.toLowerCase().includes("pitch")
            ? "pitch"
            : "rhythm";
      const permitted =
        quality.canUseFor[dimension] === "yes" &&
        (dimension !== "pitch" || !stereoConflict) &&
        (config.target.kind !== "noteDetune" ||
          (!stereoConflict && quality.canUseFor.pitch === "yes"));
      let sufficient = supported;
      if (isExpression && expression) {
        const key = dimension === "rhythm" ? "voiced" : dimension;
        const data = expression.coverage;
        sufficient =
          data[`${key}Pairs`] >= config.minPairs &&
          (data[`${key}Fraction`] ?? 0) >= config.minVoicedCoverage;
      } else if (residual && rawAndFiltered) {
        const data = rawAndFiltered.filtered;
        sufficient =
          data.pitchPairs >= config.minPairs &&
          (data.coverage ?? 0) >= config.minVoicedCoverage;
      }
      metrics[metric] =
        permitted && sufficient && !timbreBlocked && observed !== null
          ? observed - target
          : null;
      // A missing baseline yields noSupportedData. A later loss of support
      // must stop exploration, even if an earlier trial had a usable score.
      if (
        !permitted ||
        (trials.length > 0 && (!sufficient || observed === null))
      ) {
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
      ...(guard && timbre ? { timbre, timbreBlocked } : {}),
    };
  };
  let plan: Awaited<ReturnType<typeof planStep>>;
  try {
    while (true) {
      const trial = await observe();
      trials.push(trial);
      plan = await planStep(trials);
      if (trial.needsReview) {
        plan = {
          ...plan,
          reason: "referenceReview",
          nextValue: null,
          bestIndex: 1,
          bestValue: control.baseline,
          converged: false,
        };
      } else if (trial.timbreBlocked) {
        // This observation has null scores. Keep only an earlier feasible
        // winner, then re-render and verify it before retaining any edit.
        plan = {
          ...plan,
          reason: "timbreReview",
          nextValue: null,
          converged: false,
        };
      }
      options.emit({
        event: "trial",
        trial: trials.length,
        value: trial.value,
        metrics: trial.metrics,
        paired: trial.paired,
        ...(trial.timbre ? { timbre: trial.timbre } : {}),
        score: plan.scores.at(-1),
        reason: plan.reason,
      });
      checkActive();
      if (plan.nextValue === null) break;
      requireState(
        trials.length < maxTrials,
        "Trial outside the tuning budget.",
      );
      if (!matchesValue(plan.nextValue, control.current))
        await reserveTrial(driver);
      else if (driver === "native") {
        const { access } = await status();
        requireState(
          (access?.remainingWrites ?? Infinity) >= 1,
          "Insufficient write budget for the baseline repeat.",
        );
      }
      checkActive();
      await control.set(plan.nextValue, checkActive);
    }
    const joint = "variables" in config;
    const chosen =
      options.restore && !joint ? control.baseline : plan.bestValue;
    const revisiting = !matchesValue(chosen, control.current);
    const changed = !matchesValue(chosen, control.baseline);
    const confirmWinner = changed && (revisiting || joint || !!getAcoustics);
    if (confirmWinner) await reserveTrial(driver, revisiting);
    checkActive();
    if (revisiting) await control.set(chosen, checkActive);
    await control.verify();
    let confirmation: Trial | undefined;
    const holdouts: Trial[] = [];
    if (confirmWinner) {
      confirmation = await observe();
      const winner = trials[plan.bestIndex - 1];
      const repeated = confirmation.metrics;
      if (getAcoustics)
        requireState(
          winner &&
            matchesValue(winner.value, chosen) &&
            goals.every(({ metric, tolerance }) => {
              if (!isAcousticGoal(metric)) return true;
              const a = winner.metrics[metric];
              const b = repeated[metric];
              return a != null && b != null && Math.abs(a - b) <= tolerance;
            }),
          "Acoustic winner did not reproduce within the requested tolerance.",
        );
      const support = trials.slice(0, joint ? 2 : 1);
      const validation = await planStep([...support, confirmation], true);
      requireState(
        !confirmation.needsReview &&
          !confirmation.timbreBlocked &&
          validation.bestIndex === support.length + 1 &&
          (!plan.converged || validation.converged),
        "The reapplied candidate did not reproduce its improvement.",
      );
    }
    // Only the frozen winner sees the holdouts. Never feed them back to search.
    if (joint && (changed || plan.converged))
      for (const range of config.holdouts) {
        checkActive();
        const result = await measure(confirmation ?? trials[0]!, range);
        holdouts.push(result);
        const passed =
          !result.needsReview &&
          !result.timbreBlocked &&
          goals.every((g) => {
            const n = result.metrics[g.metric];
            return n != null && Math.abs(n) <= g.tolerance;
          });
        options.emit({
          event: "holdout",
          range,
          metrics: result.metrics,
          passed,
        });
        if (!passed) {
          plan = { ...plan, reason: "holdoutReview", converged: false };
          break;
        }
      }
    checkActive();
    if (options.restore || plan.reason === "holdoutReview")
      await control.set(control.baseline);
    await control.verify();
    return {
      ...summary,
      outcome: options.restore ? "restored" : plan.reason,
      trials,
      ...plan,
      confirmation,
      ...(joint ? { holdouts } : {}),
      retainedValue: control.current,
      projectWrites: control.writes,
    };
  } catch (error) {
    if (control.uncertain)
      throw new AggregateError(
        [error],
        "Unverified write. Inspect SynthV and its Undo history before retrying.",
      );
    if (!matchesValue(control.current, control.baseline)) {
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
