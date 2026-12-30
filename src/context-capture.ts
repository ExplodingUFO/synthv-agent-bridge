import {
  asRecord,
  optionalRecord,
  optionalInteger,
  optionalString,
  type JsonRecord,
} from "./records.js";
import {
  type V3ContextStore,
  type V3ContextEntry,
  type V3ContextMode,
  type V3ContextTargetKind,
} from "./v3-context-store.js";
import { type GuardTokenStore } from "./guard-token-store.js";

function automationScope(
  root: JsonRecord,
): Pick<V3ContextEntry, "automationRanges" | "sampledPositions"> {
  if (Array.isArray(root.samples)) {
    const sampledPositions = new Set<number>();
    for (const sample of root.samples) {
      const position = optionalInteger(asRecord(sample, "samples[]").position);
      if (position !== undefined) sampledPositions.add(position);
    }
    return { sampledPositions };
  }
  const range = optionalRecord(
    root.returnedRange ?? root.scope,
    "automation scope",
  );
  if (range === undefined) return {};
  const begin = optionalInteger(range.beginPosition);
  const end = optionalInteger(range.endPosition);
  if (begin === undefined || end === undefined) return { automationRanges: [] };
  if (!Array.isArray(root.ranges)) return { automationRanges: [[begin, end]] };

  // Phrase ranges are absolute, while scope.endPosition is the last end in
  // Group coordinates. Preserve gaps between disjoint requested ranges.
  const ranges = root.ranges.map((value) => asRecord(value, "ranges[]"));
  const offset = Math.max(...ranges.map((r) => Number(r.endPosition))) - end;
  return {
    automationRanges: ranges
      .filter((r) => Number(r.endPosition) >= offset)
      .map((r) => [
        Math.max(0, Number(r.startPosition) - offset),
        Math.max(0, Number(r.endPosition) - offset),
      ]),
  };
}

function mixerSnapshot(track: JsonRecord): V3ContextEntry["mixer"] {
  const { gainDecibel, pan, solo, muted } =
    optionalRecord(track.mixer, "result.mixer") ?? track;
  if (
    typeof gainDecibel === "number" &&
    typeof pan === "number" &&
    typeof solo === "boolean" &&
    typeof muted === "boolean"
  ) {
    return { gainDecibel, pan, solo, muted };
  }
}

function contextEntry(
  sourceAction: string,
  root: JsonRecord,
  mode: V3ContextMode,
  sessionToken: string | undefined,
  noteFingerprints: ReadonlyMap<number, string> = new Map(),
  pitchControlFingerprints: ReadonlyMap<number, string> = new Map(),
  automationFingerprints: ReadonlyMap<string, string> = new Map(),
): V3ContextEntry {
  const voice = optionalRecord(root.voice, "result.voice");
  const trackIndex = optionalInteger(root.trackIndex);
  const groupIndex = optionalInteger(root.groupIndex);
  const groupUuid = optionalString(root.groupUuid);
  const libraryIndex = optionalInteger(root.libraryIndex);
  const trackFingerprint = optionalString(
    root.trackFingerprint ??
      (root.mainGroupUuid === undefined ? undefined : root.fingerprint),
  );
  const referenceFingerprint = optionalString(
    root.referenceFingerprint ?? voice?.referenceFingerprint,
  );
  const expectedFingerprint = optionalString(
    root.expectedFingerprint ?? root.fingerprint,
  );
  const mixer = trackFingerprint ? mixerSnapshot(root) : undefined;
  const referenceCount = optionalInteger(root.referenceCount);
  let targetKind: V3ContextTargetKind = "unknown";
  if (sourceAction === "get_time_axis" || sourceAction === "set_time_axis") {
    targetKind = "timeAxis";
  } else if (
    groupIndex === undefined &&
    libraryIndex !== undefined &&
    expectedFingerprint !== undefined
  ) {
    targetKind = "libraryGroup";
  } else if (root.parameter !== undefined && automationFingerprints.size > 0) {
    targetKind = "automation";
  } else if (groupUuid !== undefined) {
    targetKind = "group";
  } else if (referenceFingerprint !== undefined) {
    targetKind = "reference";
  } else if (trackFingerprint !== undefined) {
    targetKind = "track";
  }
  return {
    mode,
    ...(sessionToken === undefined ? {} : { sessionToken }),
    sourceAction,
    targetKind,
    ...(trackIndex === undefined ? {} : { trackIndex }),
    ...(groupIndex === undefined ? {} : { groupIndex }),
    ...(groupUuid === undefined ? {} : { groupUuid }),
    ...(targetKind === "libraryGroup" && libraryIndex !== undefined
      ? { libraryIndex }
      : {}),
    ...(referenceCount === undefined ? {} : { referenceCount }),
    ...(automationFingerprints.size > 0 || Array.isArray(root.pitchControls)
      ? automationScope(root)
      : {}),
    ...(sourceAction === "get_phrase_context"
      ? { pitchControlsRead: Array.isArray(root.pitchControls) }
      : {}),
    ...(trackFingerprint === undefined ? {} : { trackFingerprint }),
    ...(mixer ? { mixer } : {}),
    ...(referenceFingerprint === undefined ? {} : { referenceFingerprint }),
    ...(expectedFingerprint === undefined ? {} : { expectedFingerprint }),
    noteFingerprints,
    pitchControlFingerprints,
    automationFingerprints,
  };
}

