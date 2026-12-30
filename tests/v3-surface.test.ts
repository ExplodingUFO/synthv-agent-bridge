import { V3ContextStore } from "../src/v3-context-store.js";
import { V3SessionTracker, waitForSessionTokenChange } from "../src/v3-surface.js";
import { queryProjectorTesting } from "../src/v3-query-projector.js";
import { addNestedContexts } from "../src/context-capture.js";
import { expandContext } from "../src/context-expansion.js";
import { normalizePhraseReadInclude } from "../src/phrase-projection.js";
import assert from "node:assert/strict";
import test from "node:test";

import { GuardTokenStore } from "../src/guard-token-store.js";
const GROUP_UUID = "8ab8ba75-f776-402b-a8bb-ee1f64bcf95e";

test("v3 context expands one scope guard across a batch note edit", () => {
  const contexts = new V3ContextStore();
  const contextId = contexts.issue({
    sourceAction: "get_track_notes",
    targetKind: "group",
    trackIndex: 2,
    groupIndex: 3,
    groupUuid: GROUP_UUID,
    referenceFingerprint: "reference",
    noteFingerprints: new Map([
      [7, "note-7"],
      [8, "note-8"],
    ]),
    pitchControlFingerprints: new Map(),
    automationFingerprints: new Map(),
  });

  const expanded = expandContext(
    "edit_notes",
    {
      edits: [
        { index: 7, changes: { pitch: 64 } },
        { noteIndex: 8, changes: { duration: 123 } },
      ],
    },
    contextId,
    contexts,
  );

  assert.equal(expanded.trackIndex, 2);
  assert.equal(expanded.groupIndex, 3);
  assert.equal(expanded.groupUuid, GROUP_UUID);
  assert.deepEqual(expanded.edits, [
    { noteIndex: 7, fingerprint: "note-7", changes: { pitch: 64 } },
    { noteIndex: 8, fingerprint: "note-8", changes: { duration: 123 } },
  ]);
});

test("v3 context refuses a note missing from the original read", () => {
  const contexts = new V3ContextStore();
  const contextId = contexts.issue({
    sourceAction: "get_track_notes",
    targetKind: "group",
    trackIndex: 1,
    groupUuid: GROUP_UUID,
    noteFingerprints: new Map([[1, "note-1"]]),
    pitchControlFingerprints: new Map(),
    automationFingerprints: new Map(),
  });

  assert.throws(
    () =>
      expandContext(
        "delete_notes",
        { notes: [{ index: 2 }] },
        contextId,
        contexts,
      ),
    /does not contain a guard/u,
  );
});

test("v3 context expands one same-Group tuning batch", () => {
  const contexts = new V3ContextStore();
  const contextId = contexts.issue({
    sourceAction: "get_phrase_context",
    targetKind: "group",
    trackIndex: 2,
    groupIndex: 3,
    groupUuid: GROUP_UUID,
    referenceFingerprint: "reference",
    noteFingerprints: new Map([[7, "note-7"]]),
    pitchControlFingerprints: new Map([
      [4, "pitch-4"],
      [5, "pitch-5"],
    ]),
    automationFingerprints: new Map([
      ["loudness", "loudness-guard"],
      ["tension", "tension-guard"],
    ]),
  });

  const expanded = expandContext(
    "apply_group_tuning",
    {
      summary: "one pass",
      voice: { vocalModes: [{ name: "Soft", pitch: 20 }] },
      noteEdits: [
        {
          index: 7,
          phonemeChanges: {
            phonemeAttributes: [{ strength: 0.8 }],
          },
        },
      ],
      automations: [
        { parameter: "loudness", clearMode: "none", points: [] },
        { parameter: "tension", clearMode: "none", points: [] },
      ],
      pitchControls: {
        edits: [
          { index: 4, changes: { pitch: 0.25 } },
        ],
        deletes: [
          { index: 5 },
        ],
      },
    },
    contextId,
    contexts,
  );

  assert.equal(expanded.trackIndex, 2);
  assert.equal(expanded.groupIndex, 3);
  assert.equal(expanded.groupUuid, GROUP_UUID);
  assert.equal(expanded.referenceFingerprint, "reference");
  assert.deepEqual(expanded.noteEdits, [
    {
      noteIndex: 7,
      fingerprint: "note-7",
      phonemeChanges: {
        phonemeAttributes: [{ strength: 0.8 }],
      },
    },
  ]);
  assert.deepEqual(expanded.automations, [
    {
      parameter: "loudness",
      expectedFingerprint: "loudness-guard",
      clearMode: "none",
      points: [],
    },
    {
      parameter: "tension",
      expectedFingerprint: "tension-guard",
      clearMode: "none",
      points: [],
    },
  ]);
  assert.deepEqual(expanded.pitchControls, {
    edits: [
      {
        pitchControlIndex: 4,
        fingerprint: "pitch-4",
        changes: { pitch: 0.25 },
      },
    ],
    deletes: [
      {
        pitchControlIndex: 5,
        fingerprint: "pitch-5",
      },
    ],
  });
});

test("v3 add_pitch_controls accepts array payloads without guard expansion", () => {
  const controls = [
    { kind: "point" as const, position: 0, pitch: 60 },
  ];
  const expanded = expandContext(
    "add_pitch_controls",
    {
      trackIndex: 1,
      groupIndex: 2,
      pitchControls: controls,
    },
    undefined,
    new V3ContextStore(),
  );
  assert.deepEqual(expanded, {
    trackIndex: 1,
    groupIndex: 2,
    pitchControls: controls,
  });
});

