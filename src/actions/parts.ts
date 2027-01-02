import { z } from "zod";
import { BridgeError, BridgeProtocolError } from "../errors.js";
import type { ActionDependencies } from "./index.js";
import {
  durationSchema,
  indexSchema,
  midiPitchSchema,
  noteCreateSchema,
} from "./schemas.js";

const span = z.strictObject({
  trackIndex: indexSchema,
  groupIndex: indexSchema,
  firstNote: indexSchema,
  lastNote: indexSchema,
});
type Span = z.output<typeof span>;
const validSpan = (s: Span) =>
  s.lastNote >= s.firstNote && s.lastNote - s.firstNote < 512;
const note = z.object({
  noteIndex: indexSchema,
  absoluteOnset: z.number().int(),
  absoluteOnsetSeconds: z.number(),
  absoluteDurationSeconds: z.number().positive(),
  duration: durationSchema,
  absolutePitch: z.number().int(),
  lyrics: z.string(),
});
const page = z.object({
  trackIndex: indexSchema,
  groups: z.tuple([
    z.object({
      groupIndex: indexSchema,
      instrumental: z.literal(false),
      noteCount: indexSchema,
      returnedNoteOffset: z.number().int().nonnegative(),
      returnedNoteCount: indexSchema,
      notes: z.array(note).max(512),
    }),
  ]),
});
const read = { readOnlyHint: true, openWorldHint: false };
const pitchRange = z
  .tuple([midiPitchSchema, midiPitchSchema])
  .refine(([low, high]) => low <= high);

export function registerParts({ actions, client }: ActionDependencies) {
  // Use the reference's project coordinates, including time and pitch offsets.
  // Never forward the source Group locator, guards or Voice to a destination.
  async function readSpan({
    trackIndex,
    groupIndex,
    firstNote,
    lastNote,
  }: Span) {
    const offset = firstNote - 1,
      limit = lastNote - offset;
    const result = page.safeParse(
      await client.send("get_track_notes", {
        trackIndex,
        groupIndex,
        offset,
        limit,
      }),
    );
    if (!result.success)
      throw new BridgeProtocolError("Expected a complete vocal note page.");
    const [group] = result.data.groups;
    if (
      result.data.trackIndex !== trackIndex ||
      group.groupIndex !== groupIndex ||
      group.noteCount < lastNote ||
      group.returnedNoteOffset !== offset ||
      group.returnedNoteCount !== limit ||
      group.notes.length !== limit ||
      group.notes.some(
        (n, i) =>
          n.noteIndex !== firstNote + i ||
          !Number.isSafeInteger(n.absoluteOnset + n.duration),
      )
    )
      throw new BridgeError(
        "Incomplete or mismatched source span.",
        "CONTEXT_SCOPE_MISMATCH",
      );
    return group.notes;
  }

  actions.define(
    "plan_harmony_part",
    {
      title: "Prepare an independent vocal part",
      description:
        "Read 1–512 contiguous notes. Supply a semitone offset or one absolute MIDI pitch per note. Preserve project timing, lyrics and rests. Preview addTrack, create it, then use a fresh writeIntent Context from its empty main Group to preview and apply addNotes. No cloning, Voice transfer or automatic writes.",
      annotations: read,
      inputSchema: span
        .extend({
          name: z.string().trim().min(1).max(200),
          semitones: z.number().int().min(-127).max(127).optional(),
          pitches: z.array(midiPitchSchema).min(1).max(512).optional(),
          pitchRange: pitchRange.optional(),
        })
        .refine(validSpan)
        .refine((s) =>
          s.pitches
            ? s.semitones === undefined &&
              s.pitches.length === s.lastNote - s.firstNote + 1
            : s.semitones !== undefined,
        ),
    },
    async (input) => {
      const source = await readSpan(input);
      const [low, high] = input.pitchRange ?? [0, 127];
      const notes = source.map((n, i) => {
        const onset = n.absoluteOnset;
        const previous = source[i - 1];
        const gap = previous
          ? onset - (previous.absoluteOnset + previous.duration)
          : 0;
        const pitch = input.pitches
          ? input.pitches[i]!
          : n.absolutePitch + input.semitones!;
        if (gap < 0 || onset < 0 || pitch < low || pitch > high)
          throw new BridgeError(
            "Cannot preserve the requested geometry and pitch range.",
            "PART_OUT_OF_RANGE",
          );
        return noteCreateSchema.parse({
          onset,
          duration: n.duration,
          pitch,
          lyrics: n.lyrics,
          ...(gap > 0 && { restBefore: true }),
        });
      });
      return {
        source: span.strip().parse(input),
        addTrack: { action: "add_track", args: { name: input.name } },
        addNotes: {
          action: "add_notes",
          args: {
            grouping: "ensureNonMain",
            requireEmptyTrack: true,
            groupName: input.name,
            notes,
          },
        },
        requiresEmptyMainGroup: true,
        singerIdentity: "unverified",
        undoRecordsIfApplied: 2,
      };
    },
  );

  actions.define(
    "review_transcription",
    {
      title: "Review a transcribed note span",
      description:
        "Inspect 1–512 existing notes after conversion or import. Locate overlaps, rests, missing lyrics and optional duration, leap and pitch-range exceptions. Times are in project seconds. Gaps may be intentional. No audio transcription, correction or project edits.",
      annotations: read,
      inputSchema: span
        .extend({
          minDurationMs: z.number().positive().optional(),
          maxLeapSemitones: z.number().int().nonnegative().optional(),
          pitchRange: pitchRange.optional(),
        })
        .refine(validSpan),
    },
    async (input) => {
      const notes = await readSpan(input);
      const findings = [];
      let gaps = 0,
        overlaps = 0;
      let latestEnd = -Infinity;
      for (const [i, n] of notes.entries()) {
        const previous = notes[i - 1];
        const reasons = [];
        const gap = n.absoluteOnset - latestEnd;
        if (previous && gap > 0) {
          reasons.push("gapBefore");
          gaps++;
        }
        if (gap < 0) {
          reasons.push("overlap");
          overlaps++;
        }
        latestEnd = Math.max(latestEnd, n.absoluteOnset + n.duration);
        if (!n.lyrics.trim()) reasons.push("missingLyrics");
        if (n.absoluteOnset < 0) reasons.push("beforeProjectStart");
        const [low, high] = input.pitchRange ?? [0, 127];
        if (n.absolutePitch < low || n.absolutePitch > high)
          reasons.push("outsidePitchRange");
        const durationMs = n.absoluteDurationSeconds * 1000;
        if (
          input.minDurationMs !== undefined &&
          durationMs < input.minDurationMs
        )
          reasons.push("shortNote");
        const leap = previous
          ? n.absolutePitch - previous.absolutePitch
          : undefined;
        if (
          input.maxLeapSemitones !== undefined &&
          leap !== undefined &&
          Math.abs(leap) > input.maxLeapSemitones
        )
          reasons.push("pitchLeap");
        if (reasons.length)
          findings.push({
            noteIndex: n.noteIndex,
            startSeconds: n.absoluteOnsetSeconds,
            durationMs,
            pitch: n.absolutePitch,
            ...(previous && { gapBlicks: gap, leapSemitones: leap }),
            reasons,
          });
      }
      return {
        source: span.strip().parse(input),
        inspected: notes.length,
        gaps,
        overlaps,
        findings,
      };
    },
  );
}
