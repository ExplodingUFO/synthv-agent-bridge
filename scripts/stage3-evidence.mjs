import { createHash } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";

// Only hash the bounded readbacks. Ephemeral Context IDs and editor focus are
// expected to change across requests and when invoking the native Undo menu.
const volatileKeys = new Set([
  "traceId", "contextId", "cursorToken", "currentEditor", "selectionContext", "selected",
]);

function normalize(value) {
  if (Array.isArray(value)) return value.map(normalize);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort()
    .filter((key) => !volatileKeys.has(key))
    .map((key) => [key, normalize(value[key])]));
}

export function digest(value) {
  return createHash("sha256").update(JSON.stringify(normalize(value))).digest("hex");
}

export function assertCompleteReadback(pages) {
  if (pages.some((page) => page.hasMore === true || page.truncated === true)) {
    throw new Error("Stage 3 fixture exceeds the bounded readback. Use a smaller fixture.");
  }
}

function matches(actual, expected) {
  return typeof expected === "number"
    ? Number.isFinite(actual) && Math.abs(actual - expected) < 1e-6
    : same(actual, expected);
}

function changedTo(before, after, expected) {
  return !matches(before, expected) && matches(after, expected);
}

function targetGroup(state, fixture) {
  const track = state.trackDetails.find((item) => item.trackIndex === fixture.trackIndex);
  return track.groups.find((group) => group.groupIndex === fixture.groupIndex);
}

function countDelta(before, after, amount) {
  return Number.isSafeInteger(before) && after === before + amount;
}

export function generatedRetakeId(before, after, acknowledgedId) {
  const ids = after.trackedTakeIds;
  const id = ids.at(-1);
  if (!countDelta(before.takeCount, after.takeCount, 1) ||
      !Number.isSafeInteger(id) || id < 1 || before.trackedTakeIds.includes(id) ||
      !same(ids.slice(0, -1), before.trackedTakeIds) ||
      (acknowledgedId !== undefined && id !== acknowledgedId)) {
    throw new Error("Stage 3 did not observe the requested effect for generate_note_retake.");
  }
  return id;
}