test("v3 expands every guarded context note for one deterministic transform", () => {
  const contexts = new V3ContextStore();
  const contextId = contexts.issue({
    sourceAction: "get_track_notes",
    targetKind: "group",
    trackIndex: 2,
    groupIndex: 3,
    groupUuid: GROUP_UUID,
    referenceFingerprint: "reference",
    noteFingerprints: new Map([
      [8, "note-8"],
      [7, "note-7"],
    ]),
    pitchControlFingerprints: new Map(),
    automationFingerprints: new Map(),
  });

  const expanded = expandContext(
    "transform_notes",
    {
      target: "contextNotes",
      transform: { onsetOffsetSeconds: 2 },
    },
    contextId,
    contexts,
  );

  assert.equal(expanded.trackIndex, 2);
  assert.equal(expanded.groupIndex, 3);
  assert.equal(expanded.groupUuid, GROUP_UUID);
  assert.equal(expanded.target, undefined);
  assert.deepEqual(expanded.notes, [
    { noteIndex: 7, fingerprint: "note-7" },
    { noteIndex: 8, fingerprint: "note-8" },
  ]);
});

test("v3 context-note transforms reject ambiguous or missing context targets", () => {
  const contexts = new V3ContextStore();
  const contextId = contexts.issue({
    sourceAction: "get_track_notes",
    targetKind: "group",
    trackIndex: 1,
    groupUuid: GROUP_UUID,
    noteFingerprints: new Map([[1, "note-1"]]),
    pitchControlFingerprints: new Map(),
    automationFingerprints: new Map(),
  });

  assert.throws(
    () =>
      expandContext(
        "transform_notes",
        {
          target: "contextNotes",
          notes: [{ index: 1 }],
          transform: { pitchOffsetSemitones: 1 },
        },
        contextId,
        contexts,
      ),
    /cannot be combined with args\.notes/u,
  );
  assert.throws(
    () =>
      expandContext(
        "transform_notes",
        {
          target: "contextNotes",
          transform: { pitchOffsetSemitones: 1 },
        },
        undefined,
        contexts,
      ),
    /requires a fresh contextId/u,
  );
});

test("v3 note insertion ensures an editable non-main group by default", () => {
  const contexts = new V3ContextStore();
  const automatic = expandContext(
    "add_notes",
    { trackIndex: 1, groupIndex: 1, notes: [] },
    undefined,
    contexts,
  );
  const explicitTarget = expandContext(
    "add_notes",
    {
      trackIndex: 1,
      groupIndex: 1,
      notes: [],
      grouping: "target",
    },
    undefined,
    contexts,
  );
  const scoreImport = expandContext(
    "import_monophonic_score",
    {
      trackIndex: 1,
      groupIndex: 1,
      filePath: "D:\\scores\\lead.musicxml",
      expectedFileFingerprint: `sha256:${"a".repeat(64)}`,
      rightsConfirmed: true,
    },
    undefined,
    contexts,
  );

  assert.equal(automatic.grouping, "ensureNonMain");
  assert.equal(explicitTarget.grouping, "target");
  assert.equal(scoreImport.grouping, "ensureNonMain");
});

test("v3 score import inherits only the target Group locator from context", () => {
  const contexts = new V3ContextStore();
  const contextId = contexts.issue({
    sourceAction: "get_track_notes",
    targetKind: "group",
    trackIndex: 2,
    groupIndex: 3,
    groupUuid: GROUP_UUID,
    noteFingerprints: new Map(),
    pitchControlFingerprints: new Map(),
    automationFingerprints: new Map(),
  });

  const expanded = expandContext(
    "import_monophonic_score",
    {
      filePath: "D:\\scores\\lead.mid",
      expectedFileFingerprint: `sha256:${"b".repeat(64)}`,
      rightsConfirmed: true,
    },
    contextId,
    contexts,
  );

  assert.equal(expanded.trackIndex, 2);
  assert.equal(expanded.groupIndex, 3);
  assert.equal(expanded.groupUuid, GROUP_UUID);
  assert.equal(expanded.grouping, "ensureNonMain");
});

test("get_track_notes nested Group contexts retain the parent track locator", () => {
  const contexts = new V3ContextStore();
  const guards = new GuardTokenStore();
  const result: Record<string, unknown> = {
    track: {
      trackIndex: 4,
      fingerprint: "main-group:track-main",
      mainGroupUuid: "track-main",
    },
    groups: [
      {
        groupIndex: 2,
        groupUuid: GROUP_UUID,
        referenceFingerprint: "reference",
        notes: [{ noteIndex: 7, fingerprint: "note-7" }],
      },
    ],
  };

  addNestedContexts(
    "get_track_notes",
    result,
    contexts,
    guards,
  );

  const group = (result.groups as Array<Record<string, unknown>>)[0];
  assert.ok(group);
  assert.equal(group.trackIndex, 4);
  assert.equal(typeof group.contextId, "string");
  const context = contexts.resolve(group.contextId as string);
  assert.equal(context.sourceAction, "get_track_notes");
  assert.equal(context.targetKind, "group");
  assert.equal(context.trackIndex, 4);
  assert.equal(context.groupIndex, 2);
  assert.equal(context.groupUuid, GROUP_UUID);
  assert.equal(context.noteFingerprints.get(7), "note-7");
});

