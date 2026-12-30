import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { audioWindow } from "../actions/audio-contract.js";
import { midiPitchSchema, phonemeAttributeSchema } from "../actions/schemas.js";
import { digest } from "../diction/phrase.js";
import { requireState } from "./contract.js";
import { matchesValue } from "./target.js";

const index = z.number().int().positive();
const position = z.number().int().nonnegative();
const point = z.strictObject({ position, value: z.number() });
// The executor checks its live ranges on forward and inverse previews.
const attributes = phonemeAttributeSchema.strict();
const phoneField = z.enum(["leftOffset", "strength"]);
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
const variant = z
  .strictObject({
    noteEdits: z.array(edit).min(1).max(64).optional(),
    // Replace interior points. The original boundary values are pinned automatically.
    loudness: z.array(point).min(1).max(512).optional(),
  })
  .refine((v) => v.noteEdits || v.loudness);
const local = z
  .string()
  .refine((p) => path.isAbsolute(p) && !/^[\\/]{2}|\0/u.test(p));
const canonical = (p: string) => path.resolve(p).normalize("NFC").toLowerCase();

function unique(values: readonly unknown[]) {
  return new Set(values).size === values.length;
}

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
      .array(z.enum(["detune", "strength", "leftOffset", "loudness"]))
      .min(1)
      .max(4),
    candidates: z.tuple([variant, variant]),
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
      unique(p.allowed) &&
      p.candidates.every((candidate) => {
        const edits = candidate.noteEdits ?? [];
        return (
          unique(edits.map((e) => e.noteIndex)) &&
          (!candidate.loudness ||
            (p.allowed.includes("loudness") &&
              candidate.loudness.every(
                (point, i, points) =>
                  point.position > (points[i - 1]?.position ?? 0),
              ))) &&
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
  parameter: z.literal("loudness"),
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
  parameter: z.literal("loudness"),
  interpolation: z.literal("native"),
  sampleCount: z.literal(2),
  samples: z.tuple([point, point]),
});
export interface PhraseState {
  phrase: Omit<z.output<typeof phraseRead>, "contextId">;
  curve: z.output<typeof curveRead>;
  boundaries: z.output<typeof samplesRead>["samples"];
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
  return {
    rangeBegin: first.onset,
    rangeEnd: last.onset + last.duration,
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
  if (candidate.loudness) {
    const c = expected.curve;
    const [min, max] = c.definition.range;
    const points = candidate.loudness;
    requireState(
      min <= max &&
        [...c.points.filter(inside), ...expected.boundaries].every(
          (p) => p.value >= min && p.value <= max,
        ),
      "Unrestorable loudness range.",
    );
    for (const boundary of expected.boundaries) {
      const existing = c.points.find((p) => p.position === boundary.position);
      requireState(
        !existing || existing.value === boundary.value,
        "Inconsistent boundary value.",
      );
    }
    requireState(
      plan.allowed.includes("loudness") &&
        c.interpolation.toLowerCase() === "linear" &&
        points.every(
          (p, i) =>
            p.position > (points[i - 1]?.position ?? rangeBegin) &&
            p.position < rangeEnd &&
            p.value >= min &&
            p.value <= max,
        ),
      "Use authorized, ordered interior points on a linear loudness curve.",
    );
    c.points = [
      ...c.points.filter((p) => !inside(p)),
      ...expected.boundaries,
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
    ...(candidate.loudness
      ? {
          automations: [
            {
              parameter: "loudness",
              clearMode: "range",
              rangeBegin,
              rangeEnd,
              points: state.curve.points.filter(inside),
            },
          ],
        }
      : {}),
  });
  return {
    expected,
    apply: args(expected),
    restore: args(original),
    impact: {
      noteIndices: [...touched],
      loudness: candidate.loudness ? { rangeBegin, rangeEnd } : null,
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
  const previous = new Map(
    before.curve.points.map((p) => [p.position, p.value]),
  );
  // A newly inserted anchor can be stored as float32. Its sample must
  // exactly agree with the point, and existing anchors remain immutable.
  for (const [i, boundary] of check.boundaries.entries()) {
    const wanted = expected.boundaries[i]!;
    if (
      previous.has(wanted.position) ||
      !expected.curve.points.some((p) => p.position === wanted.position)
    )
      continue;
    const anchor = check.curve.points.find(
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
  check.curve.points.forEach((p, i) => {
    const want = expected.curve.points[i];
    if (
      want &&
      previous.get(p.position) !== want.value &&
      p.value === Math.fround(want.value)
    )
      p.value = want.value;
  });
  requireState(
    digest(check) === digest(expected),
    "Phrase readback differs from the planned state.",
  );
}