function expectedEffect(action, before, after, fixture, args, outcome) {
  const track = (state, index) => state.tracks.tracks.find((item) => item.trackIndex === index);
  const libraryGroup = (state, index) => state.groups.groups.find((item) => item.libraryIndex === index);
  const group = (state) => targetGroup(state, fixture);
  const note = (state, index) => group(state).notes.find((item) => item.noteIndex === index);
  const controls = (state) => state.pitchControls.pitchControls;
  const points = (state) => state.automations[args.parameter].points;

  switch (action) {
    case "set_time_axis": {
      const mark = args.tempoMarks[0];
      const bpm = (state) => state.timeAxis.tempoMarks.find((item) => item.position === mark.position)?.bpm;
      return changedTo(bpm(before), bpm(after), mark.bpm);
    }
    case "create_note_group":
      return countDelta(before.groups.groupCount, after.groups.groupCount, 1) &&
        after.groups.groups.some((item) => item.name === args.name && item.noteCount === args.notes.length);
    case "delete_note_group": {
      const removed = libraryGroup(before, fixture.unusedLibraryIndex);
      return countDelta(before.groups.groupCount, after.groups.groupCount, -1) &&
        !after.groups.groups.some((item) => item.name === removed.name);
    }
    case "add_group_reference":
    case "delete_group_reference":
    case "clone_group_reference": {
      const delta = action === "delete_group_reference" ? -1 : 1;
      const index = action === "clone_group_reference" ? fixture.trackIndex : fixture.scratchTrackIndex;
      const id = action === "add_group_reference" ? fixture.unusedLibraryIndex : fixture.referencedLibraryIndex;
      return countDelta(track(before, index).groupCount, track(after, index).groupCount, delta) &&
        countDelta(libraryGroup(before, id).referenceCount, libraryGroup(after, id).referenceCount, delta);
    }
    case "add_track":
      return countDelta(before.tracks.trackCount, after.tracks.trackCount, 1) &&
        after.tracks.tracks.some((item) => item.name === args.name);
    case "delete_track":
      return countDelta(before.tracks.trackCount, after.tracks.trackCount, -1) &&
        !after.tracks.tracks.some((item) => item.name === track(before, fixture.scratchTrackIndex).name);
    case "update_track":
      return changedTo(track(before, fixture.scratchTrackIndex).name, track(after, fixture.scratchTrackIndex).name, args.name);
    case "update_group":
      return changedTo(group(before).muted, group(after).muted, args.muted);
    case "set_group_voice":
    case "apply_group_tuning":
      return changedTo(before.voice.parameters.tension, after.voice.parameters.tension,
        (args.voice ?? args).parameters.tension);
    case "import_monophonic_score":
    case "add_notes": {
      const expected = args.notes ?? fixture.importNotes;
      const old = group(before).notes;
      const added = group(after).notes.filter((item) => expected.some((candidate) =>
        ["onset", "duration", "pitch", "lyrics"].every((key) => item[key] === candidate[key])));
      return added.length === expected.length && group(after).notes.length === old.length + added.length &&
        old.every((prior) => group(after).notes.some((item) =>
          item.onset === prior.onset && item.duration === prior.duration && item.pitch === prior.pitch));
    }
    case "edit_notes": {
      const { noteIndex, changes } = args.edits[0];
      return changedTo(note(before, noteIndex).detune, note(after, noteIndex).detune, changes.detune);
    }
    case "transform_notes": {
      const { transformNoteIndex: noteIndex } = fixture;
      return changedTo(note(before, noteIndex).pitch, note(after, noteIndex).pitch,
        note(before, noteIndex).pitch + args.transform.pitchOffsetSemitones);
    }
    case "set_note_phoneme_properties": {
      const { noteIndex, changes } = args.edits[0];
      const even = (state) => state.phonemes.notes.find((n) => n.noteIndex === noteIndex).evenSyllableDuration;
      return changedTo(even(before), even(after), changes.evenSyllableDuration);
    }
    case "generate_note_retake":
      generatedRetakeId(before.retakes, after.retakes, outcome?.generatedTakeId);
      return true;
    case "delete_note_retake":
      return countDelta(before.retakes.takeCount, after.retakes.takeCount, -1) &&
        before.retakes.trackedTakeIds.includes(args.takeId) &&
        same(before.retakes.trackedTakeIds.filter((id) => id !== args.takeId), after.retakes.trackedTakeIds);
    case "add_pitch_controls":
      return countDelta(controls(before).length, controls(after).length, 1) &&
        controls(after).some((item) => item.position === args.pitchControls[0].position &&
          matches(item.pitch, args.pitchControls[0].pitch));
    case "edit_pitch_controls": {
      const { pitchControlIndex, changes } = args.edits[0];
      const pitch = (state) => controls(state).find((item) => item.pitchControlIndex === pitchControlIndex).pitch;
      return changedTo(pitch(before), pitch(after), changes.pitch);
    }
    case "delete_pitch_controls": {
      const index = args.pitchControls[0].pitchControlIndex;
      const values = (items) => items.map(({ pitchControlIndex, ...value }) => value);
      return countDelta(controls(before).length, controls(after).length, -1) &&
        same(values(controls(before).filter((item) => item.pitchControlIndex !== index)), values(controls(after)));
    }
    case "simplify_automation":
      return points(after).length < points(before).length;
    case "set_automation_points": {
      const requested = args.points[0];
      const value = (state) => points(state).find((point) => point.position === requested.position)?.value;
      return changedTo(value(before), value(after), requested.value);
    }
    case "clear_automation":
      return points(before).length > 0 && points(after).length === 0;
    case "script_data":
      return changedTo(before.metadata, after.metadata, { exists: true, value: args.value });
    case "set_track_mixer":
      return changedTo(track(before, fixture.trackIndex).mixer.pan, track(after, fixture.trackIndex).mixer.pan, args.pan);
    case "humanize_notes": {
      const index = args.notes[0].noteIndex;
      const delta = Math.abs(note(before, index).duration - note(after, index).duration);
      return delta > 0 && delta <= args.maxDurationOffset && note(before, index).onset === note(after, index).onset;
    }
    case "apply_expression_preset": {
      const depth = (state) => note(state, args.notes[0].noteIndex).attributes.dF0VbrMod;
      return changedTo(depth(before), depth(after), args.strength);
    }
    case "fit_lyrics": {
      const lyric = (state) => note(state, args.notes[0].noteIndex).lyrics;
      return changedTo(lyric(before), lyric(after), args.syllables[0]);
    }
    case "delete_notes": {
      const removed = args.notes[0].noteIndex;
      const geometry = (items) => items.map(({ onset, duration, pitch }) => [onset, duration, pitch]);
      return countDelta(group(before).noteCount, group(after).noteCount, -1) &&
        same(geometry(group(before).notes.filter((item) => item.noteIndex !== removed)), geometry(group(after).notes));
    }
    default:
      throw new Error(`Missing independent Stage 3 readback for ${action}.`);
  }
}