function consumeNoteGuards(
  root: JsonRecord,
  notes: unknown,
  guardTokens: GuardTokenStore,
): Map<number, string> {
  const fingerprints = new Map<number, string>();
  if (!Array.isArray(notes)) {
    return fingerprints;
  }
  const trackIndex = optionalInteger(root.trackIndex);
  const groupUuid = optionalString(root.groupUuid);
  for (const value of notes) {
    const note = asRecord(value, "result.notes[]");
    const noteIndex = optionalInteger(note.noteIndex);
    if (noteIndex === undefined) {
      continue;
    }
    const fingerprint = optionalString(note.fingerprint);
    const guardToken = optionalString(note.guardToken);
    if (fingerprint !== undefined) {
      fingerprints.set(noteIndex, fingerprint);
      delete note.fingerprint;
    } else if (
      guardToken !== undefined &&
      trackIndex !== undefined &&
      groupUuid !== undefined
    ) {
      fingerprints.set(
        noteIndex,
        guardTokens.consume(guardToken, {
          kind: "note",
          trackIndex,
          groupUuid,
          noteIndex,
        }).fingerprint,
      );
      delete note.guardToken;
    }
  }
  return fingerprints;
}

function consumePitchGuards(controls: unknown): Map<number, string> {
  const fingerprints = new Map<number, string>();
  if (!Array.isArray(controls)) {
    return fingerprints;
  }
  for (const value of controls) {
    const control = asRecord(value, "result.pitchControls[]");
    const index = optionalInteger(control.pitchControlIndex);
    const fingerprint = optionalString(control.fingerprint);
    if (index !== undefined && fingerprint !== undefined) {
      fingerprints.set(index, fingerprint);
      delete control.fingerprint;
    }
  }
  return fingerprints;
}

function consumeAutomationGuards(
  root: JsonRecord,
  automation: unknown,
  guardTokens: GuardTokenStore,
): Map<string, string> {
  const fingerprints = new Map<string, string>();
  const values = Array.isArray(automation) ? automation : [automation];
  const trackIndex = optionalInteger(root.trackIndex);
  const groupUuid = optionalString(root.groupUuid);
  for (const value of values) {
    if (value === undefined) {
      continue;
    }
    const curve = asRecord(value, "result.automation[]");
    const parameter = optionalString(curve.parameter);
    if (parameter === undefined) {
      continue;
    }
    const fingerprint = optionalString(curve.fingerprint);
    const guardToken = optionalString(curve.guardToken);
    if (fingerprint !== undefined) {
      fingerprints.set(parameter, fingerprint);
      delete curve.fingerprint;
    } else if (
      guardToken !== undefined &&
      trackIndex !== undefined &&
      groupUuid !== undefined
    ) {
      fingerprints.set(
        parameter,
        guardTokens.consume(guardToken, {
          kind: "automation",
          trackIndex,
          groupUuid,
          parameter,
        }).fingerprint,
      );
      delete curve.guardToken;
    }
  }
  return fingerprints;
}