test("list_note_groups writeIntent Context retains private library guards", () => {
  const contexts = new V3ContextStore();
  const result: {
    groups: Record<string, unknown>[];
  } = {
    groups: [
      {
        libraryIndex: 3,
        groupUuid: GROUP_UUID,
        fingerprint: "library-group-fingerprint",
        name: "Shared Group",
        referenceCount: 2,
      },
    ],
  };

  addNestedContexts(
    "list_note_groups",
    result,
    contexts,
    new GuardTokenStore(),
    "writeIntent",
    "library-session",
  );

  const group = result.groups[0];
  assert.equal(typeof group?.contextId, "string");
  assert.equal(group?.groupUuid, undefined);
  assert.equal(group?.fingerprint, undefined);
  assert.throws(() => expandContext(
    "delete_note_group", {}, group?.contextId as string, contexts,
  ), { code: "SHARED_GROUP_WRITE" });
  assert.deepEqual(
    expandContext(
      "delete_note_group",
      { sharedGroupPolicy: "allowAllReferences", expectedReferenceCount: 2 },
      group?.contextId as string,
      contexts,
    ),
    {
      libraryIndex: 3,
      groupUuid: GROUP_UUID,
      expectedFingerprint: "library-group-fingerprint",
      sharedGroupPolicy: "allowAllReferences",
      expectedReferenceCount: 2,
    },
  );
});

test("locator-only reads do not mint write-capable contexts", () => {
  const contexts = new V3ContextStore();
  const result: Record<string, unknown> = {
    trackIndex: 2,
    trackName: "Lead",
    gainDecibel: 0,
  };

  addNestedContexts(
    "get_track_mixer",
    result,
    contexts,
    new GuardTokenStore(),
  );

  assert.equal(result.contextId, undefined);
});

test("focused mixer guards mint a scoped writeIntent Context without exposing the guard", () => {
  const contexts = new V3ContextStore();
  const result: Record<string, unknown> = {
    trackIndex: 2,
    trackName: "Lead",
    trackFingerprint: "main-group:private-track-uuid",
    gainDecibel: 0,
  };

  addNestedContexts(
    "get_track_mixer",
    result,
    contexts,
    new GuardTokenStore(),
    "writeIntent",
    "session-a",
  );

  assert.equal(typeof result.contextId, "string");
  assert.equal(result.trackFingerprint, undefined);
  const context = contexts.resolve(result.contextId as string, "writeIntent");
  assert.equal(context.targetKind, "track");
  assert.equal(context.trackIndex, 2);
  assert.equal(context.trackFingerprint, "main-group:private-track-uuid");
  assert.equal(context.sessionToken, "session-a");
});

test("contextId rejects explicit scope conflicts and incompatible targets", () => {
  const contexts = new V3ContextStore();
  const groupContextId = contexts.issue({
    sourceAction: "get_track_notes",
    targetKind: "group",
    trackIndex: 2,
    groupIndex: 3,
    groupUuid: GROUP_UUID,
    noteFingerprints: new Map([[1, "note-1"]]),
    pitchControlFingerprints: new Map(),
    automationFingerprints: new Map(),
  });

  assert.throws(
    () =>
      expandContext(
        "edit_notes",
        {
          trackIndex: 9,
          edits: [{ noteIndex: 1, changes: { pitch: 61 } }],
        },
        groupContextId,
        contexts,
      ),
    /trackIndex conflicts/u,
  );

  const trackContextId = contexts.issue({
    sourceAction: "list_tracks",
    targetKind: "track",
    trackIndex: 2,
    trackFingerprint: "track",
    noteFingerprints: new Map(),
    pitchControlFingerprints: new Map(),
    automationFingerprints: new Map(),
  });
  assert.throws(
    () =>
      expandContext(
        "edit_notes",
        { edits: [{ noteIndex: 1, fingerprint: "note", changes: { pitch: 61 } }] },
        trackContextId,
        contexts,
      ),
    /cannot target edit_notes/u,
  );
});

test("set_selection consumes only a compatible piano-roll Group context", () => {
  const contexts = new V3ContextStore();
  const contextId = contexts.issue({
    sourceAction: "get_track_notes",
    targetKind: "group",
    trackIndex: 2,
    groupIndex: 3,
    groupUuid: GROUP_UUID,
    noteFingerprints: new Map([[1, "note-1"]]),
    pitchControlFingerprints: new Map(),
    automationFingerprints: new Map(),
  });

  assert.deepEqual(
    expandContext(
      "set_selection",
      {
        scope: "pianoRoll",
        operation: "replace",
        kind: "notes",
        notes: [{ noteIndex: 1 }],
      },
      contextId,
      contexts,
    ),
    {
      scope: "pianoRoll",
      operation: "replace",
      kind: "notes",
      notes: [{ noteIndex: 1 }],
      trackIndex: 2,
      groupIndex: 3,
      groupUuid: GROUP_UUID,
    },
  );

  assert.throws(
    () =>
      expandContext(
        "set_selection",
        {
          scope: "pianoRoll",
          operation: "replace",
          kind: "notes",
          trackIndex: 9,
          notes: [{ noteIndex: 1 }],
        },
        contextId,
        contexts,
      ),
    /trackIndex conflicts/u,
  );
});

test("selection write readback hides the private Group UUID", () => {
  const contexts = new V3ContextStore();
  const guardTokens = new GuardTokenStore();
  const result: Record<string, unknown> = {
    current: {
      trackIndex: 2,
      groupIndex: 3,
      groupUuid: GROUP_UUID,
    },
    selectedNotes: [
      {
        noteIndex: 1,
        fingerprint: "note-1",
      },
    ],
    selectedPitchControls: [],
  };

  addNestedContexts(
    "get_selection",
    result,
    contexts,
    guardTokens,
    "readOnly",
    "selection-session",
  );

  assert.equal(
    Object.hasOwn(result.current as Record<string, unknown>, "groupUuid"),
    false,
  );
  assert.equal(
    Object.hasOwn(
      (result.selectedNotes as Record<string, unknown>[])[0]!,
      "fingerprint",
    ),
    false,
  );
  assert.equal(typeof result.contextId, "string");
});

