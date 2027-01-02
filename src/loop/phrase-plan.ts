import { acousticMetrics, isAcousticGoal } from "./acoustic-goals.js";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { referenceKinds, matchScopes } from "../audio/voice-types.js";
import {
  audioWindow,
  waveSource,
  timelineWindow,
} from "../actions/audio-contract.js";
import { midiPitchSchema, phonemeAttributeSchema } from "../actions/schemas.js";
import { digest } from "../diction/phrase.js";
import { requireState } from "./contract.js";
import { matchesValue } from "./target.js";

const index = z.number().int().positive();
const position = z.number().int().nonnegative();
const point = z.strictObject({ position, value: z.number() });
// The executor checks its live ranges on forward and inverse previews.
const attributes = phonemeAttributeSchema.strict();
const phoneField = z.enum(["leftOffset", "strength", "activity", "position"]);
const edit = z
  .strictObject({
    noteIndex: index,
    detune: z.number().optional(),
    phonemes: z
      .array(
        z.strictObject({
          phonemeIndex: index,
          field: phoneField,
          value: z.number(),
        }),
      )
      .min(1)
      .max(256)
      .optional(),
  })
  .refine((e) => e.detune !== undefined || e.phonemes);
const parameter = z.union([
  z.enum([
    "loudness",
    "tension",
    "breathiness",
    "mouthOpening",
    "vibratoEnv",
    "toneShift",
    "voicing",
  ]),
  z
    .string()
    .max(200)
    .regex(/^vocalMode_\S(?:[^\x00-\x1f]*\S)?$/u),
]);
const points = z.array(point).min(1).max(512);
const variant = z
  .strictObject({
    noteEdits: z.array(edit).min(1).max(64).optional(),
    // Replace interior points. The original boundary values are pinned automatically.
    loudness: points.optional(),
    automations: z
      .array(z.strictObject({ parameter, points }))
      .min(1)
      .max(32)
      .optional(),
  })
  .refine((v) => v.noteEdits || v.loudness || v.automations);
const local = z
  .string()
  .refine((p) => path.isAbsolute(p) && !/^[\\/]{2}|\0/u.test(p));
const canonical = (p: string) => path.resolve(p).normalize("NFC").toLowerCase();

function unique(values: readonly unknown[]) {
  return new Set(values).size === values.length;
}

function updates(v: z.output<typeof variant>) {
  return [
    ...(v.automations ?? []),
    ...(v.loudness ? [{ parameter: "loudness", points: v.loudness }] : []),
  ];
}

// Guard the same pitch and gender lanes for every candidate, including legacy edits.
export function trialParameters(candidates: z.output<typeof variant>[]) {
  return [
    ...new Set([
      "loudness",
      "pitchDelta",
      "gender",
      ...candidates.flatMap((v) => updates(v).map((a) => a.parameter)),
    ]),
  ];
}

