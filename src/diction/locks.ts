import { z } from "zod";
import type { FileIpcClient } from "../ipc/file-ipc-client.js";
import { digest, ensure, type LivePhrase } from "./phrase.js";

const rawNotes = z.object({
  notes: z.array(
    z.object({
      noteIndex: z.number(),
      fingerprint: z.string(),
      attributes: z.record(z.string(), z.unknown()),
    }),
  ),
});
const retake = z.object({
  noteFingerprint: z.string(),
  takeCount: z.number(),
  trackedTakeIds: z.unknown(),
});

/** Exclude the mutable array from the independent lock. Its individual
 * fields are compared to the plan at the host's readback precision. */
export async function lockState(
  client: FileIpcClient,
  live: LivePhrase,
  scope: number[],
) {
  const { host } = live;
  const { trackIndex, groupIndex, groupUuid } = host;
  const target = { trackIndex, groupIndex, groupUuid };
  const mixer = await client.send("get_track_mixer", { trackIndex });
  const locked = [];
  if (scope.length) {
    const raw = rawNotes.parse(
      await client.send("get_note_phoneme_data", {
        ...target,
        noteIndices: scope,
        responseMode: "compact",
        includeRawAttributes: true,
        includeComputedPhonemes: false,
        includeComputedAttributes: false,
      }),
    );
    for (const noteIndex of scope) {
      const note = raw.notes.find((n) => n.noteIndex === noteIndex);
      const take = retake.parse(
        await client.send("get_note_retakes", { ...target, noteIndex }),
      );
      ensure(
        note &&
          note.fingerprint === take.noteFingerprint &&
          note.fingerprint ===
            host.notes.find((n) => n.noteIndex === noteIndex)?.fingerprint,
        "Note state changed during lock verification.",
        "LOCKED_FIELD_CHANGED",
      );
      const { phonemes: _mutable, ...other } = note.attributes;
      locked.push({
        noteIndex,
        other,
        takeCount: take.takeCount,
        trackedTakeIds: take.trackedTakeIds,
      });
    }
  }
  return digest({ mixer, locked });
}