test("contextId fails closed for UI operations that do not consume it", () => {
  const contexts = new V3ContextStore();
  const contextId = contexts.issue({
    sourceAction: "get_track_notes",
    targetKind: "group",
    trackIndex: 2,
    groupIndex: 3,
    groupUuid: GROUP_UUID,
    noteFingerprints: new Map(),
    pitchControlFingerprints: new Map(),
    automationFingerprints: new Map(),
  });

  assert.throws(
    () =>
      expandContext(
        "playback",
        { operation: "status" },
        contextId,
        contexts,
      ),
    /cannot target playback/u,
  );
  assert.throws(
    () =>
      expandContext(
        "set_selection",
        {
          scope: "arrangement",
          operation: "replace",
          kind: "groups",
          groups: [{ trackIndex: 2, groupIndex: 3 }],
        },
        contextId,
        contexts,
      ),
    /cannot target set_selection/u,
  );
  assert.throws(
    () =>
      expandContext(
        "set_selection",
        { scope: "pianoRoll", operation: "clear", kind: "notes" },
        contextId,
        contexts,
      ),
    /cannot target set_selection/u,
  );
});

test("untyped contexts fail closed even for otherwise compatible actions", () => {
  const contexts = new V3ContextStore();
  const contextId = contexts.issue({
    trackIndex: 2,
    groupIndex: 3,
    groupUuid: GROUP_UUID,
    noteFingerprints: new Map([[1, "note-1"]]),
    pitchControlFingerprints: new Map(),
    automationFingerprints: new Map(),
  });

  assert.throws(
    () =>
      expandContext(
        "edit_notes",
        { edits: [{ noteIndex: 1, changes: { pitch: 61 } }] },
        contextId,
        contexts,
      ),
    /cannot target edit_notes/u,
  );
});

test("track contexts locate track reads without becoming Group contexts", () => {
  const contexts = new V3ContextStore();
  const contextId = contexts.issue({
    sourceAction: "list_tracks",
    targetKind: "track",
    trackIndex: 5,
    trackFingerprint: "track-5",
    noteFingerprints: new Map(),
    pitchControlFingerprints: new Map(),
    automationFingerprints: new Map(),
  });

  assert.deepEqual(
    expandContext("get_track_notes", {}, contextId, contexts),
    { trackIndex: 5 },
  );
});

test("v3 Retake reads keep the note fingerprint inside a write-intent Context", () => {
  const contexts = new V3ContextStore();
  const result: Record<string, unknown> = {
    trackIndex: 2,
    groupIndex: 3,
    groupUuid: GROUP_UUID,
    noteIndex: 7,
    noteFingerprint: "private-note-fingerprint-with-lyric-content",
    takeCount: 2,
  };

  addNestedContexts(
    "get_note_retakes",
    result,
    contexts,
    new GuardTokenStore(),
    "writeIntent",
    "session-retake",
  );

  assert.equal(result.noteFingerprint, undefined);
  assert.equal(result.groupUuid, undefined);
  const contextId = result.contextId;
  assert.equal(typeof contextId, "string");
  const context = contexts.resolve(contextId as string, "writeIntent");
  assert.equal(
    context.noteFingerprints.get(7),
    "private-note-fingerprint-with-lyric-content",
  );
  assert.deepEqual(
    expandContext(
      "generate_note_retake",
      { noteIndex: 7, newPitch: true },
      contextId as string,
      contexts,
      "writeIntent",
    ),
    {
      trackIndex: 2,
      groupIndex: 3,
      groupUuid: GROUP_UUID,
      noteIndex: 7,
      fingerprint: "private-note-fingerprint-with-lyric-content",
      newPitch: true,
    },
  );
});

test("v3 guardless Group reads still redact the private Group UUID", () => {
  const contexts = new V3ContextStore();
  const result: Record<string, unknown> = {
    trackIndex: 1,
    groupIndex: 2,
    groupUuid: GROUP_UUID,
    pitchControlCount: 0,
    pitchControls: [],
  };

  addNestedContexts(
    "get_pitch_controls",
    result,
    contexts,
    new GuardTokenStore(),
    "readOnly",
    "session-empty-pitch-controls",
  );

  assert.equal(result.groupUuid, undefined);
  assert.equal(result.contextId, undefined);
});

test("v3 guardless Track pages still redact the private main Group UUID", () => {
  const contexts = new V3ContextStore();
  const result: Record<string, unknown> = {
    trackCount: 1,
    tracks: [
      {
        trackIndex: 1,
        mainGroupUuid: GROUP_UUID,
        name: "Guardless Track",
      },
    ],
  };

  addNestedContexts(
    "list_tracks",
    result,
    contexts,
    new GuardTokenStore(),
    "readOnly",
    "session-guardless-track",
  );

  const track = (result.tracks as Record<string, unknown>[])[0];
  assert.equal(track?.mainGroupUuid, undefined);
  assert.equal(track?.contextId, undefined);
});