const pinned = waveSource.extend({
  filePath: local.refine((p) => /\.wav$/iu.test(p)),
});
const drift = z.strictObject({
  maxDistanceDb: z.number().nonnegative(),
  maxP90Db: z.number().nonnegative(),
  minCoverage: z.number().min(0).max(1),
});
const feedback = z.strictObject({
  reference: pinned,
  referenceStartSeconds: z.number().nonnegative(),
  referenceKind: z.enum(referenceKinds).default("unknown"),
  candidateKind: z.literal("drySolo").optional(),
  matchScope: z.enum(matchScopes).default("unknown"),
  alignment: z.enum(["timeline", "lag", "elastic"]).default("timeline"),
  metric: z.enum([
    "rmsDeltaDb",
    "dynamicsCorrelation",
    "firstVoicedDeltaSeconds",
    ...acousticMetrics,
  ]),
  target: z.number(),
  tolerance: z.number().positive(),
  stopOnTarget: z.boolean().default(false),
  minUsableFrames: z.number().int().min(3).optional(),
  minUsableCoverage: z.number().positive().max(1).optional(),
});
export const phraseTrialSchema = z
  .strictObject({
    ...audioWindow,
    projectFile: local,
    originalProjectFile: local,
    isolatedProjectConfirmed: z.literal(true),
    outputDirectory: local,
    suffix: z
      .string()
      .min(1)
      .refine((v) => v.trim().length > 0 && !/[\\/\0]/u.test(v)),
    timeoutMs: z.number().int().min(500).max(300000).default(30000),
    trackIndex: index,
    groupIndex: index,
    firstNote: index,
    lastNote: index,
    allowed: z
      .array(z.union([parameter, z.literal("detune"), phoneField]))
      .min(1)
      .max(32),
    candidates: z.array(variant).min(1).max(8),
    automationRange: z
      .strictObject({ rangeBegin: position, rangeEnd: position })
      .optional(),
    renderBudget: z.number().int().min(2).max(9).optional(),
    voicingIssueConfirmed: z.literal(true).optional(),
    expectedRetakes: z
      .array(
        z.strictObject({
          noteIndex: index,
          takeCount: position,
          trackedTakeIds: z.array(index).refine(unique),
        }),
      )
      .min(1)
      .max(64)
      .optional(),
    feedback: feedback.optional(),
    dryBaseline: pinned.optional(),
    timbreGuard: drift.optional(),
    holdouts: z
      .array(
        z.strictObject({
          ...timelineWindow,
          maxRmsDeltaDb: z.number().nonnegative(),
        }),
      )
      .max(4)
      .optional(),
  })
  .refine(
    (p) =>
      canonical(p.projectFile) !== canonical(p.originalProjectFile) &&
      p.firstNote <= p.lastNote &&
      p.lastNote - p.firstNote < 64 &&
      p.endSeconds - p.startSeconds >= 0.4 &&
      p.endSeconds - p.startSeconds <= 30,
    "Use a distinct experiment, an ordered note span and a 0.4–30 second listening window.",
  )
  .refine(
    (p) =>
      !p.feedback ||
      !isAcousticGoal(p.feedback.metric) ||
      (!!p.timbreGuard &&
        p.feedback.referenceKind === "solo" &&
        p.feedback.candidateKind === "drySolo" &&
        p.feedback.matchScope === "sameLyrics" &&
        p.feedback.alignment === "timeline" &&
        !!p.feedback.minUsableFrames &&
        !!p.feedback.minUsableCoverage),
    "Acoustic feedback requires aligned solo takes, timbre limits and usable frame thresholds.",
  )
  .refine(
    (p) =>
      unique(p.allowed) &&
      (p.renderBudget === undefined ||
        p.renderBudget >= p.candidates.length + 1) &&
      (p.candidates.length <= 2 || p.renderBudget !== undefined) &&
      trialParameters(p.candidates).length <= 32 &&
      (!p.dryBaseline || !!p.timbreGuard) &&
      (!p.expectedRetakes ||
        (unique(p.expectedRetakes.map((t) => t.noteIndex)) &&
          p.expectedRetakes.every(
            (t) => t.noteIndex >= p.firstNote && t.noteIndex <= p.lastNote,
          ))) &&
      (p.holdouts ?? []).every(
        (h, i, all) =>
          h.startSeconds >= (all[i - 1]?.endSeconds ?? p.startSeconds) &&
          h.endSeconds > h.startSeconds &&
          h.endSeconds <= p.endSeconds,
      ) &&
      p.candidates.every((candidate) => {
        const edits = candidate.noteEdits ?? [];
        return (
          unique(edits.map((e) => e.noteIndex)) &&
          unique(updates(candidate).map((a) => a.parameter)) &&
          updates(candidate).every(
            (a) =>
              p.allowed.includes(a.parameter) &&
              (a.parameter !== "voicing" || p.voicingIssueConfirmed) &&
              a.points.every(
                (point, i, pts) => point.position > (pts[i - 1]?.position ?? 0),
              ),
          ) &&
          edits.every(
            (e) =>
              e.noteIndex >= p.firstNote &&
              e.noteIndex <= p.lastNote &&
              (e.detune === undefined || p.allowed.includes("detune")) &&
              (!e.phonemes ||
                (unique(e.phonemes.map((a) => a.phonemeIndex + a.field)) &&
                  e.phonemes.every((a) => p.allowed.includes(a.field)))),
          )
        );
      }),
    "Duplicate, unordered, out-of-scope or unauthorized trial edits.",
  );
