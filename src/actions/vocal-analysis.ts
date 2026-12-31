import type { VocalFeatureCache } from "../audio/vocal-analysis.js";
import type { ResponseBackend } from "../audio/response-model-grid.js";
import {
  analyzeResponse,
  fitResponse,
  predictResponse,
} from "../audio/response-model.js";
import {
  matchScopes,
  pitchDefaults,
  pitchLimits,
  referenceKinds,
} from "../audio/voice-types.js";
import { z } from "zod";
import { BridgeError } from "../errors.js";
import type { ActionDependencies } from "./index.js";
import {
  clipSource,
  rightsConfirmed,
  timelineWindow,
  waveSource,
} from "./audio-contract.js";

const annotations = { readOnlyHint: true, openWorldHint: false };
const band = z.strictObject({
  minHz: z.number().min(1).max(15).default(3),
  maxHz: z.number().min(1).max(15).default(9),
});
export const pitch = z
  .strictObject({
    minHz: z
      .number()
      .min(pitchLimits.minHz)
      .max(pitchLimits.maxLowerHz)
      .default(pitchDefaults.minHz),
    maxHz: z
      .number()
      .positive()
      .max(pitchLimits.maxHz)
      .default(pitchDefaults.maxHz),
    hopMs: z
      .number()
      .int()
      .min(pitchLimits.minHopMs)
      .max(pitchLimits.maxHopMs)
      .default(pitchDefaults.hopMs),
    minConfidence: z
      .number()
      .min(pitchLimits.minConfidence)
      .max(1)
      .default(pitchDefaults.minConfidence)
      .describe("Minimum normalized periodicity score from autocorrelation."),
    gateDbfs: z
      .number()
      .max(0)
      .default(pitchDefaults.gateDbfs)
      .describe("AC RMS threshold below which a frame has no F0."),
    modulation: band
      .prefault({})
      .describe(
        "Pitch modulation search band in cycles/s, below half the frame rate.",
      ),
  })
  .prefault({})
  .describe(
    "F0 search range in Hz and frame spacing in ms. Use isolated vocals.",
  );
const page = z
  .strictObject({
    offset: z.number().int().nonnegative().default(0),
    limit: z.number().int().positive().max(64).default(24),
  })
  .optional()
  .describe(
    "Omit for summary. Request {} for the first page. Pin every WAV fingerprint across pages.",
  );

function validatePitch(options: z.output<typeof pitch>) {
  if (
    options.minHz >= options.maxHz ||
    options.modulation.minHz >= options.modulation.maxHz
  ) {
    throw new BridgeError(
      "Each lower frequency must be below its upper frequency.",
      "INVALID_ARGUMENT",
    );
  }
}
function detailPage<T>(items: readonly T[], request: z.output<typeof page>) {
  if (!request) return undefined;
  const { offset, limit } = request;
  if (offset >= items.length && offset !== 0)
    throw new BridgeError(
      "Page offset is outside the available frames.",
      "INVALID_ARGUMENT",
    );
  return {
    offset,
    total: items.length,
    nextOffset: offset + limit < items.length ? offset + limit : null,
    items: items.slice(offset, offset + limit),
  };
}

const label = z.string().trim().min(1).max(64);
const scalar = z.number().finite().nullable();
const series = z.strictObject({
  name: label,
  values: z
    .array(scalar)
    .min(3)
    .max(4096)
    .describe(
      "Uniformly spaced observations. Use null for missing/unvoiced frames, never a pitch of zero.",
    ),
});
const measurement = z.strictObject({
  value: z.number(),
  metrics: z
    .record(z.string().min(1).max(64), scalar)
    .refine(
      (m) => Object.keys(m).length > 0 && Object.keys(m).length <= 16,
      "Supply 1 to 16 named metrics.",
    ),
});
const render = z.strictObject({ value: z.number(), clip: clipSource });
const experiment = z.discriminatedUnion("kind", [
  fitResponse,
  predictResponse,
  z.strictObject({
    kind: z.literal("measurements"),
    baseline: measurement,
    variants: z.array(measurement).min(1).max(16),
  }),
  z.strictObject({
    kind: z.literal("renders"),
    rightsConfirmed,
    pitch,
    baseline: render,
    variants: z.array(render).min(1).max(5),
  }),
]);