test("v3 Track-note reads remove the nested Track fingerprint", () => {
  const contexts = new V3ContextStore();
  const result: Record<string, unknown> = {
    trackIndex: 2,
    track: {
      trackIndex: 2,
      name: "Lead",
      fingerprint: "private-track-fingerprint",
    },
    groups: [
      {
        groupIndex: 1,
        groupUuid: GROUP_UUID,
        referenceFingerprint: "private-reference-fingerprint",
        notes: [],
      },
    ],
  };

  addNestedContexts(
    "get_track_notes",
    result,
    contexts,
    new GuardTokenStore(),
    "readOnly",
    "session-track-notes",
  );

  assert.equal(
    (result.track as Record<string, unknown>).fingerprint,
    undefined,
  );
  assert.doesNotMatch(JSON.stringify(result), /private-track-fingerprint/u);
});

test("v3 Group Voice refresh defaults to a compact write-ready projection", () => {
  assert.deepEqual(queryProjectorTesting.defaultReadFields("get_group_voice"), [
    "trackIndex",
    "groupIndex",
    "parameters",
    "vocalModes",
  ]);
  assert.equal(queryProjectorTesting.defaultReadFields("get_project_info"), undefined);

  const projected = queryProjectorTesting.projectFields(
    {
      trackIndex: 1,
      groupIndex: 2,
      parameters: { tension: 0 },
      vocalModes: { Soft: { pitch: 10 } },
      rawVoice: { duplicated: true },
      experimentalUnison: { singers: 1 },
      phonemeCapabilities: { strengthRetained: true },
      contextId: "ctx_voice",
    },
    queryProjectorTesting.defaultReadFields("get_group_voice") ?? [],
  );

  assert.deepEqual(projected, {
    trackIndex: 1,
    groupIndex: 2,
    parameters: { tension: 0 },
    vocalModes: { Soft: { pitch: 10 } },
    contextId: "ctx_voice",
  });
  assert.ok(JSON.stringify(projected).length < 220);
});

test("v3 context store evicts by total guard weight", () => {
  const contexts = new V3ContextStore(10, 3);
  const first = contexts.issue({
    noteFingerprints: new Map([
      [1, "one"],
      [2, "two"],
    ]),
    pitchControlFingerprints: new Map(),
    automationFingerprints: new Map(),
  });
  const second = contexts.issue({
    noteFingerprints: new Map([[3, "three"]]),
    pitchControlFingerprints: new Map(),
    automationFingerprints: new Map(),
  });

  assert.throws(() => contexts.resolve(first), /unknown or expired/u);
  assert.equal(contexts.resolve(second).noteFingerprints.get(3), "three");
});

test("session changes clear context and Guard Token stores", () => {
  const tracker = new V3SessionTracker();
  assert.equal(tracker.observe(undefined), undefined);
  assert.equal(tracker.observe("session-a"), undefined);
  assert.equal(tracker.observe("session-a"), undefined);
  assert.deepEqual(tracker.observe("session-b"), {
    previousSessionToken: "session-a",
    currentSessionToken: "session-b",
  });

  const contexts = new V3ContextStore();
  const contextId = contexts.issue({
    noteFingerprints: new Map([[1, "note"]]),
    pitchControlFingerprints: new Map(),
    automationFingerprints: new Map(),
  });
  contexts.clear();
  assert.throws(() => contexts.resolve(contextId), /unknown or expired/u);

  const guards = new GuardTokenStore();
  const guardToken = guards.issue("note", {
    kind: "note",
    trackIndex: 1,
    groupUuid: GROUP_UUID,
    noteIndex: 1,
  });
  guards.clear();
  assert.throws(
    () =>
      guards.resolve(guardToken, {
        kind: "note",
        trackIndex: 1,
        groupUuid: GROUP_UUID,
        noteIndex: 1,
      }),
    /unknown or expired/u,
  );
});

test("reload waiting observes a delayed SynthV session token", async () => {
  const tokens = ["session-a", "session-a", "session-b"];
  const changed = await waitForSessionTokenChange(
    async () => tokens.shift(),
    "session-a",
    1_000,
    1,
  );
  assert.equal(changed, "session-b");

  const unchanged = await waitForSessionTokenChange(
    async () => "session-a",
    "session-a",
    0,
    1,
  );
  assert.equal(unchanged, undefined);
});

test("v3 phrase reads promote nested include projections before Guard capture", () => {
  const args: Record<string, unknown> = {
    include: [
      "notes",
      "voice",
      "automation",
      "analysis",
      "pitchAnalysis",
    ],
    automationParameters: [
      "loudness",
      "tension",
      "breathiness",
      "pitchDelta",
      "vibratoEnv",
    ],
    pitchAnalysisFrames: 168,
  };

  const include = normalizePhraseReadInclude(undefined, args);

  assert.deepEqual(include, [
    "notes",
    "voice",
    "automation",
    "analysis",
    "pitchAnalysis",
  ]);
  assert.equal("include" in args, false);
  assert.deepEqual(args.automationParameters, [
    "loudness",
    "tension",
    "breathiness",
    "pitchDelta",
    "vibratoEnv",
  ]);
  assert.equal(args.pitchAnalysisFrames, 168);
});

test("v3 phrase reads reject conflicting include locations", () => {
  assert.throws(
    () =>
      normalizePhraseReadInclude(
        ["notes", "voice", "automation"],
        { include: ["notes", "voice", "pitchAnalysis"] },
      ),
    /supplied in both sv_query\.include and args\.include with different values/u,
  );

  const duplicateArgs: Record<string, unknown> = {
    include: ["automation", "voice", "notes"],
  };
  assert.deepEqual(
    normalizePhraseReadInclude(
      ["notes", "voice", "automation"],
      duplicateArgs,
    ),
    ["notes", "voice", "automation"],
  );
  assert.equal("include" in duplicateArgs, false);
});