export type PhraseTrialPlan = z.output<typeof phraseTrialSchema>;

// Only inspect metadata. Bind both paths to their file identities for the whole trial.
export async function projectIdentity(plan: PhraseTrialPlan) {
  async function identify(file: string) {
    const resolved = await realpath(file);
    const info = await stat(file, { bigint: true });
    requireState(
      info.isFile() && info.ino > 0n,
      "Cannot identify a regular project file.",
    );
    return { path: canonical(resolved), key: `${info.dev}:${info.ino}` };
  }
  const original = await identify(plan.originalProjectFile);
  const experiment = await identify(plan.projectFile);
  requireState(
    original.path !== experiment.path && original.key !== experiment.key,
    "The original and experiment must be distinct files.",
  );
  return digest({ original, experiment });
}

const locator = { trackIndex: index, groupIndex: index };
const geometry = {
  noteIndex: index,
  onset: position,
  duration: index,
  pitch: midiPitchSchema,
  absoluteOnsetSeconds: z.number(),
  absoluteEndSeconds: z.number(),
  lyrics: z.string(),
};
const handle = z.string().min(1);
export const phraseRead = z.strictObject({
  contextId: handle,
  ...locator,
  noteCount: index,
  hasMore: z.literal(false),
  coverage: z.literal("complete_overlap"),
  coordinates: z.looseObject({
    sampledRange: z.looseObject({
      beginGroupPosition: z.number().int(),
      endGroupPosition: position,
    }),
  }),
  pitchControls: z.array(z.record(z.string(), z.unknown())),
  notes: z
    .array(
      z.looseObject({
        ...geometry,
        detune: z.number().default(0),
        computedPhonemes: z.string().nullish(),
        phonemeAttributes: z.array(attributes).max(256).optional(),
      }),
    )
    .min(1)
    .max(72),
});

// Compact phrase reads omit raw attributes, retakes and pitchAutoMode.
// Request the exact same note page and retain all non-editable state in the lock.
const rawNote = z.strictObject({
  ...geometry,
  detune: z.number(),
  pitchAutoMode: z.boolean(),
  musicalType: z.string(),
  retakeCount: position,
  rapAccent: z.string().optional(),
  languageOverride: z.string(),
  phonemes: z.string(),
  attributes: z.looseObject({
    phonemes: z.array(attributes).max(256).optional(),
  }),
});
export const protectedNoteFields = Object.keys(rawNote.shape);
export const trackRead = z.strictObject({
  projectFile: handle,
  trackIndex: index,
  hasMore: z.literal(false),
  track: z.looseObject({
    trackIndex: index,
    name: z.string(),
    bounced: z.boolean(),
  }),
  groups: z.tuple([
    z.looseObject({
      ...locator,
      contextId: handle,
      noteCount: index,
      returnedNoteOffset: position,
      returnedNoteCount: index,
      hasMore: z.boolean(),
      instrumental: z.literal(false),
      muted: z.boolean(),
      timeOffset: z.number().int(),
      pitchOffset: z.number(),
      voice: z.record(z.string(), z.unknown()),
      notes: z.array(rawNote).min(1).max(72),
    }),
  ]),
});

