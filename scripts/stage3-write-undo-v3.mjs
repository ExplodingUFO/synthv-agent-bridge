#!/usr/bin/env node

import { FileIpcClient } from "../dist/src/ipc/file-ipc-client.js";
import { loadConfig } from "../dist/src/config.js";
import { digest, assertCompleteReadback, verifyWriteEffect, verifyRestoration } from "./stage3-evidence.mjs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { openClient, requireSuccess, bridgeBaseline, assertStableBaseline } from "./stage3-client.mjs";

import {
  STAGE3_VERIFIED_WRITE_ACTIONS,
  createStage3WritePlan,
} from "../dist/src/release-validation-v3.js";

const METADATA_KEY = "synthv-agent-bridge.stage3-write";
const STATE_FILE = path.join(os.tmpdir(), "synthv-agent-stage3-write-undo.json");
const SCORE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Stage 3 Write Probe</part-name></score-part></part-list>
  <part id="P1"><measure number="1"><attributes><divisions>1</divisions></attributes>
    <note><pitch><step>G</step><octave>4</octave></pitch><duration>1</duration><lyric><text>la</text></lyric></note>
  </measure></part>
</score-partwise>
`;

function parsePositiveInteger(value, label) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new TypeError(`${label} must be a positive safe integer.`);
  }
  return parsed;
}

function parseArguments(argv) {
  let mode;
  let index;
  let projectFile;
  let trackIndex = 1;
  let groupIndex = 2;
  let noteIndex = 1;
  let stateFile = STATE_FILE;
  for (let offset = 0; offset < argv.length; offset += 1) {
    const argument = argv[offset];
    if (argument === "--mode") {
      mode = argv[++offset];
    } else if (argument === "--index") {
      index = parsePositiveInteger(argv[++offset], "--index");
    } else if (argument === "--project-file") {
      projectFile = argv[++offset];
    } else if (argument === "--track-index") {
      trackIndex = parsePositiveInteger(argv[++offset], "--track-index");
    } else if (argument === "--group-index") {
      groupIndex = parsePositiveInteger(argv[++offset], "--group-index");
    } else if (argument === "--note-index") {
      noteIndex = parsePositiveInteger(argv[++offset], "--note-index");
    } else if (argument === "--state-file") {
      stateFile = argv[++offset];
    } else {
      throw new TypeError(`Unknown argument: ${String(argument)}`);
    }
  }
  if (!Object.hasOwn(modes, mode)) {
    throw new TypeError(`--mode must be one of ${Object.keys(modes).join(", ")}.`);
  }
  if ((mode === "write" || mode === "linked-clone-write") && index === undefined) {
    throw new TypeError(`--mode ${mode} requires --index.`);
  }
  if (mode === "prepare") {
    if (projectFile === undefined || !path.isAbsolute(projectFile)) {
      throw new TypeError("--mode prepare requires an absolute --project-file.");
    }
  }
  return { groupIndex, index, mode, noteIndex, projectFile, stateFile, trackIndex };
}

async function query(client, action, args, contextMode = "readOnly") {
  return requireSuccess(
    await client.callTool({
      name: "sv_query",
      arguments: { action, args, contextMode, dense: "never" },
    }),
    `sv_query:${action}`,
  );
}

async function command(client, action, args, contextId) {
  const payload = requireSuccess(
    await client.callTool({
      name: "sv_command",
      arguments: {
        action,
        args,
        ...(contextId === undefined ? {} : { contextId }),
        expectedEffect: "mustChange",
      },
    }),
    `sv_command:${action}`,
  );
  if (
    payload.outcome !== "changed" ||
    payload.undoRecords !== 1 ||
    payload.verified !== true
  ) {
    throw new Error(
      `sv_command:${action} did not report changed/one Undo/verified.`,
    );
  }
  return payload;
}

async function captureState(client, fixture, expected) {
  assertStableBaseline(expected, await bridgeBaseline(client, fixture.projectFile));
  // Only the validation fixture may read back its own namespaced key. The
  // public command still supports set/remove exclusively.
  const metadata = await new FileIpcClient(loadConfig()).send("script_data", {
    operation: "get", objectType: "project", key: METADATA_KEY,
  });
  if (typeof metadata?.exists !== "boolean" || (metadata.exists && !("value" in metadata))) {
    throw new Error("Missing Stage 3 metadata readback.");
  }
  const project = await query(client, "get_project_info", {});
  const tracks = await query(client, "list_tracks", { limit: 128, offset: 0 });
  const groups = await query(client, "list_note_groups", { limit: 128, offset: 0 });
  const timeAxis = await query(client, "get_time_axis", {
    measureLimit: 1000,
    tempoLimit: 1000,
  });
  const trackDetails = [];
  for (const track of tracks.tracks) {
    trackDetails.push(
      await query(client, "get_track_notes", {
        groupLimit: 128,
        groupOffset: 0,
        limit: 5000,
        offset: 0,
        trackIndex: track.trackIndex,
      }),
    );
  }
  const target = { groupIndex: fixture.groupIndex, trackIndex: fixture.trackIndex };
  const [voice, phonemes, retakes, pitchControls, loudness, tension, breathiness] =
    await Promise.all([
      query(client, "get_group_voice", target),
      query(client, "get_note_phoneme_data", {
        ...target,
        includeComputedAttributes: false,
        includeComputedPhonemes: false,
        includeRawAttributes: true,
        limit: 1000,
        offset: 0,
        responseMode: "full",
      }),
      query(client, "get_note_retakes", { ...target, noteIndex: fixture.noteIndex + 1 }),
      query(client, "get_pitch_controls", { ...target, limit: 1000, offset: 0 }),
      query(client, "get_automation", {
        ...target,
        parameter: "loudness",
        rangeBegin: 0,
        rangeEnd: 10_000_000_000,
        responseMode: "full",
      }),
      query(client, "get_automation", {
        ...target,
        parameter: "tension",
        rangeBegin: 0,
        rangeEnd: 10_000_000_000,
        responseMode: "full",
      }),
      query(client, "get_automation", {
        ...target,
        parameter: "breathiness",
        rangeBegin: 0,
        rangeEnd: 10_000_000_000,
        responseMode: "full",
      }),
    ]);
  assertCompleteReadback([
    tracks, groups, timeAxis, phonemes, pitchControls, ...trackDetails,
    ...trackDetails.flatMap((track) => track.groups),
  ]);
  assertStableBaseline(expected, await bridgeBaseline(client, fixture.projectFile));
  return {
    metadata: { exists: metadata.exists, value: metadata.value },
    automations: { breathiness, loudness, tension },
    groups,
    phonemes,
    pitchControls,
    project,
    retakes,
    timeAxis,
    trackDetails,
    tracks,
    voice,
  };
}

function itemContext(items, predicate, label) {
  const matches = items.filter(predicate);
  if (matches.length !== 1 || typeof matches[0]?.contextId !== "string") {
    throw new Error(`Expected one write Context for ${label}; found ${matches.length}.`);
  }
  return matches[0];
}

async function targetNotes(client, fixture, noteIndex, limit = 1) {
  const payload = await query(
    client,
    "get_track_notes",
    {
      groupIndex: fixture.groupIndex,
      limit,
      offset: noteIndex - 1,
      trackIndex: fixture.trackIndex,
    },
    "writeIntent",
  );
  return itemContext(payload.groups, (group) => group.groupIndex === fixture.groupIndex, "notes");
}

async function targetVoice(client, fixture, trackIndex = fixture.trackIndex, groupIndex = fixture.groupIndex) {
  return query(client, "get_group_voice", { groupIndex, trackIndex }, "writeIntent");
}

async function targetAutomation(client, fixture, parameter) {
  return query(
    client,
    "get_automation",
    {
      groupIndex: fixture.groupIndex,
      parameter,
      responseMode: "compact",
      trackIndex: fixture.trackIndex,
    },
    "writeIntent",
  );
}

async function targetRetakes(client, fixture) {
  return query(
    client,
    "get_note_retakes",
    {
      groupIndex: fixture.groupIndex,
      noteIndex: fixture.noteIndex + 1,
      trackIndex: fixture.trackIndex,
    },
    "writeIntent",
  );
}

async function targetPitch(client, fixture) {
  return query(
    client,
    "get_pitch_controls",
    {
      groupIndex: fixture.groupIndex,
      limit: 1000,
      offset: 0,
      trackIndex: fixture.trackIndex,
    },
    "writeIntent",
  );
}

async function prepare(options) {
  const { client } = await openClient();
  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "synthv-stage3-write-"));
  const scoreFile = path.join(temporaryDirectory, "probe.musicxml");
  await writeFile(scoreFile, SCORE_XML, "utf8");
  try {
    const status = await bridgeBaseline(client, options.projectFile);
    const scratchTrack = await command(client, "add_track", { name: "Stage 3 Scratch Track" });
    await command(client, "create_note_group", {
      name: "Stage 3 Referenced Scratch",
      notes: [{ duration: 705_600_000, lyrics: "la", onset: 0, pitch: 67 }],
    });
    await command(client, "create_note_group", {
      name: "Stage 3 Unused Scratch",
      notes: [{ duration: 705_600_000, lyrics: "la", onset: 0, pitch: 69 }],
    });
    const tracks = await query(client, "list_tracks", { limit: 128, offset: 0 }, "writeIntent");
    const scratchTrackRead = itemContext(
      tracks.tracks,
      (track) => track.name === "Stage 3 Scratch Track",
      "scratch Track",
    );
    if (
      Number.isSafeInteger(scratchTrack.trackIndex) &&
      scratchTrack.trackIndex !== scratchTrackRead.trackIndex
    ) {
      throw new Error("Scratch Track acknowledgement disagreed with its fresh read.");
    }
    const scratchTrackIndex = scratchTrackRead.trackIndex;
    const libraryGroups = await query(
      client,
      "list_note_groups",
      { limit: 128, offset: 0 },
      "writeIntent",
    );
    const referencedGroupRead = itemContext(
      libraryGroups.groups,
      (group) => group.name === "Stage 3 Referenced Scratch",
      "referenced scratch Group",
    );
    const unusedGroupRead = itemContext(
      libraryGroups.groups,
      (group) => group.name === "Stage 3 Unused Scratch",
      "unused scratch Group",
    );
    await command(
      client,
      "add_group_reference",
      { trackIndex: scratchTrackIndex, timeOffset: 2_822_400_000 },
      referencedGroupRead.contextId,
    );

    const fixture = {
      groupIndex: options.groupIndex,
      noteIndex: options.noteIndex,
      projectFile: options.projectFile,
      referencedLibraryIndex: referencedGroupRead.libraryIndex,
      scratchTrackIndex,
      trackIndex: options.trackIndex,
      unusedLibraryIndex: unusedGroupRead.libraryIndex,
    };
    const retakeContext = await targetRetakes(client, fixture);
    const generated = await command(
      client,
      "generate_note_retake",
      {
        activate: false,
        newDuration: false,
        newPitch: true,
        newTimbre: false,
        noteIndex: fixture.noteIndex + 1,
      },
      retakeContext.contextId,
    );
    let takeId = generated.generatedTakeId ?? generated.takeId;
    if (!Number.isSafeInteger(takeId)) {
      const reread = await query(client, "get_note_retakes", {
        groupIndex: fixture.groupIndex,
        noteIndex: fixture.noteIndex + 1,
        trackIndex: fixture.trackIndex,
      });
      const ids = [
        ...(reread.trackedTakeIds ?? []),
        ...(reread.retakes ?? reread.takes ?? []).map((take) => take.takeId ?? take.id),
      ].filter((value) => Number.isSafeInteger(value) && value > 0);
      takeId = Math.max(...ids);
    }
    if (!Number.isSafeInteger(takeId) || takeId < 1) {
      throw new Error("Scratch Retake setup did not expose a non-default takeId.");
    }
    fixture.takeId = takeId;
    const baseline = await captureState(client, fixture, status);
    const state = {
      completed: [],
      createdAt: new Date().toISOString(),
      executorBuildId: status.executorBuildId,
      fixture,
      pending: null,
      preparedDigest: digest(baseline),
      scoreFile,
      sessionToken: status.sessionToken,
      temporaryDirectory,
    };
    await saveState(options, state);
    return {
      fixture,
      mode: "prepare",
      preparedDigest: state.preparedDigest,
      setupUndoRecords: 5,
      stateFile: options.stateFile,
    };
  } catch (error) {
    await rm(temporaryDirectory, { force: true, recursive: true }).catch(() => undefined);
    throw error;
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function loadState(stateFile) {
  return JSON.parse(await readFile(stateFile, "utf8"));
}

async function buildWrite(client, state, planEntry) {
  const fixture = state.fixture;
  const iteration = planEntry.actionIteration;
  switch (planEntry.action) {
    case "set_time_axis": {
      const context = await query(client, "get_time_axis", { measureLimit: 8, tempoLimit: 8 }, "writeIntent");
      return { args: { tempoMarks: [{ bpm: 121, position: 0 }] }, contextId: context.contextId };
    }
    case "create_note_group":
      return {
        args: {
          name: `Stage 3 Created ${iteration}`,
          notes: [{ duration: 705_600_000, lyrics: "la", onset: 0, pitch: 72 }],
        },
      };
    case "delete_note_group": {
      const groups = await query(client, "list_note_groups", { limit: 128, offset: 0 }, "writeIntent");
      const target = itemContext(
        groups.groups,
        (group) => group.name === "Stage 3 Unused Scratch",
        "unused library Group",
      );
      return { args: {}, contextId: target.contextId };
    }
    case "add_group_reference": {
      const groups = await query(
        client,
        "list_note_groups",
        { limit: 128, offset: 0 },
        "writeIntent",
      );
      const target = itemContext(
        groups.groups,
        (group) => group.name === "Stage 3 Unused Scratch",
        "unused library Group",
      );
      return {
        args: { trackIndex: fixture.scratchTrackIndex, timeOffset: 4_233_600_000 },
        contextId: target.contextId,
      };
    }
    case "add_track":
      return { args: { name: `Stage 3 Added ${iteration}` } };
    case "update_track": {
      const tracks = await query(client, "list_tracks", { limit: 128, offset: 0 }, "writeIntent");
      const target = itemContext(
        tracks.tracks,
        (track) => track.trackIndex === fixture.scratchTrackIndex,
        "scratch Track",
      );
      return { args: { name: `Stage 3 Scratch Changed ${iteration}` }, contextId: target.contextId };
    }
    case "delete_track": {
      const tracks = await query(client, "list_tracks", { limit: 128, offset: 0 }, "writeIntent");
      const target = itemContext(
        tracks.tracks,
        (track) => track.trackIndex === fixture.scratchTrackIndex,
        "scratch Track",
      );
      return { args: {}, contextId: target.contextId };
    }
    case "update_group": {
      const target = await targetVoice(client, fixture);
      return { args: { muted: true }, contextId: target.contextId };
    }
    case "set_group_voice": {
      const target = await targetVoice(client, fixture);
      return { args: { parameters: { tension: 0.11 } }, contextId: target.contextId };
    }
    case "apply_group_tuning": {
      const target = await targetVoice(client, fixture);
      return {
        args: { summary: "Stage 3 reversible tuning probe", voice: { parameters: { tension: 0.11 } } },
        contextId: target.contextId,
      };
    }
    case "delete_group_reference": {
      const target = await targetVoice(client, fixture, fixture.scratchTrackIndex, 2);
      return { args: {}, contextId: target.contextId };
    }
    case "import_monophonic_score": {
      const onsetBlickOffset = 2_822_400_000;
      const inspected = await query(client, "inspect_score_file", {
        filePath: state.scoreFile,
        onsetBlickOffset,
        previewNoteLimit: 8,
      });
      const importNotes = inspected.selectedPreview?.preview?.notes;
      if (importNotes?.length !== 1) throw new Error("Missing Stage 3 score preview.");
      const target = await targetVoice(client, fixture);
      return {
        expected: { importNotes },
        args: {
          expectedFileFingerprint: inspected.fileFingerprint,
          filePath: state.scoreFile,
          grouping: "target",
          onsetBlickOffset,
          rightsConfirmed: true,
        },
        contextId: target.contextId,
      };
    }
    case "add_notes": {
      const target = await targetVoice(client, fixture);
      return {
        args: { notes: [{ duration: 705_600_000, lyrics: "la", onset: 2_822_400_000, pitch: 67 }] },
        contextId: target.contextId,
      };
    }
    case "edit_notes": {
      const target = await targetNotes(client, fixture, 3);
      return { args: { edits: [{ changes: { detune: 6 }, noteIndex: 3 }] }, contextId: target.contextId };
    }
    case "transform_notes": {
      const transformNoteIndex = 3;
      const target = await targetNotes(client, fixture, transformNoteIndex);
      return {
        expected: { transformNoteIndex },
        args: { target: "contextNotes", transform: { pitchOffsetSemitones: 1 } },
        contextId: target.contextId,
      };
    }
    case "set_note_phoneme_properties": {
      const target = await targetNotes(client, fixture, 2);
      return {
        args: { edits: [{ changes: { evenSyllableDuration: false }, noteIndex: 2 }] },
        contextId: target.contextId,
      };
    }
    case "generate_note_retake": {
      const target = await targetRetakes(client, fixture);
      return {
        args: {
          activate: false,
          newDuration: false,
          newPitch: true,
          newTimbre: true,
          noteIndex: fixture.noteIndex + 1,
        },
        contextId: target.contextId,
      };
    }
    case "activate_note_retake": {
      const target = await targetRetakes(client, fixture);
      return {
        args: { noteIndex: fixture.noteIndex + 1, takeId: fixture.takeId },
        contextId: target.contextId,
      };
    }
    case "add_pitch_controls": {
      const target = await targetVoice(client, fixture);
      return {
        args: { pitchControls: [{ kind: "point", pitch: -0.25, position: 1_764_000_000 }] },
        contextId: target.contextId,
      };
    }
    case "edit_pitch_controls": {
      const target = await targetPitch(client, fixture);
      return {
        args: { edits: [{ changes: { pitch: 0.3 }, pitchControlIndex: 1 }] },
        contextId: target.contextId,
      };
    }
    case "simplify_automation": {
      const target = await targetAutomation(client, fixture, "tension");
      return {
        args: { beginPosition: 0, endPosition: 10_000_000_000, parameter: "tension", threshold: 4 },
        contextId: target.contextId,
      };
    }
    case "set_automation_points": {
      const target = await targetAutomation(client, fixture, "tension");
      return {
        args: { clearMode: "none", parameter: "tension", points: [{ position: 1_058_400_000, value: 0.14 }] },
        contextId: target.contextId,
      };
    }
    case "script_data":
      return {
        args: {
          key: METADATA_KEY,
          objectType: "project",
          operation: "set",
          value: { actionIteration: iteration },
        },
      };
    case "set_track_mixer": {
      const target = await query(client, "get_track_mixer", { trackIndex: fixture.trackIndex }, "writeIntent");
      return { args: { pan: 0.05 }, contextId: target.contextId };
    }
    case "humanize_notes": {
      const target = await targetNotes(client, fixture, 3);
      return {
        args: {
          maxDurationOffset: 1000,
          maxOnsetOffset: 0,
          notes: [{ noteIndex: 3 }],
          preserveChords: true,
          seed: 42,
        },
        contextId: target.contextId,
      };
    }
    case "apply_expression_preset": {
      const target = await targetNotes(client, fixture, 2);
      return {
        args: { notes: [{ noteIndex: 2 }], preset: "vibrato", strength: 0.5 },
        contextId: target.contextId,
      };
    }
    case "fit_lyrics": {
      const target = await targetNotes(client, fixture, 2);
      return {
        args: { fillRemainder: "reject", notes: [{ noteIndex: 2 }], syllables: ["明"] },
        contextId: target.contextId,
      };
    }
    case "delete_notes": {
      const target = await targetNotes(client, fixture, 3);
      return { args: { notes: [{ noteIndex: 3 }] }, contextId: target.contextId };
    }
    case "delete_note_retake": {
      const target = await targetRetakes(client, fixture);
      return {
        args: { noteIndex: fixture.noteIndex + 1, takeId: fixture.takeId },
        contextId: target.contextId,
      };
    }
    case "delete_pitch_controls": {
      const target = await targetPitch(client, fixture);
      return {
        args: { pitchControls: [{ pitchControlIndex: 1 }] },
        contextId: target.contextId,
      };
    }
    case "clear_automation": {
      const target = await targetAutomation(client, fixture, "tension");
      return { args: { parameter: "tension" }, contextId: target.contextId };
    }
    default:
      throw new Error(`No Stage 3 write fixture for ${String(planEntry.action)}.`);
  }
}

async function buildLinkedClone(client, state) {
  const source = await query(
    client,
    "get_track_notes",
    {
      groupIndex: 2,
      limit: 8,
      offset: 0,
      trackIndex: state.fixture.scratchTrackIndex,
    },
    "writeIntent",
  );
  const sourceGroup = itemContext(
    source.groups,
    (group) => group.groupIndex === 2,
    "linked-clone source Group Reference",
  );
  await query(
    client,
    "list_tracks",
    { limit: 128, offset: 0 },
    "writeIntent",
  );
  return {
    args: { cloneIntent: "linked", targetTrackIndex: state.fixture.trackIndex },
    contextId: sourceGroup.contextId,
  };
}

async function saveState(options, state) {
  await writeFile(options.stateFile, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

async function runWrite(options) {
  const state = await loadState(options.stateFile);
  if (state.pending !== null) {
    throw new Error(`Write ${state.pending.index} is still awaiting one visible SynthV Undo.`);
  }
  const linked = options.mode === "linked-clone-write";
  if (state.completed.some((entry) => (entry.action === "clone_group_reference") !== linked)) {
    throw new Error("Use a separate prepared fixture for the linked-clone matrix.");
  }
  const entry = linked
    ? { action: "clone_group_reference", actionIteration: options.index }
    : createStage3WritePlan()[options.index - 1];
  if (!entry || (linked && options.index > 30) || options.index !== state.completed.length + 1) {
    throw new Error("Write index does not match the next planned fixture.");
  }
  const { client } = await openClient();
  try {
    const before = await captureState(client, state.fixture, state);
    const beforeDigest = digest(before);
    verifyRestoration(state, beforeDigest);
    const built = linked
      ? await buildLinkedClone(client, state)
      : await buildWrite(client, state, entry);
    assertStableBaseline(state, await bridgeBaseline(client, state.fixture.projectFile));
    const outcome = await command(client, entry.action, built.args, built.contextId);
    state.pending = {
      action: entry.action,
      actionIteration: entry.actionIteration,
      beforeDigest,
      index: options.index,
      outcome,
      writtenAt: new Date().toISOString(),
    };
    // Even if the fresh read fails, never allow a second write over this one.
    await saveState(options, state);
    const written = await captureState(client, state.fixture, state);
    const evidence = verifyWriteEffect(
      entry.action, before, written, { ...state.fixture, ...built.expected }, built.args,
    );
    Object.assign(state.pending, evidence);
    await saveState(options, state);
    return {
      ...state.pending,
      mode: options.mode,
      requiresVisibleSynthVUndo: true,
    };
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function verifyUndo(options) {
  const state = await loadState(options.stateFile);
  if (state.pending === null) throw new Error("No Stage 3 write is awaiting Undo verification.");
  const { client } = await openClient();
  try {
    const after = await captureState(client, state.fixture, state);
    const afterDigest = digest(after);
    verifyRestoration(state, afterDigest);
    const completed = {
      action: state.pending.action,
      actionIteration: state.pending.actionIteration,
      completedAt: new Date().toISOString(),
      index: state.pending.index,
      beforeDigest: state.pending.beforeDigest,
      writtenDigest: state.pending.writtenDigest,
      restoredDigest: afterDigest,
      manualReviewRequired: state.pending.manualReviewRequired,
      undoVerified: !state.pending.manualReviewRequired,
    };
    state.completed.push(completed);
    state.pending = null;
    await saveState(options, state);
    return {
      ...completed,
      completedCount: state.completed.length,
      mode: "verify",
      remainingCount:
        completed.action === "clone_group_reference"
          ? 30 - state.completed.length
          : 200 - state.completed.length,
    };
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function status(options) {
  const state = await loadState(options.stateFile);
  let restoredDigest;
  if (options.mode !== "status") {
    if (options.projectFile && path.relative(options.projectFile, state.fixture.projectFile) !== "") {
      throw new Error("Prepared fixture does not match --project-file.");
    }
    if (state.pending) throw new Error("Cannot check a fixture with a pending write.");
    const { client } = await openClient();
    try {
      const current = await bridgeBaseline(client, state.fixture.projectFile);
      const reload = options.mode === "after-reload";
      assertStableBaseline(state, current, !reload);
      if (reload && current.sessionToken === state.sessionToken) {
        throw new Error("Stage 3 reload did not change session.");
      }
      restoredDigest = digest(await captureState(client, state.fixture, current));
      verifyRestoration(state, restoredDigest);
      if (reload) {
        state.sessionToken = current.sessionToken;
        await saveState(options, state);
      }
    } finally {
      await client.close().catch(() => undefined);
    }
  }
  const counts = Object.fromEntries(STAGE3_VERIFIED_WRITE_ACTIONS.map((action) => [action, 0]));
  let linkedCloneCount = 0;
  for (const entry of state.completed) {
    if (entry.action === "clone_group_reference") linkedCloneCount += 1;
    else counts[entry.action] += 1;
  }
  const ordinaryCompletedCount = state.completed.length - linkedCloneCount;
  return {
    actionCounts: counts,
    completedCount: state.completed.length,
    linkedCloneCount,
    linkedCloneRemainingCount: 30 - linkedCloneCount,
    mode: options.mode,
    restoredDigest,
    manualReviewCount: state.completed.filter((item) => item.manualReviewRequired).length,
    ordinaryCompletedCount,
    pending: state.pending,
    preparedDigest: state.preparedDigest,
    remainingCount: 200 - ordinaryCompletedCount,
    stateFile: options.stateFile,
  };
}

async function cleanup(options) {
  const state = await loadState(options.stateFile);
  await rm(state.temporaryDirectory, { force: true, recursive: true });
  await rm(options.stateFile, { force: true });
  return { mode: "cleanup", removedRuntimeState: true };
}

const modes = {
  prepare,
  write: runWrite,
  "linked-clone-write": runWrite,
  verify: verifyUndo,
  status,
  checkpoint: status,
  "after-reload": status,
  cleanup,
};

try {
  const options = parseArguments(process.argv.slice(2));
  const result = await modes[options.mode](options);
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