test("explicit phrase diagnostics survive the default non-debug projection", () => {
  assert.equal(
    queryProjectorTesting.shouldStripDiagnostics(
      "get_phrase_context",
      ["notes", "diagnostics"],
      false,
    ),
    false,
  );
  assert.equal(
    queryProjectorTesting.shouldStripDiagnostics(
      "get_phrase_context",
      ["notes"],
      false,
    ),
    true,
  );
  assert.equal(
    queryProjectorTesting.shouldStripDiagnostics("get_phrase_context", ["notes"], true),
    false,
  );
});

test("v3 phrase projection removes unused sections and redundant note fields", () => {
  const result = {
    notes: [
      {
        noteIndex: 1,
        onset: 10,
        duration: 20,
        endPosition: 30,
        absoluteOnset: 110,
        absoluteEnd: 130,
        absoluteOnsetSeconds: 1,
        absoluteEndSeconds: 1.5,
        absoluteDurationSeconds: 0.5,
        pitch: 60,
      },
    ],
    voice: {},
    automation: [],
    analysis: {},
    recommendations: [],
    pitchAnalysis: {},
    selectionContext: {},
  };

  queryProjectorTesting.projectIncludes(result, ["notes", "analysis"]);
  queryProjectorTesting.compactPhraseNotes(result);

  assert.deepEqual(Object.keys(result).sort(), ["analysis", "notes"]);
  const note = result.notes[0];
  assert.ok(note);
  assert.equal("absoluteOnset" in note, false);
  assert.equal("absoluteEndSeconds" in note, false);
  assert.equal(note.absoluteDurationSeconds, 0.5);
  assert.equal(note.onset, 10);
});

test("v3 dense rows preserve every note field", () => {
  const notes = Array.from({ length: 24 }, (_, index) => ({
    noteIndex: index + 1,
    lyrics: `词${index + 1}`,
    pitch: 60 + (index % 5),
  }));
  const result: Record<string, unknown> = { notes };
  queryProjectorTesting.denseNotes(result, "auto");

  assert.equal(result.noteFormat, "rows");
  assert.deepEqual(result.notes, {
    columns: ["noteIndex", "lyrics", "pitch"],
    rows: notes.map((note) => [note.noteIndex, note.lyrics, note.pitch]),
  });
});

test("v3 track note reads compact and densify nested group notes", () => {
  const makeNote = (index: number) => ({
    noteIndex: index,
    fingerprint: `note-${index}`,
    onset: index * 100,
    duration: 100,
    endPosition: index * 100 + 100,
    pitch: 60,
    lyrics: `词${index}`,
    absoluteOnset: 1000 + index * 100,
    absoluteEnd: 1100 + index * 100,
    onsetQuarters: index,
    durationQuarters: 1,
    absoluteOnsetSeconds: index * 0.5,
    absoluteEndSeconds: index * 0.5 + 0.5,
    absoluteDurationSeconds: 0.5,
  });
  const result: Record<string, unknown> = {
    track: { trackIndex: 1 },
    groups: [
      { groupIndex: 1, notes: Array.from({ length: 24 }, (_, i) => makeNote(i + 1)) },
    ],
  };

  queryProjectorTesting.compactTrackNoteGroups(result, "auto");

  const group = (result.groups as Record<string, unknown>[])[0];
  assert.ok(group);
  assert.equal(group.noteFormat, "rows");
  const notes = group.notes as { columns: string[]; rows: unknown[][] };
  assert.equal(notes.rows.length, 24);
  for (const dropped of [
    "absoluteOnset",
    "absoluteEnd",
    "absoluteEndSeconds",
    "endPosition",
    "onsetQuarters",
    "durationQuarters",
  ]) {
    assert.equal(notes.columns.includes(dropped), false, dropped);
  }
  for (const kept of [
    "noteIndex",
    "fingerprint",
    "onset",
    "duration",
    "pitch",
    "lyrics",
    "absoluteOnsetSeconds",
    "absoluteDurationSeconds",
  ]) {
    assert.equal(notes.columns.includes(kept), true, kept);
  }
});

test("v3 field projection warns instead of returning a silent empty result", () => {
  const root = {
    track: { trackIndex: 1 },
    groups: [{ groupIndex: 1, notes: [] }],
    page: { offset: 0, limit: 64 },
  };

  const missed = queryProjectorTesting.fieldProjectionWarning(root, ["noteIndex", "lyrics"]);
  assert.ok(missed);
  assert.match(String(missed.projectionWarning), /top-level keys only/);
  assert.deepEqual(missed.requestedFields, ["noteIndex", "lyrics"]);
  assert.deepEqual(missed.availableFields, ["track", "groups", "page"]);

  assert.equal(
    queryProjectorTesting.fieldProjectionWarning(root, ["groups"]),
    undefined,
  );
});

test("v3 Pitch Control arrays expand without being read as tuning objects", () => {
  const contexts = new V3ContextStore();
  const contextId = contexts.issue({
    sourceAction: "get_pitch_controls",
    targetKind: "group",
    trackIndex: 1,
    groupIndex: 2,
    groupUuid: GROUP_UUID,
    referenceFingerprint: "reference",
    noteFingerprints: new Map(),
    pitchControlFingerprints: new Map([[1, "pitch-1"]]),
    automationFingerprints: new Map(),
  });

  const added = expandContext(
    "add_pitch_controls",
    { pitchControls: [{ kind: "point", position: 0, pitch: 61 }] },
    contextId,
    contexts,
  );
  assert.deepEqual(added.pitchControls, [
    { kind: "point", position: 0, pitch: 61 },
  ]);

  const deleted = expandContext(
    "delete_pitch_controls",
    { pitchControls: [{ pitchControlIndex: 1 }] },
    contextId,
    contexts,
  );
  assert.deepEqual(deleted.pitchControls, [
    { pitchControlIndex: 1, fingerprint: "pitch-1" },
  ]);
});

