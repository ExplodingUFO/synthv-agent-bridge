import { createHash } from "node:crypto";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { digest as fingerprint } from "../src/diction/phrase.js";
import { silence } from "./fixtures/pcm.js";
import { createActionDefinitions } from "../src/actions/index.js";
import { GuardTokenStore } from "../src/guard-token-store.js";
import { createV3Runtime } from "../src/v3-surface.js";
import { SessionAccess } from "../src/access-policy.js";
import { commandPayload } from "../src/command-preview.js";
import { BridgeError } from "../src/errors.js";
import { failedOutcome } from "../src/v3-command-kernel.js";
import { loadConfig } from "../src/config.js";
import { SidebarStatusMonitor } from "../src/sidebar-status-monitor.js";
import { FileIpcClient } from "../src/ipc/file-ipc-client.js";
import type { JsonRecord } from "../src/records.js";

async function fixture(t: TestContext, budget = 8, neighbors = 1) {
  const root = await mkdtemp(
    path.join(await realpath(tmpdir()), "diction-trial-"),
  );
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = loadConfig({}, root);
  const bridge = new FileIpcClient(config);
  const notes = [1, 2, 3].map((n) => ({
    noteIndex: n,
    onset: (n - 1) * 200,
    duration: 200,
    absoluteOnsetSeconds: (n - 1) * 0.2,
    absoluteEndSeconds: n * 0.2,
    absolutePitch: 60,
    lyrics: "la",
    computedPhonemes: "l a",
    phonemeAttributes: [
      { strength: 0.1, leftOffset: -0.01 },
      { strength: 0.2, leftOffset: 0 },
    ],
  }));
  const expected = structuredClone(notes);
  const fileName = path.join(root, "sandbox.svp");
  const live = {
    writes: 0,
    previews: 0,
    renders: 0,
    sessionToken: "session",
    conflict: false,
    failRender: false,
    wrongStem: false,
    locked: false,
    shared: false,
    staleWrite: false,
    partialWrite: false,
    failedFinalRead: false,
    competingWrite: false,
    mixChanged: false,
    takeChanged: false,
  };
  const filePath = path.join(root, "original.wav");
  const wav = silence(1, 8000);
  for (let i = 0; i < 8000; i++)
    wav.writeInt16LE(
      Math.round(Math.sin((2 * Math.PI * i) / 40) * 9000),
      44 + i * 2,
    );
  await writeFile(filePath, wav);
  Object.assign(bridge, {
    getStatus: async () => ({
      connected: true,
      status: { sessionToken: live.sessionToken, projectFile: fileName },
    }),
    send: async (action: string, payload: JsonRecord = {}) => {
      switch (action) {
        case "get_project_info":
          if (live.failedFinalRead && live.writes === 2)
            throw new BridgeError("Lost final read", "BRIDGE_TIMEOUT");
          return {
            fileName,
            quarterBlicks: 1000,
            playback: { status: "stopped" },
          };
        case "get_note_phoneme_data":
          return {
            notes: notes.map((n) => ({
              noteIndex: n.noteIndex,
              fingerprint: fingerprint(n),
              attributes: { phonemes: n.phonemeAttributes },
            })),
          };
        case "get_note_retakes":
          return {
            noteFingerprint: fingerprint(notes[Number(payload.noteIndex) - 1]),
            takeCount: live.takeChanged && live.writes ? 2 : 1,
            trackedTakeIds: [],
          };
        case "get_track_mixer":
          return {
            trackName: "lead",
            gainDecibel: live.mixChanged && live.writes ? 1 : 0,
          };
        case "get_time_axis":
          return { tempoMarkCount: 1, tempoMarks: [{ position: 0, bpm: 60 }] };
        case "get_phrase_context": {
          const selected = (payload.noteIndices ?? [2]) as number[];
          return structuredClone({
            trackIndex: 1,
            groupIndex: 2,
            groupUuid: "gid",
            noteCount: notes.length,
            hasMore: false,
            scope: {
              source: payload.noteIndices ? "explicit_notes" : "selected_notes",
            },
            coordinates: { timeOffset: 0, pitchOffset: 0 },
            voice: {
              referenceFingerprint: "ref",
              parameters: { tension: live.locked && live.writes > 0 ? 1 : 0 },
            },
            automation: [],
            pitchControls: [],
            notes: notes
              .filter((n) => selected.includes(n.noteIndex))
              .map((n) => ({ ...n, fingerprint: fingerprint(n) })),
          });
        }
        case "apply_group_tuning": {
          assert.equal(payload.expectedProjectFile, fileName);
          const edits = payload.noteEdits as {
            noteIndex: number;
            fingerprint: string;
            phonemeChanges: {
              phonemeAttributes: (typeof notes)[number]["phonemeAttributes"];
            };
          }[];
          assert.equal(payload.groupUuid, "gid");
          assert.equal(payload.trackIndex, 1);
          assert.equal(payload.groupIndex, 2);
          if (live.shared)
            throw new BridgeError("Shared group", "SHARED_GROUP_WRITE");
          for (const e of edits)
            assert.equal(fingerprint(notes[e.noteIndex - 1]), e.fingerprint);
          if (commandPayload(payload)._preview) {
            live.previews++;
            return { preview: true, wouldChange: true, undoRecordCount: 0 };
          }
          live.writes++;
          for (const e of edits)
            notes[e.noteIndex - 1]!.phonemeAttributes = structuredClone(
              e.phonemeChanges.phonemeAttributes,
            );
          if (live.staleWrite)
            throw new BridgeError("Lost response", "BRIDGE_TIMEOUT", {
              outcomeUnknown: true,
            });
          if (live.partialWrite)
            throw new BridgeError("Interrupted edit", "BRIDGE_ERROR", {
              partialWritePossible: true,
            });
          return {
            verified: true,
            undoRecordCount: 1,
            changedCount: edits.length,
          };
        }
        default:
          throw new Error("Unexpected IPC: " + action);
      }
    },
  });
  const guardTokens = new GuardTokenStore();
  const definitions = new Map(
    createActionDefinitions({
      client: bridge,
      sidebar: new SidebarStatusMonitor(config),
      guardTokens,
    }),
  );
  const render = definitions.get("render_audio")!;
  definitions.set("render_audio", {
    ...render,
    invoke: async (_args, options) => {
      const panel = { bypassEffects: true, bypassGain: false };
      if (options!.preview) return panel;
      live.renders++;
      if (live.renders === 2) {
        if (live.competingWrite)
          await assert.rejects(
            access.write("render_audio", {}, undefined, async () => ({
              outcome: "changed",
            })),
            { code: "ACCESS_DENIED" },
          );
        if (live.conflict) notes[0]!.lyrics = "manual";
        if (live.failRender)
          throw new BridgeError("Export incomplete", "RENDER_STALE");
      }
      const out = Buffer.from(wav);
      if (live.wrongStem || live.renders === 2) out.writeInt16LE(0, 1002);
      const destination = path.join(root, "test-" + live.renders + ".wav");
      await writeFile(destination, out);
      return {
        ...panel,
        prefix: "test",
        verified: true,
        files: [
          {
            filePath: destination,
            fileFingerprint: createHash("sha256").update(out).digest("hex"),
            channels: 1,
            sampleRate: 8000,
          },
        ],
      };
    },
  });
  const access = new SessionAccess(definitions, { maxWrites: budget });
  const runtime = createV3Runtime(
    definitions,
    guardTokens,
    access,
    async () => live.sessionToken,
  );
  const query = (
    action: string,
    args: JsonRecord = {},
    mode: "readOnly" | "writeIntent" = "readOnly",
  ) =>
    runtime.query({
      action,
      args,
      dense: "never",
      debug: false,
      contextMode: mode,
    });
  const { analysisId } = await query("analyze_sung_diction", {
    lead: { filePath },
    contextNotes: { before: neighbors, after: neighbors },
    rightsConfirmed: true,
  });
  const plan = await query("plan_diction_trial", {
    analysisId,
    goal: "test",
    writeScope: [2],
    variables: [
      {
        noteIndex: 2,
        phonemeIndex: 1,
        field: "leftOffset",
        symbol: "l",
        deltaMs: 8,
      },
    ],
  });
  const read = async (mode: "writeIntent" | "readOnly") =>
    (
      await query(
        "get_phrase_context",
        { trackIndex: 1, groupIndex: 2, noteIndices: [2] },
        mode,
      )
    ).contextId as string;
  const args = {
    planId: plan.planId,
    projectFile: fileName,
    originalProjectFile: path.join(root, "original.svp"),
    isolatedProjectConfirmed: true,
    candidateIndex: 2,
    outputDirectory: root,
    suffix: "lead",
    rightsConfirmed: true,
  };
  const contextId = await read("writeIntent");
  const run = (
    preview = false,
    overrides: JsonRecord = {},
    context = contextId,
  ) =>
    runtime.trial(
      {
        action: "run_diction_trial",
        contextId: context,
        args: { ...args, ...overrides },
      },
      preview,
      new AbortController().signal,
    );
  return {
    run,
    read,
    args,
    notes,
    expected,
    live,
    access,
    query,
    analysisId,
    plan,
  };
}

