import { createHash } from "node:crypto";
import { z } from "zod";
import { BridgeError, sessionChangedError } from "../errors.js";
import type { FileIpcClient } from "../ipc/file-ipc-client.js";
import { scoreNote, type Locator, type Score, type Note } from "./contract.js";

export const digest = (value: unknown) =>
  createHash("sha256")
    .update(
      JSON.stringify(value, (_key, v: unknown) =>
        v && typeof v === "object" && !Array.isArray(v)
          ? Object.fromEntries(
              Object.entries(v).sort(([a], [b]) =>
                a < b ? -1 : a > b ? 1 : 0,
              ),
            )
          : v,
      ),
    )
    .digest("hex");
export function ensure(
  ok: unknown,
  message: string,
  code = "INVALID_ARGUMENT",
): asserts ok {
  if (!ok) throw new BridgeError(message, code);
}
const index = z.number().int().positive();
const project = z.object({
  fileName: z.string(),
  quarterBlicks: index,
  playback: z.object({ status: z.string() }),
});
const axis = z.object({
  tempoMarks: z.array(z.object({ position: z.number(), bpm: z.number() })),
  tempoMarkCount: index,
});
const hostPhrase = z.object({
  trackIndex: index,
  groupIndex: index,
  groupUuid: z.string().min(1),
  noteCount: index,
  hasMore: z.boolean(),
  scope: z.object({ source: z.string() }),
  notes: z.array(
    z.object({
      noteIndex: index,
      lyrics: z.string(),
      onset: z.number(),
      duration: index,
      absoluteOnsetSeconds: z.number(),
      absoluteEndSeconds: z.number(),
      absolutePitch: z.number(),
      detune: z.number().optional(),
      phonemeSequence: z.string().optional(),
      languageOverride: z.string().optional(),
      phonesetOverride: z.unknown().optional(),
      evenSyllableDuration: z.unknown().optional(),
      computedPhonemes: z.string().nullish(),
      phonemeAttributes: z.array(z.record(z.string(), z.number())).optional(),
      fingerprint: z.string().min(1),
    }),
  ),
  coordinates: z.object({ timeOffset: z.number(), pitchOffset: z.number() }),
  voice: z.object({ referenceFingerprint: z.string().min(1) }).passthrough(),
  pitchControls: z.array(z.unknown()),
  automation: z.array(z.unknown()),
});
export type HostPhrase = Omit<z.output<typeof hostPhrase>, "scope">;
export interface LivePhrase {
  session: string;
  fileName: string;
  stopped: boolean;
  host: HostPhrase;
}
export interface Phrase {
  score: Score;
  selected: number[];
  stateId: string;
  live?: LivePhrase;
}
function neighbors(
  selected: number[],
  size: number,
  context: Locator["contextNotes"],
) {
  const indices = new Set<number>();
  for (const n of selected)
    for (
      let i = Math.max(1, n - context.before);
      i <= Math.min(size, n + context.after);
      i++
    )
      indices.add(i);
  return [...indices].sort((a, b) => a - b);
}
function selectedScore(input: Locator, score: Score) {
  const all = new Set(score.notes.map((n) => n.noteIndex));
  ensure(all.size === score.notes.length, "Duplicate notes in score excerpt.");
  const selected = input.noteIndices ?? [...all];
  ensure(
    selected.every((i) => all.has(i)),
    "Missing requested note in score excerpt.",
  );
  const scope = new Set(
    neighbors(selected, Math.max(...all), input.contextNotes),
  );
  const notes = score.notes
    .filter((n) => scope.has(n.noteIndex))
    .sort((a, b) => a.noteIndex - b.noteIndex);
  ensure(
    notes.every((n, i) => !i || n.onset >= notes[i - 1]!.onset),
    "Provide notes in score order.",
  );
  const subset = { ...score, notes };
  return { score: subset, selected, stateId: digest(subset) };
}
const include = [
  "notes",
  "coordinates",
  "voice",
  "pitchControls",
  "automation",
];
/** Read the selection only once. Freeze its exact indices and UUID for subsequent reads. */
export async function readPhrase(
  client: FileIpcClient,
  input: Locator,
): Promise<Phrase> {
  if (input.score) {
    ensure(
      input.trackIndex === undefined && input.groupIndex === undefined,
      "Choose an offline score or a live Group.",
    );
    return selectedScore(input, input.score);
  }
  ensure(
    input.trackIndex !== undefined || input.groupIndex === undefined,
    "Supply trackIndex with groupIndex.",
  );
  const session = (await client.getStatus()).status?.sessionToken;
  if (!session) throw sessionChangedError();
  const info = project.parse(await client.send("get_project_info"));
  const read = async (args: Record<string, unknown>) =>
    hostPhrase.parse(
      await client.send("get_phrase_context", {
        ...args,
        include,
        limit: 72,
        automationParameters: [
          "loudness",
          "tension",
          "breathiness",
          "gender",
          "pitchDelta",
          "voicing",
          "toneShift",
          "mouthOpening",
        ],
      }),
    );
  let host = await read({
    ...(input.trackIndex
      ? { trackIndex: input.trackIndex, groupIndex: input.groupIndex ?? 1 }
      : {}),
    ...(input.noteIndices
      ? { noteIndices: input.noteIndices }
      : { preferSelectedNotes: true }),
  });
  ensure(
    input.noteIndices || host.scope.source === "selected_notes",
    "Select notes or supply explicit noteIndices.",
    "SELECTION_UNAVAILABLE",
  );
  ensure(
    !host.hasMore && host.notes.length > 0 && host.notes.length <= 64,
    "Select a phrase of 1 to 64 notes.",
  );
  const selected = host.notes.map((n) => n.noteIndex);
  ensure(
    !input.noteIndices ||
      (input.noteIndices.length === selected.length &&
        input.noteIndices.every((i) => selected.includes(i))),
    "Host note scope changed.",
    "SOURCE_MISMATCH",
  );
  const expanded = neighbors(selected, host.noteCount, input.contextNotes);
  if (expanded.length > selected.length) {
    ensure(
      expanded.length <= 72,
      "Split widely spaced selections into smaller phrases.",
    );
    const next = await read({
      trackIndex: host.trackIndex,
      groupIndex: host.groupIndex,
      groupUuid: host.groupUuid,
      noteIndices: expanded,
    });
    ensure(
      next.notes.length === expanded.length &&
        host.notes.every((n) =>
          next.notes.some(
            (m) =>
              m.noteIndex === n.noteIndex && m.fingerprint === n.fingerprint,
          ),
        ),
      "Selection changed while reading neighbors.",
      "SOURCE_MISMATCH",
    );
    host = next;
  }
  const timing = axis.parse(
    await client.send("get_time_axis", { tempoLimit: 1000, measureLimit: 1 }),
  );
  ensure(
    timing.tempoMarkCount === timing.tempoMarks.length,
    "Tempo map is incomplete.",
    "TIMELINE_UNRESOLVED",
  );
  const notes = host.notes.map(
    (n): Note =>
      scoreNote.parse({
        noteIndex: n.noteIndex,
        onset: n.onset,
        duration: n.duration,
        lyrics: n.lyrics,
        pitch: n.absolutePitch,
        phones: n.computedPhonemes?.trim().split(/\s+/u).filter(Boolean) ?? [],
        phonemeAttributes: n.phonemeAttributes,
        continuation: n.lyrics === "+" || n.lyrics === "-",
      }),
  );
  const score = {
    notes,
    groupOffsetBlick: host.coordinates.timeOffset,
    blicksPerQuarter: info.quarterBlicks,
    tempos: timing.tempoMarks,
  };
  // Rechecks use explicit indices even when the original came from a selection.
  // The locator used to read a phrase is not part of its musical state.
  const { scope: _locator, ...frozen } = host;
  const live = {
    session,
    fileName: info.fileName,
    stopped: info.playback.status === "stopped",
    host: frozen,
  };
  const current = await client.getStatus();
  if (!current.connected || current.status?.sessionToken !== session)
    throw sessionChangedError();
  ensure(
    !current.status.projectFile || current.status.projectFile === info.fileName,
    "The project changed during analysis.",
    "SOURCE_MISMATCH",
  );
  const stateId = digest({
    score,
    session,
    fileName: live.fileName,
    host: frozen,
  });
  return { score, selected, live, stateId };
}