test("v3 note guards fail closed in TypeScript without a Context", () => {
  const contexts = new V3ContextStore();

  assert.throws(
    () =>
      expandContext(
        "edit_notes",
        {
          trackIndex: 1,
          groupIndex: 1,
          edits: [{ noteIndex: 4, changes: { lyrics: "啊" } }],
        },
        undefined,
        contexts,
      ),
    /edits\[1\]\.fingerprint is required without a writeIntent contextId/,
  );

  assert.doesNotThrow(() =>
    expandContext(
      "edit_notes",
      {
        trackIndex: 1,
        groupIndex: 1,
        edits: [
          { noteIndex: 4, fingerprint: "note-4", changes: { lyrics: "啊" } },
        ],
      },
      undefined,
      contexts,
    ),
  );
});

test("a new non-main Group stays editable without acquiring library deletion rights", () => {
  const contexts = new V3ContextStore();
  for (const action of ["add_notes", "import_monophonic_score"]) {
    const root: Record<string, unknown> = {
      trackIndex: 1, groupIndex: 2, groupUuid: GROUP_UUID,
      createdGroup: true, libraryIndex: 3, referenceFingerprint: "ref",
      notes: [{ noteIndex: 1, fingerprint: "n1" }],
    };
    addNestedContexts(action, root, contexts, new GuardTokenStore());
    const id = root.contextId as string;
    assert.equal(contexts.resolve(id).targetKind, "group");
    const result = expandContext("edit_notes", {
      edits: [{ index: 1, changes: { pitch: 65 } }],
    }, id, contexts);
    assert.deepEqual(result.edits, [{ noteIndex: 1, fingerprint: "n1", changes: { pitch: 65 } }]);
    assert.throws(() => expandContext("delete_note_group", {}, id, contexts),
      { code: "CONTEXT_INCOMPATIBLE" });
  }
});

test("instrumental references authorize reference operations only", () => {
  const contexts = new V3ContextStore();
  const group: Record<string, unknown> = {
    groupIndex: 2, instrumental: true, referenceFingerprint: "instrument",
  };
  addNestedContexts("get_track_notes", { trackIndex: 4, groups: [group] },
    contexts, new GuardTokenStore());
  const id = group.contextId as string;
  assert.deepEqual(expandContext("delete_group_reference", {}, id, contexts), {
    trackIndex: 4, groupIndex: 2, referenceFingerprint: "instrument",
  });
  assert.throws(() => expandContext("add_notes", {}, id, contexts),
    { code: "CONTEXT_INCOMPATIBLE" });
});

test("explicit guards cannot extend a Context or override a conflicting index alias", () => {
  const contexts = new V3ContextStore();
  const id = contexts.issue({
    targetKind: "group", trackIndex: 1, groupIndex: 2, groupUuid: GROUP_UUID,
    noteFingerprints: new Map([[1, "n1"]]),
    pitchControlFingerprints: new Map([[1, "p1"]]),
    automationFingerprints: new Map(),
  });
  for (const [action, args] of [
    ["delete_notes", { notes: [{ noteIndex: 1, index: 2 }] }],
    ["delete_notes", { notes: [{ noteIndex: 2, fingerprint: "n2" }] }],
    ["activate_note_retake", { noteIndex: 2, fingerprint: "n2" }],
    ["edit_pitch_controls", { edits: [{ pitchControlIndex: 1, index: 2 }] }],
    ["delete_pitch_controls", { pitchControls: [{ index: 2, fingerprint: "p2" }] }],
    ["apply_group_tuning", { pitchControls: { deletes: [{ index: 2, fingerprint: "p2" }] } }],
    ["script_data", { objectType: "note", noteIndex: 2, fingerprint: "n2" }],
    ["script_data", { objectType: "pitchControl", pitchControlIndex: 2, fingerprint: "p2" }],
  ] as const) {
    assert.throws(() => expandContext(action, args, id, contexts),
      { code: "CONTEXT_SCOPE_MISMATCH" }, action);
  }
  assert.throws(() => expandContext("delete_notes", {
    notes: [{ index: 1, noteIndex: 2, fingerprint: "n2" }],
  }, undefined, contexts), { code: "CONTEXT_SCOPE_MISMATCH" });
  assert.throws(() => expandContext("edit_notes", {
    edits: [{ index: 1, guardToken: "bogus" }],
  }, id, contexts), { code: "INVALID_ARGUMENT" });
});

