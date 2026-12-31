import {
  acousticFeedback,
  isAcousticGoal,
  supportsAcousticGoals,
} from "./acoustic-goals.js";
import { z } from "zod";
import { type Call, requireState } from "./contract.js";
import {
  type PhraseTrialPlan,
  type PhraseState,
  targetRange,
} from "./phrase-plan.js";

const comparison = z.object({
  summary: z.record(z.string(), z.unknown()),
  rawAndFiltered: z
    .object({
      filtered: z
        .object({ pitchPairs: z.number(), coverage: z.number().nullable() })
        .optional(),
    })
    .optional(),
  quality: z.object({
    canUseFor: z.record(
      z.enum(["pitch", "rhythm", "diction", "dynamics"]),
      z.enum(["yes", "no", "review"]),
    ),
    voiceReliability: z.string().optional(),
    timeAlignment: z.string().optional(),
    explanations: z.array(z.string()).optional(),
    discarded: z.record(z.string(), z.number()).optional(),
  }),
  timbre: z.looseObject({
    baselineFingerprint: z.string().min(1),
    reliable: z.boolean(),
    distanceDb: z.number().nonnegative().nullish(),
    p90Db: z.number().nonnegative().nullish(),
    coverage: z.number().min(0).max(1).optional(),
  }),
});
type Measurement = z.output<typeof comparison>;
type Source = {
  label: string;
  filePath: string;
  expectedFileFingerprint: string;
};
type Span = { startSeconds: number; endSeconds: number };