export function protectedState(
  plan: PhraseTrialPlan,
  phrase: PhraseState["phrase"],
  page: z.output<typeof trackRead>,
) {
  const { contextId, notes, ...group } = page.groups[0];
  const offset = phrase.notes[0]!.noteIndex - 1;
  requireState(
    page.projectFile === plan.projectFile &&
      page.trackIndex === plan.trackIndex &&
      page.track.trackIndex === plan.trackIndex &&
      group.trackIndex === plan.trackIndex &&
      group.groupIndex === plan.groupIndex &&
      group.noteCount === phrase.noteCount &&
      group.returnedNoteOffset === offset &&
      group.returnedNoteCount === notes.length &&
      notes.length === phrase.notes.length &&
      offset + notes.length <= group.noteCount &&
      group.hasMore === offset + notes.length < group.noteCount,
    "Inconsistent protected note page.",
  );
  const locked = notes.map(
    ({ detune, attributes: { phonemes, ...other }, ...raw }, i) => {
      const compact = phrase.notes[i]!;
      requireState(
        Object.keys(geometry).every(
          (k) => raw[k as keyof typeof geometry] === compact[k],
        ) &&
          detune === compact.detune &&
          raw.phonemes === (compact.phonemeSequence ?? "") &&
          raw.languageOverride === (compact.languageOverride ?? "") &&
          digest(phonemes ?? []) === digest(compact.phonemeAttributes ?? []),
        "Phrase and protected notes disagree.",
      );
      return { ...raw, attributes: other };
    },
  );
  return { contextId, lock: { track: page.track, group, locked } };
}

export const curveRead = z.strictObject({
  ...locator,
  interpolation: handle,
  parameter: handle,
  totalPointCount: position,
  pointCount: position,
  points: z.array(point).max(4096),
  definition: z.looseObject({ range: z.tuple([z.number(), z.number()]) }),
  returnedRange: z.strictObject({
    beginPosition: position,
    endPosition: position,
  }),
});
export const samplesRead = z.strictObject({
  ...locator,
  parameter: handle,
  interpolation: z.literal("native"),
  sampleCount: z.literal(2),
  samples: z.tuple([point, point]),
});
export interface PhraseState {
  phrase: Omit<z.output<typeof phraseRead>, "contextId">;
  lanes: Record<
    string,
    {
      curve: z.output<typeof curveRead>;
      boundaries: z.output<typeof samplesRead>["samples"];
    }
  >;
  retakes: {
    noteIndex: number;
    takeCount: number;
    trackedTakeIds?: number[];
  }[];
  locked: string;
}

export function targetRange(
  plan: PhraseTrialPlan,
  phrase: PhraseState["phrase"],
) {
  const { notes, trackIndex, groupIndex } = phrase;
  const first = notes.find((n) => n.noteIndex === plan.firstNote);
  const last = notes.find((n) => n.noteIndex === plan.lastNote);
  requireState(
    first &&
      last &&
      trackIndex === plan.trackIndex &&
      groupIndex === plan.groupIndex &&
      (plan.holdouts ?? []).every(
        (h) =>
          h.endSeconds <= first.absoluteOnsetSeconds ||
          h.startSeconds >= last.absoluteEndSeconds,
      ) &&
      first.absoluteOnsetSeconds >= plan.startSeconds &&
      last.absoluteEndSeconds <= plan.endSeconds &&
      notes.every(
        (n, i) =>
          n.noteIndex <= phrase.noteCount &&
          Number.isSafeInteger(n.onset + n.duration) &&
          n.absoluteOnsetSeconds < n.absoluteEndSeconds &&
          n.absoluteOnsetSeconds <= plan.endSeconds &&
          n.absoluteEndSeconds >= plan.startSeconds &&
          (i === 0 ||
            (notes[i - 1]!.noteIndex + 1 === n.noteIndex &&
              notes[i - 1]!.absoluteEndSeconds <= n.absoluteOnsetSeconds &&
              notes[i - 1]!.onset + notes[i - 1]!.duration <= n.onset)),
      ),
    "Require complete, non-overlapping target notes inside the protected window.",
  );
  const rangeBegin = plan.automationRange?.rangeBegin ?? first.onset;
  const rangeEnd = plan.automationRange?.rangeEnd ?? last.onset + last.duration;
  requireState(
    rangeBegin >= first.onset &&
      rangeEnd <= last.onset + last.duration &&
      rangeEnd > rangeBegin,
    "Automation range must stay within the protected notes.",
  );
  return {
    rangeBegin,
    rangeEnd,
    startSeconds: first.absoluteOnsetSeconds,
    endSeconds: last.absoluteEndSeconds,
  };
}