test("presets and metadata use the guards of the affected objects", () => {
  const contexts = new V3ContextStore();
  const id = contexts.issue({
    targetKind: "group", trackIndex: 1, groupIndex: 2, groupUuid: GROUP_UUID,
    noteFingerprints: new Map([[7, "note"]]),
    pitchControlFingerprints: new Map([[4, "control"]]),
    automationFingerprints: new Map([
      ["pitchDelta", "pitch"], ["loudness", "volume"], ["breathiness", "air"],
    ]),
  });
  for (const [preset, fingerprint] of [
    ["scoop", "pitch"], ["falloff", "pitch"], ["crescendo", "volume"], ["breathiness", "air"],
  ]) {
    const result = expandContext("apply_expression_preset", { preset }, id, contexts);
    assert.equal(result.expectedAutomationFingerprint, fingerprint);
  }
  const vibrato = expandContext("apply_expression_preset",
    { preset: "vibrato", notes: [{ index: 7 }] }, id, contexts);
  assert.equal(vibrato.expectedAutomationFingerprint, undefined);
  assert.deepEqual(vibrato.notes, [{ noteIndex: 7, fingerprint: "note" }]);
  assert.throws(() => expandContext("apply_expression_preset",
    { preset: "falloff", parameter: "loudness" }, id, contexts),
  { code: "CONTEXT_SCOPE_MISMATCH" });
  assert.throws(() => expandContext("script_data",
    { objectType: "note", noteIndex: 7, pitchControlIndex: 4 }, id, contexts),
  { code: "INVALID_ARGUMENT" });
  for (const [args, field, expected] of [
    [{ objectType: "note", noteIndex: 7 }, "fingerprint", "note"],
    [{ objectType: "retakes", noteIndex: 7 }, "fingerprint", "note"],
    [{ objectType: "pitchControl", pitchControlIndex: 4 }, "fingerprint", "control"],
    [{ objectType: "automation", parameter: "loudness" }, "expectedFingerprint", "volume"],
  ] as const) {
    const result = expandContext("script_data", { operation: "remove", ...args }, id, contexts);
    assert.equal(result[field], expected);
  }
});

test("named reference endpoints are independent and conflicts hide private values", () => {
  const contexts = new V3ContextStore();
  function reference(trackIndex: number, sessionToken = "A") {
    const root: Record<string, unknown> = {
      trackIndex, groupIndex: 2, groupUuid: `private-uuid-${trackIndex}`,
      referenceFingerprint: `private-ref-${trackIndex}`,
    };
    addNestedContexts("get_group_voice", root, contexts,
      new GuardTokenStore(), "writeIntent", sessionToken);
    return root.contextId as string;
  }
  const sourceContextId = reference(1);
  const destinationContextId = reference(2);
  const pair = { sourceContextId, destinationContextId };
  const expected = {
    sourceTrackIndex: 1, sourceGroupIndex: 2, sourceGroupUuid: "private-uuid-1",
    sourceReferenceFingerprint: "private-ref-1", trackIndex: 2, groupIndex: 2,
    groupUuid: "private-uuid-2", referenceFingerprint: "private-ref-2",
  };
  assert.deepEqual(expandContext("copy_group_voice", pair, undefined, contexts), expected);
  assert.deepEqual(expandContext("copy_group_voice", { sourceContextId },
    destinationContextId, contexts), expected);
  assert.throws(() => expandContext("copy_group_voice", {
    ...pair, sourceReferenceFingerprint: "private-conflict",
  }, undefined, contexts), (error: unknown) => {
    assert.equal((error as { code: string }).code, "CONTEXT_SCOPE_MISMATCH");
    assert.doesNotMatch(JSON.stringify(error), /private-|ctx_/u);
    return true;
  });
  assert.throws(() => expandContext("copy_group_voice", pair,
    sourceContextId, contexts), { code: "CONTEXT_SCOPE_MISMATCH" });
  assert.throws(() => expandContext("copy_group_voice", {
    sourceContextId, destinationContextId: reference(2, "B"),
  }, undefined, contexts), { code: "SYNTHV_SESSION_CHANGED" });
  assert.throws(() => expandContext("delete_track", pair,
    undefined, contexts), { code: "INVALID_ARGUMENT" });
});

test("multi-range phrase automation preserves gaps in Group-local coordinates", () => {
  const contexts = new V3ContextStore();
  const root: Record<string, unknown> = {
    trackIndex: 1, groupIndex: 2, groupUuid: GROUP_UUID,
    scope: { beginPosition: 0, endPosition: 40 },
    ranges: [{ startPosition: 90, endPosition: 110 }, { startPosition: 130, endPosition: 140 }],
    automation: [{ parameter: "tension", fingerprint: "curve" }],
  };
  addNestedContexts("get_phrase_context", root, contexts, new GuardTokenStore());
  const id = root.contextId as string;
  const expand = (rangeBegin: number, rangeEnd: number) =>
    expandContext("clear_automation", { parameter: "tension", rangeBegin, rangeEnd }, id, contexts);
  assert.equal(expand(0, 10).expectedFingerprint, "curve");
  assert.equal(expand(30, 40).expectedFingerprint, "curve");
  assert.throws(() => expand(10, 30), { code: "CONTEXT_SCOPE_MISMATCH" });
});

test("a phrase cannot authorize pitch anchors outside its sampled lanes and windows", () => {
  for (const read of [false, true]) {
    const contexts = new V3ContextStore();
    const root: Record<string, unknown> = {
      trackIndex: 1, groupIndex: 2, groupUuid: GROUP_UUID,
      scope: { beginPosition: 30, endPosition: 40 },
      ranges: [{ startPosition: 50, endPosition: 60 }, { startPosition: 130, endPosition: 140 }],
      automation: [{ parameter: "tension", fingerprint: "curve" }],
      ...(read ? { pitchControls: [] } : {}),
    };
    addNestedContexts("get_phrase_context", root, contexts, new GuardTokenStore());
    const id = root.contextId as string;
    const add = (position: number) => expandContext("apply_group_tuning", {
      pitchControls: { add: [{ kind: "point", position, pitch: 1 }] },
    }, id, contexts);
    const mismatch = { code: "CONTEXT_SCOPE_MISMATCH" };
    assert.throws(() => expandContext("clear_automation", {
      parameter: "tension", rangeBegin: 0, rangeEnd: 0,
    }, id, contexts), mismatch);
    assert.throws(() => add(0), mismatch);
    if (read) assert.doesNotThrow(() => add(35));
    else assert.throws(() => add(35), mismatch);
  }
});