test("isolated trial previews silently, measures a probe and restores with fresh guards", async (t) => {
  const { run, notes, expected, live, plan } = await fixture(t);
  assert.doesNotMatch(JSON.stringify(plan), /fingerprint|gid/i);
  const preview = await run(true);
  assert.equal(preview.wrote, false);
  assert.equal(live.renders, 0);
  assert.equal(live.writes, 0);
  const result = await run();
  assert.equal(result.restored, true);
  assert.equal(result.undoRecords, 2);
  assert.equal((result.deltas as unknown[]).length, 3);
  assert.equal(result.acousticResult, "reviewListeningTest");
  assert.equal(live.renders, 2);
  assert.deepEqual(notes, expected);
});

test("a selection without neighbors can be rechecked by frozen indices", async (t) => {
  const { run, notes, expected } = await fixture(t, 8, 0);
  const result = await run();
  assert.equal(result.restored, true);
  assert.equal((result.deltas as unknown[]).length, 1);
  assert.deepEqual(notes, expected);
});

test("trial refuses original project, stale plan, shared reference, read-only context and stopped writes", async (t) => {
  const { run, notes, args, live, read, access } = await fixture(t);
  await assert.rejects(run(false, { originalProjectFile: args.projectFile }), {
    code: "TRIAL_ISOLATION_UNAVAILABLE",
  });
  await assert.rejects(run(false, {}, await read("readOnly")), BridgeError);
  live.shared = true;
  await assert.rejects(run(), { code: "SHARED_GROUP_WRITE" });
  live.shared = false;
  notes[0]!.lyrics = "edited";
  await assert.rejects(run(), { code: "LOCKED_FIELD_CHANGED" });
  access.stopWrites();
  await assert.rejects(run(), BridgeError);
  assert.equal(live.writes + live.renders, 0);
});