export function verifyWriteEffect(action, before, after, fixture, args, outcome) {
  const writtenDigest = digest(after);
  const changed = writtenDigest !== digest(before);
  // The public host API does not expose the active take. The rest of the
  // observed fixture must remain unchanged, even during this manual check.
  if (action === "activate_note_retake") {
    if (changed) throw new Error("Retake activation changed other observed fixture state.");
    if (outcome?.verificationScope !== "takeCountAndTrackedIds" ||
        outcome.activationVerified !== false || outcome.requestedTakeId !== args.takeId ||
        !before.retakes.trackedTakeIds.includes(args.takeId)) {
      throw new Error("Unexpected Stage 3 Retake activation receipt.");
    }
    return { writtenDigest, manualReviewRequired: true };
  }
  if (!changed || !expectedEffect(action, before, after, fixture, args, outcome)) {
    throw new Error(`Stage 3 did not observe the requested effect for ${action}.`);
  }
  if (action !== "script_data" && !same(before.metadata, after.metadata)) {
    throw new Error("Unrelated Stage 3 metadata changed.");
  }
  if (action === "script_data" && digest({ ...before, metadata: after.metadata }) !== writtenDigest) {
    throw new Error("Metadata write changed other state.");
  }
  // The fixture only writes one automation parameter per command.
  for (const [parameter, curve] of Object.entries(before.automations ?? {})) {
    if (parameter !== args.parameter && digest(curve) !== digest(after.automations[parameter])) {
      throw new Error("A write changed an unrelated automation curve.");
    }
  }
  const targetIndex = action === "transform_notes"
    ? fixture.transformNoteIndex
    : args.edits?.[0]?.noteIndex ?? args.notes?.[0]?.noteIndex;
  if (targetIndex !== undefined && action !== "delete_notes" && action !== "add_notes") {
    const neighbors = (state) => targetGroup(state, fixture).notes.filter((n) => n.noteIndex !== targetIndex);
    if (digest(neighbors(before)) !== digest(neighbors(after))) {
      throw new Error("A write changed a neighboring note.");
    }
  }
  return { writtenDigest, manualReviewRequired: false };
}

export function verifyRestoration(state, restoredDigest) {
  const { pending } = state;
  if (restoredDigest !== state.preparedDigest || (pending && restoredDigest !== pending.beforeDigest)) {
    throw new Error("Stage 3 readback differs from the prepared fixture.");
  }
  if (pending && (!pending.writtenDigest ||
      (pending.writtenDigest === restoredDigest && !pending.manualReviewRequired))) {
    throw new Error("Stage 3 is missing a verified post-write observation.");
  }
}