export function compileVariant(
  plan: PhraseTrialPlan,
  original: PhraseState,
  candidate: PhraseTrialPlan["candidates"][number],
) {
  const expected = structuredClone(original);
  const touched = new Set<number>();
  const edits = (candidate.noteEdits ?? []).map(
    ({ noteIndex, detune, phonemes }) => {
      const n = expected.phrase.notes.find(
        (note) => note.noteIndex === noteIndex,
      );
      requireState(
        n &&
          noteIndex >= plan.firstNote &&
          noteIndex <= plan.lastNote &&
          !touched.has(noteIndex),
        "Duplicate or protected note.",
      );
      touched.add(noteIndex);
      if (detune !== undefined) {
        requireState(
          plan.allowed.includes("detune"),
          "Detune is not authorized.",
        );
        n.detune = detune;
      }
      if (phonemes) {
        const attrs = n.phonemeAttributes;
        requireState(
          attrs &&
            attrs.length <= 256 &&
            attrs.length ===
              n.computedPhonemes?.trim().split(/\s+/u).filter(Boolean).length &&
            attrs.every((a) => attributes.safeParse(a).success),
          "Require a complete restorable phoneme array.",
        );
        const seen = new Set<string>();
        for (const { phonemeIndex, field, value } of phonemes) {
          const key = phonemeIndex + field;
          const attr = attrs[phonemeIndex - 1];
          requireState(
            attr &&
              Object.hasOwn(attr, field) &&
              plan.allowed.includes(field) &&
              !seen.has(key),
            "Missing, duplicate or unauthorized phoneme field.",
          );
          seen.add(key);
          attr[field] = value;
          attributes.parse(attr);
        }
      }
      return { noteIndex, detune, phonemes };
    },
  );
  const { rangeBegin, rangeEnd } = targetRange(plan, original.phrase);
  const inside = (p: z.output<typeof point>) =>
    p.position >= rangeBegin && p.position <= rangeEnd;
  const changes = updates(candidate);
  for (const { parameter, points } of changes) {
    const lane = expected.lanes[parameter];
    requireState(lane, "Missing automation lane.");
    const { curve: c, boundaries } = lane;
    const [min, max] = c.definition.range;
    requireState(
      min <= max &&
        [...c.points.filter(inside), ...boundaries].every(
          (p) => p.value >= min && p.value <= max,
        ),
      "Unrestorable automation range.",
    );
    for (const boundary of boundaries) {
      const existing = c.points.find((p) => p.position === boundary.position);
      requireState(
        !existing || existing.value === boundary.value,
        "Inconsistent boundary value.",
      );
    }
    requireState(
      plan.allowed.includes(parameter) &&
        (c.interpolation.toLowerCase() === "linear" ||
          (c.interpolation.toLowerCase() === "cubic" &&
            c.totalPointCount === 0 &&
            boundaries.every((p) => p.value === c.definition.defaultValue))) &&
        points.every(
          (p, i) =>
            p.position > (points[i - 1]?.position ?? rangeBegin) &&
            p.position < rangeEnd &&
            p.value >= min &&
            p.value <= max,
        ),
      "Use authorized, in-range, ordered interior points on a linear or empty cubic curve.",
    );
    c.points = [
      ...c.points.filter((p) => !inside(p)),
      ...boundaries,
      ...points,
    ].sort((a, b) => a.position - b.position);
    c.totalPointCount += c.points.length - c.pointCount;
    c.pointCount = c.points.length;
    requireState(
      c.pointCount <= 4096,
      "Candidate exceeds the curve readback limit.",
    );
  }
  requireState(
    digest(expected) !== digest(original),
    "Candidate equals baseline.",
  );
  const args = (state: PhraseState) => ({
    expectedProjectFile: plan.projectFile,
    summary: state === original ? "Restore phrase trial" : "Apply phrase trial",
    ...(edits.length
      ? {
          noteEdits: edits.map(({ noteIndex, detune, phonemes }) => {
            const n = state.phrase.notes.find(
              (note) => note.noteIndex === noteIndex,
            )!;
            return {
              noteIndex,
              ...(detune !== undefined
                ? { changes: { detune: n.detune } }
                : {}),
              ...(phonemes
                ? { phonemeChanges: { phonemeAttributes: n.phonemeAttributes } }
                : {}),
            };
          }),
        }
      : {}),
    ...(changes.length
      ? {
          automations: changes.map(({ parameter }) => ({
            parameter,
            clearMode: "range",
            rangeBegin,
            rangeEnd,
            points: state.lanes[parameter]!.curve.points.filter(inside),
          })),
        }
      : {}),
  });
  return {
    expected,
    apply: args(expected),
    restore: args(original),
    impact: {
      noteIndices: [...touched],
      automations: changes.map(({ parameter, points }) => ({
        parameter,
        rangeBegin,
        rangeEnd,
        interiorPoints: points.length,
      })),
      loudness: changes.some((a) => a.parameter === "loudness")
        ? { rangeBegin, rangeEnd }
        : null,
      restorable: true,
    },
  };
}