// Assess only after a verified restoration. The reference never determines
// edits or supplies a pitch target. Holdouts compare to the unedited render.
export async function createAssessment(
  plan: PhraseTrialPlan,
  original: PhraseState,
  { label: _, ...base }: Source,
  call: Call,
  active: () => void,
) {
  const {
    feedback,
    timbreGuard: guard,
    rightsConfirmed,
    startSeconds,
    endSeconds,
  } = plan;
  const target = targetRange(plan, original.phrase);
  const focus = {
    startSeconds: target.startSeconds,
    endSeconds: target.endSeconds,
  };
  const windows = [
    {
      role: "before",
      startSeconds,
      endSeconds: focus.startSeconds,
      bound: undefined,
    },
    { role: "target", ...focus, bound: undefined },
    {
      role: "after",
      startSeconds: focus.endSeconds,
      endSeconds,
      bound: undefined,
    },
    ...(plan.holdouts ?? []).map(
      ({ startSeconds, endSeconds, maxRmsDeltaDb: bound }, i) => ({
        bound,
        role: "holdout-" + (i + 1),
        startSeconds,
        endSeconds,
      }),
    ),
  ].filter((w) => w.endSeconds > w.startSeconds);
  const evidence: (Measurement &
    Span & { role: string; label: string; insufficient: boolean })[] = [];
  async function measure(
    source: Omit<Source, "label">,
    span: Span,
    external = false,
  ) {
    const ref = external ? feedback : undefined;
    // A pinned dry clip may cover only the target. Adjacent and holdout
    // windows use the unedited full render on the same project clock.
    const dry =
      span.startSeconds === focus.startSeconds &&
      span.endSeconds === focus.endSeconds
        ? (plan.dryBaseline ?? base)
        : base;
    const reference = ref
      ? {
          ...ref.reference,
          startSeconds: ref.referenceStartSeconds,
          endSeconds:
            ref.referenceStartSeconds + (span.endSeconds - span.startSeconds),
        }
      : { ...base, ...span };
    active();
    const result = comparison.parse(
      await call("sv_query", {
        action: "compare_vocal_performance",
        args: {
          reference,
          candidate: { ...source, ...span },
          timbreBaseline: { ...dry, ...span },
          rightsConfirmed,
          quality: true,
          matchScope: ref?.matchScope ?? "sameLyrics",
          alignment: ref?.alignment ?? "timeline",
          ...(ref ? { referenceKind: ref.referenceKind } : {}),
        },
      }),
    );
    requireState(
      result.timbre.baselineFingerprint === dry.expectedFileFingerprint,
      "Timbre baseline changed.",
    );
    return result;
  }
  function withinGuard({ timbre: t }: Measurement) {
    return (
      !guard ||
      (t.reliable &&
        t.distanceDb != null &&
        t.distanceDb <= guard.maxDistanceDb &&
        t.p90Db != null &&
        t.p90Db <= guard.maxP90Db &&
        t.coverage !== undefined &&
        t.coverage >= guard.minCoverage)
    );
  }
  const acoustics =
    feedback && isAcousticGoal(feedback.metric)
      ? acousticFeedback(
          {
            minPairs: feedback.minUsableFrames!,
            minVoicedCoverage: feedback.minUsableCoverage!,
            goals: [feedback],
            candidateKind: feedback.candidateKind,
            referenceKind: feedback.referenceKind,
          },
          call,
        )
      : undefined;
  async function score(source: Omit<Source, "label">) {
    if (!feedback) return null;
    const { metric, target, tolerance } = feedback;
    const { summary, quality, rawAndFiltered } = await measure(
      source,
      focus,
      true,
    );
    let value = summary[metric];
    if (acoustics) {
      value = null;
      if (
        supportsAcousticGoals(
          quality,
          rawAndFiltered?.filtered,
          feedback.minUsableFrames!,
          feedback.minUsableCoverage!,
        )
      ) {
        active();
        const measured = await acoustics(
          {
            ...feedback.reference,
            startSeconds: feedback.referenceStartSeconds,
            endSeconds:
              feedback.referenceStartSeconds +
              (focus.endSeconds - focus.startSeconds),
          },
          { ...source, ...focus },
        );
        value = measured[metric];
      }
    }
    const axis = metric === "firstVoicedDeltaSeconds" ? "rhythm" : "dynamics";
    const valid =
      quality.canUseFor[axis] === "yes" &&
      quality.voiceReliability !== "stereoPitchConflict" &&
      !quality.discarded?.stereoPitchConflict &&
      quality.timeAlignment !== "conflict" &&
      quality.timeAlignment !== "review" &&
      typeof value === "number" &&
      Number.isFinite(value);
    const loss =
      valid && typeof value === "number"
        ? Math.abs(value - target) / tolerance
        : null;
    return {
      metric,
      value: typeof value === "number" ? value : null,
      quality,
      loss: Number.isFinite(loss) ? loss : null,
    };
  }
  if (plan.dryBaseline) {
    requireState(
      withinGuard(await measure(base, focus)),
      "Baseline render failed the dry timbre guard.",
    );
  }
  const baselineFeedback = await score(base);
  async function evaluate({ label, ...source }: Source) {
    let timbrePassed = true;
    let holdoutsPassed = true;
    for (const { role, bound, ...span } of windows) {
      const result = await measure(source, span);
      if (role === "target") timbrePassed = withinGuard(result);
      if (bound !== undefined) {
        const delta = result.summary.rmsDeltaDb;
        if (
          result.quality.canUseFor.dynamics !== "yes" ||
          typeof delta !== "number" ||
          !Number.isFinite(delta) ||
          Math.abs(delta) > bound
        )
          holdoutsPassed = false;
      }
      evidence.push({
        label,
        role,
        ...span,
        ...result,
        insufficient:
          !result.timbre.reliable ||
          Object.values(result.quality.canUseFor).some((v) => v !== "yes"),
      });
    }
    const measured = await score(source);
    const improvement =
      timbrePassed &&
      holdoutsPassed &&
      measured?.loss != null &&
      baselineFeedback?.loss != null
        ? baselineFeedback.loss - measured.loss
        : null;
    return {
      feedback: measured,
      timbrePassed: guard ? timbrePassed : null,
      holdoutsPassed: plan.holdouts?.length ? holdoutsPassed : null,
      improvement,
      stop:
        !!feedback?.stopOnTarget &&
        improvement !== null &&
        improvement > 0 &&
        measured?.loss != null &&
        measured.loss <= 1,
    };
  }
  return { evidence, baselineFeedback, evaluate };
}