export function registerVocalAnalysis(
  { actions }: Pick<ActionDependencies, "actions">,
  responseBackend?: ResponseBackend,
) {
  const cache: VocalFeatureCache = {};
  // Paged comparisons reopen and hash both files. Reuse the second pitch
  // track too when the verified contents, clock, window and settings match.
  const candidateCache: VocalFeatureCache = {};
  const baselineCache: VocalFeatureCache = {};
  actions.define(
    "detect_vocal_pitch",
    {
      title: "Track vocal F0 and pitch modulation",
      description:
        "Estimate monophonic pitch from an authorized local vocal WAV, independent of its loudest harmonic. Returns voicing, dynamics, periodic pitch modulation and optional clip-relative frames. Null means no supported estimate. Does not identify singers, separate a mix or change notes.",
      annotations,
      inputSchema: clipSource.extend({ rightsConfirmed, pitch, page }),
    },
    async ({ pitch: options, page: request, ...clip }) => {
      validatePitch(options);
      const { analyzeVocalClip } = await import("../audio/vocal-analysis.js");
      const { frames, descriptor } = await analyzeVocalClip(
        clip,
        options,
        cache,
      );
      return {
        ...descriptor,
        pitch: options,
        frames: detailPage(frames, request),
      };
    },
  );

  actions.define(
    "compare_vocal_performance",
    {
      title: "Compare the phrasing of two vocal renders",
      description:
        "Compare corresponding local vocal windows, even with different timbres, keys and gains. Differences are candidate minus reference. Inspect absolute and median-centered pitch, relative dynamics, voicing and timing. Set quality to true to check reliability by goal and compare alignment paths. Times are relative to each clip start.",
      annotations,
      inputSchema: z.strictObject({
        reference: clipSource,
        candidate: clipSource,
        expression: z
          .boolean()
          .optional()
          .describe(
            "Compare register- and gain-relative performance features with per-goal reliability. Only metrics can guide optimization. reviewWindows locate local passages for inspection.",
          ),
        timbreBaseline: waveSource
          .extend(timelineWindow)
          .optional()
          .describe(
            "Pinned original dry take of the candidate singer at the same timeline range. Compare spectral drift independently of the reference singer.",
          ),
        rightsConfirmed,
        pitch,
        page,
        alignment: z
          .enum(["timeline", "lag", "elastic"])
          .default("timeline")
          .describe(
            "Timeline compares matching offsets. Lag estimates one delay. Elastic permits bounded local timing changes.",
          ),
        maxShiftSeconds: z.number().nonnegative().max(3).default(0.5),
        quality: z
          .boolean()
          .optional()
          .describe(
            "Include goal-specific reliability, match scope, alignment evidence and raw/filtered pitch statistics. Only yes supports automatic use.",
          ),
        matchScope: z
          .enum(matchScopes)
          .optional()
          .describe(
            "Caller-supplied lyric correspondence for quality analysis. Defaults to unknown.",
          ),
        referenceKind: z
          .enum(referenceKinds)
          .optional()
          .describe(
            "Known reference condition for quality analysis. Defaults to unknown.",
          ),
        transposeSemitones: z
          .number()
          .int()
          .min(-127)
          .max(127)
          .optional()
          .describe(
            "Expected candidate minus reference in semitones. Only quality analysis subtracts it. Raw differences are never folded.",
          ),
      }),
    },
    async ({
      reference,
      candidate,
      pitch: options,
      page: request,
      alignment,
      maxShiftSeconds,
      quality,
      expression,
      timbreBaseline,
      matchScope,
      referenceKind,
      transposeSemitones,
    }) => {
      validatePitch(options);
      const { analyzeVocalClip, analyzeTimbreClip } = await import(
        "../audio/vocal-analysis.js"
      );
      if (
        timbreBaseline &&
        (timbreBaseline.startSeconds !== candidate.startSeconds ||
          timbreBaseline.endSeconds !== candidate.endSeconds)
      )
        throw new BridgeError(
          "Use identical project windows for the candidate and its timbre baseline.",
          "INVALID_AUDIO_WINDOW",
        );
      const a = await analyzeVocalClip(reference, options, cache);
      const profiled = timbreBaseline
        ? await analyzeTimbreClip(candidate, options, candidateCache)
        : undefined;
      const b =
        profiled ??
        (await analyzeVocalClip(candidate, options, candidateCache));
      const settings = {
        alignment,
        maxShiftSeconds,
        hopMs: options.hopMs,
        matchScope,
        referenceKind,
        transposeSemitones,
      };
      const checked =
        quality || expression
          ? (
              await import("../audio/reference-quality.js")
            ).comparePerformancesWithQuality(a.frames, b.frames, settings)
          : undefined;
      const { summary, matches, ...details } =
        checked ??
        (await import("../audio/alignment.js")).comparePerformances(
          a.frames,
          b.frames,
          settings,
        );
      const performance =
        expression && checked
          ? (await import("../audio/expression.js")).compareExpression(
              a.frames,
              b.frames,
              checked,
              options,
            )
          : undefined;
      let timbre;
      if (timbreBaseline && profiled) {
        const original = await analyzeTimbreClip(
          timbreBaseline,
          options,
          baselineCache,
        );
        timbre = {
          baselineFingerprint: original.descriptor.fileFingerprint,
          singerIdentity: "unverified",
          ...(await import("../audio/timbre.js")).compareTimbre(
            original.timbre,
            profiled.timbre,
          ),
        };
      }
      return {
        reference: a.descriptor,
        candidate: b.descriptor,
        pitch: options,
        alignment,
        maxShiftSeconds,
        summary: {
          ...summary,
          rmsDeltaDb:
            a.descriptor.rmsDbfs !== null && b.descriptor.rmsDbfs !== null
              ? b.descriptor.rmsDbfs - a.descriptor.rmsDbfs
              : null,
        },
        ...details,
        ...(performance ? { expression: performance } : {}),
        ...(timbre ? { timbre } : {}),
        matches: detailPage<(typeof matches)[number]>(matches, request),
      };
    },
  );

  actions.define(
    "analyze_correlations",
    {
      title: "Measure correlation and time lag between sampled curves",
      description:
        "Pairwise Pearson or tied-rank Spearman correlation. Supply equally spaced numeric series such as aligned F0, level, or automation samples. Positive lag means the second series is later. Lag search is exploratory. A null estimate indicates insufficient data or variation.",
      annotations,
      inputSchema: z.strictObject({
        series: z.array(series).min(2).max(8),
        method: z.enum(["pearson", "spearman"]).default("pearson"),
        maxLag: z
          .number()
          .int()
          .min(0)
          .max(64)
          .default(0)
          .describe("Maximum absolute shift in samples."),
        minPairs: z.number().int().min(3).max(4096).default(3),
      }),
    },
    async ({ series: inputs, ...options }) => {
      const n = inputs[0]!.values.length;
      if (
        inputs.some((s) => s.values.length !== n) ||
        new Set(inputs.map((s) => s.name)).size !== inputs.length
      )
        throw new BridgeError(
          "Use unique series names and matching sample counts.",
          "INVALID_ARGUMENT",
        );
      if (options.minPairs > n || options.maxLag > n - options.minPairs)
        throw new BridgeError(
          "Choose minPairs and maxLag that fit the series length.",
          "INVALID_ARGUMENT",
        );
      const { analyzeCorrelations } = await import("../audio/statistics.js");
      return {
        ...options,
        samples: n,
        pairs: analyzeCorrelations(inputs, options),
      };
    },
  );

  actions.define(
    "analyze_parameter_sensitivity",
    {
      title: "Measure the response to a parameter change",
      description:
        "Use measurements or renders for a single-parameter sweep. fitResponse returns a local JSON model for one singer stratum and metric with optional two-parameter interaction. predictResponse requires held-out validation within tolerance and matching evidence. Cross-project use requires user-confirmed identity. Descriptive only. No rendering or writes.",
      annotations,
      inputSchema: z.strictObject({
        parameter: label.describe(
          "Name or path of the primary varied parameter.",
        ),
        experiment,
      }),
    },
    async ({ parameter, experiment: input }) => {
      if (input.kind === "fitResponse" || input.kind === "predictResponse")
        return {
          parameter,
          kind: input.kind,
          ...analyzeResponse(parameter, input, responseBackend),
        };
      const values = [input.baseline, ...input.variants].map((p) => p.value);
      if (new Set(values).size !== values.length)
        throw new BridgeError(
          "Use distinct parameter values for the baseline and each variant.",
          "INVALID_ARGUMENT",
        );
      const { parameterSensitivity } = await import("../audio/statistics.js");
      if (input.kind === "measurements") {
        const keys = Object.keys(input.baseline.metrics);
        if (
          input.variants.some(
            (v) =>
              Object.keys(v.metrics).length !== keys.length ||
              keys.some((key) => !Object.hasOwn(v.metrics, key)),
          )
        )
          throw new BridgeError(
            "Use the same metric names in all trials. Use null for missing data.",
            "INVALID_ARGUMENT",
          );
        return {
          parameter,
          kind: input.kind,
          baselineValue: input.baseline.value,
          metrics: parameterSensitivity(input.baseline, input.variants),
        };
      }
      validatePitch(input.pitch);
      const { measureRender } = await import("../audio/vocal-analysis.js");
      const observations = [];
      // Do not retain PCM or decode all trials concurrently.
      for (const { value, clip } of [input.baseline, ...input.variants]) {
        observations.push({
          value,
          ...(await measureRender(clip, input.pitch)),
        });
      }
      const baseline = observations[0]!;
      return {
        parameter,
        kind: input.kind,
        baselineValue: baseline.value,
        observations,
        metrics: parameterSensitivity(baseline, observations.slice(1)),
      };
    },
  );
}