// Permit host float rounding only on fields changed by this particular write.
// Subsequent reads must match the actual verified snapshot exactly.
export function verifyTransition(
  before: PhraseState,
  expected: PhraseState,
  actual: PhraseState,
) {
  const check = structuredClone(actual);
  function normalize(old: number | undefined, wanted: number, got: number) {
    return old !== wanted && matchesValue(wanted, got) ? wanted : got;
  }
  for (const [i, n] of check.phrase.notes.entries()) {
    const want = expected.phrase.notes[i],
      old = before.phrase.notes[i];
    if (!want || !old) continue;
    n.detune = normalize(old.detune, want.detune, n.detune);
    n.phonemeAttributes?.forEach((a, j) => {
      for (const k of Object.keys(a) as (keyof typeof a)[]) {
        const v = want.phonemeAttributes?.[j]?.[k];
        if (v !== undefined)
          a[k] = normalize(old.phonemeAttributes?.[j]?.[k], v, a[k]!);
      }
    });
  }
  for (const [parameter, lane] of Object.entries(check.lanes)) {
    const wantedLane = expected.lanes[parameter];
    requireState(
      wantedLane && before.lanes[parameter],
      "Unexpected automation.",
    );
    const previous = new Map(
      before.lanes[parameter]!.curve.points.map((p) => [p.position, p.value]),
    );
    // A newly inserted anchor can be stored as float32. Its sample must
    // exactly agree with the point, and existing anchors remain immutable.
    for (const [i, boundary] of lane.boundaries.entries()) {
      const wanted = wantedLane.boundaries[i]!;
      if (
        previous.has(wanted.position) ||
        !wantedLane.curve.points.some((p) => p.position === wanted.position)
      )
        continue;
      const anchor = lane.curve.points.find(
        (p) => p.position === wanted.position,
      );
      requireState(
        anchor &&
          boundary.value === anchor.value &&
          (anchor.value === wanted.value ||
            anchor.value === Math.fround(wanted.value)),
        "Unexpected boundary drift.",
      );
      boundary.value = wanted.value;
    }
    lane.curve.points.forEach((p, i) => {
      const want = wantedLane.curve.points[i];
      if (
        want &&
        previous.get(p.position) !== want.value &&
        p.value === Math.fround(want.value)
      )
        p.value = want.value;
    });
  }
  requireState(
    digest(check) === digest(expected),
    "Phrase readback differs from the planned state.",
  );
}