function hasContextGuards(entry: V3ContextEntry): boolean {
  return (
    entry.trackFingerprint !== undefined ||
    entry.referenceFingerprint !== undefined ||
    entry.expectedFingerprint !== undefined ||
    entry.noteFingerprints.size > 0 ||
    entry.pitchControlFingerprints.size > 0 ||
    entry.automationFingerprints.size > 0
  );
}

function addRootContext(
  sourceAction: string,
  root: JsonRecord,
  contexts: Pick<V3ContextStore, "issue">,
  guardTokens: GuardTokenStore,
  mode: V3ContextMode,
  sessionToken: string | undefined,
): string | undefined {
  const noteFingerprints = consumeNoteGuards(root, root.notes, guardTokens);
  const singleNoteIndex = optionalInteger(root.noteIndex);
  const singleNoteFingerprint = optionalString(root.noteFingerprint);
  if (singleNoteIndex !== undefined && singleNoteFingerprint !== undefined) {
    noteFingerprints.set(singleNoteIndex, singleNoteFingerprint);
    delete root.noteFingerprint;
  }
  const pitchFingerprints = consumePitchGuards(root.pitchControls);
  const automationFingerprints = consumeAutomationGuards(
    root,
    root.automation ?? (root.parameter === undefined ? undefined : root),
    guardTokens,
  );
  const entry = contextEntry(
    sourceAction,
    root,
    mode,
    sessionToken,
    noteFingerprints,
    pitchFingerprints,
    automationFingerprints,
  );
  const contextId = hasContextGuards(entry) ? contexts.issue(entry) : undefined;
  if (contextId !== undefined) {
    root.contextId = contextId;
  }
  delete root.fingerprint;
  delete root.trackFingerprint;
  delete root.referenceFingerprint;
  delete root.groupUuid;
  delete root.mainGroupUuid;
  const voice = optionalRecord(root.voice, "result.voice");
  if (voice !== undefined) {
    delete voice.referenceFingerprint;
  }
  return contextId;
}

export function addNestedContexts(
  action: string,
  root: JsonRecord,
  contexts: Pick<V3ContextStore, "issue">,
  guardTokens: GuardTokenStore,
  mode: V3ContextMode = "writeIntent",
  sessionToken?: string,
): void {
  if (action === "list_tracks" && Array.isArray(root.tracks)) {
    for (const value of root.tracks) {
      addRootContext(
        action,
        asRecord(value, "result.tracks[]"),
        contexts,
        guardTokens,
        mode,
        sessionToken,
      );
    }
    return;
  }
  if (action === "list_note_groups" && Array.isArray(root.groups)) {
    for (const value of root.groups) {
      addRootContext(
        action,
        asRecord(value, "result.groups[]"),
        contexts,
        guardTokens,
        mode,
        sessionToken,
      );
    }
    return;
  }
  if (action === "get_track_notes" && Array.isArray(root.groups)) {
    const track = optionalRecord(root.track, "result.track");
    const trackIndex = optionalInteger(root.trackIndex ?? track?.trackIndex);
    for (const value of root.groups) {
      const group = asRecord(value, "result.groups[]");
      if (trackIndex !== undefined) {
        group.trackIndex = trackIndex;
      }
      addRootContext(action, group, contexts, guardTokens, mode, sessionToken);
    }
    if (track !== undefined) {
      delete track.fingerprint;
      delete track.trackFingerprint;
      delete track.referenceFingerprint;
      delete track.mainGroupUuid;
    }
    delete root.trackFingerprint;
    return;
  }
  if (action === "get_selection") {
    const current = optionalRecord(root.current, "result.current");
    if (current !== undefined) {
      const selectedNotes = root.selectedNotes;
      const selectedPitchControls = root.selectedPitchControls;
      current.notes = selectedNotes;
      current.pitchControls = selectedPitchControls;
      const contextId = addRootContext(
        action,
        current,
        contexts,
        guardTokens,
        mode,
        sessionToken,
      );
      if (contextId !== undefined) {
        root.contextId = contextId;
      }
      delete current.notes;
      delete current.pitchControls;
      root.selectedNotes = selectedNotes;
      root.selectedPitchControls = selectedPitchControls;
    }
    return;
  }
  addRootContext(action, root, contexts, guardTokens, mode, sessionToken);
}