test("trial requires budget for both renders and both host edits", async (t) => {
  const { run, live } = await fixture(t, 3);
  await assert.rejects(run(), { code: "ACCESS_DENIED" });
  assert.equal(live.writes + live.renders, 0);
});

test("a wrong baseline cannot authorize a probe", async (t) => {
  const { run, live, access } = await fixture(t, 4);
  live.wrongStem = true;
  await assert.rejects(run(), { code: "SOURCE_MISMATCH" });
  assert.equal(live.writes, 0);
  assert.equal(access.describe().remainingWrites, 3);
});

test("a competing request cannot spend the reserved restoration", async (t) => {
  const { run, live, notes, expected, access } = await fixture(t, 4);
  live.competingWrite = true;
  assert.equal((await run()).restored, true);
  assert.equal(access.describe().remainingWrites, 0);
  assert.deepEqual(notes, expected);
});

test("a lost final read never suggests undoing an already restored audition", async (t) => {
  const { run, live, notes, expected } = await fixture(t);
  live.failedFinalRead = true;
  await assert.rejects(run(), (error: unknown) => {
    const result = failedOutcome(error, "readback");
    assert.equal(result.undoRequired, null);
    assert.equal(result.retry, "check_receipt_then_query");
    return true;
  });
  assert.deepEqual(notes, expected);
  assert.equal(live.writes, 2);
});

test("failed rendering restores only an unchanged verified candidate", async (t) => {
  const { run, notes, expected, live } = await fixture(t);
  live.failRender = true;
  await assert.rejects(run(), { code: "RENDER_STALE" });
  assert.equal(live.writes, 2);
  assert.deepEqual(notes, expected);
});

for (const kind of [
  "conflict",
  "locked",
  "staleWrite",
  "partialWrite",
  "mixChanged",
  "takeChanged",
] as const)
  test("stop after " + kind + " without an unsafe restore", async (t) => {
    const { run, live } = await fixture(t);
    live[kind] = true;
    await assert.rejects(run(), (error: unknown) => {
      assert.ok(
        error instanceof BridgeError && error.code === "RESTORE_UNVERIFIED",
      );
      assert.equal(failedOutcome(error, "readback").undoRequired, null);
      return true;
    });
    assert.equal(live.writes, 1);
  });

test("diction plans reject injected fields, missing originals, stale symbols and session changes", async (t) => {
  const { query, analysisId, live, run } = await fixture(t);
  const variable = {
    noteIndex: 2,
    phonemeIndex: 2,
    field: "strength",
    delta: 0.1,
    symbol: "a",
  };
  const plan = (change: JsonRecord) =>
    query("plan_diction_trial", {
      analysisId,
      writeScope: [2],
      goal: "test",
      variables: [{ ...variable, ...change }],
    });
  await assert.rejects(plan({ symbol: "other" }), {
    code: "BOUNDARY_UNCERTAIN",
  });
  await assert.rejects(plan({ field: "gender" }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(plan({ noteIndex: 1 }), {
    code: "CONTEXT_SCOPE_MISMATCH",
  });
  live.sessionToken = "new";
  await assert.rejects(run(), BridgeError);
});
