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
import {
  IpcBudget,
  pinIpcSession,
  runRenderReadback,
  runWithIpcRecovery,
  runWithIpcRequest,
} from "../src/ipc/request-context.js";
import type { JsonRecord } from "../src/records.js";

function checkDetails(error: BridgeError, expected: JsonRecord) {
  const actual = error.details as JsonRecord;
  for (const [key, value] of Object.entries(expected))
    assert.deepEqual(actual[key], value, key);
}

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
  const caller = new AbortController();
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
    cancelAt: "",
    beforeProbeReceipt: () => {},
    afterProbeReceipt: () => {},
    probeGuards: (guards: JsonRecord[]): unknown => guards,
    restoreGuards: (guards: JsonRecord[]): unknown => guards,
    receiptGroup: "gid",
    onRender: () => {},
    onSend: (_action: string, _payload: JsonRecord) => {},
    project: fileName,
    loseRestore: false,
    badAudio: false,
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
      status: { sessionToken: live.sessionToken, projectFile: live.project },
    }),
    send: async (action: string, payload: JsonRecord = {}) => {
      live.onSend(action, payload);
      bridge.requestBudget().check();
      switch (action) {
        case "get_project_info":
          if (live.failedFinalRead && live.writes === 2)
            throw new BridgeError("Lost final read", "BRIDGE_TIMEOUT");
          return {
            fileName: live.project,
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
          if (live.staleWrite || (live.loseRestore && live.writes === 2))
            throw new BridgeError("Lost response", "BRIDGE_TIMEOUT", {
              outcomeUnknown: true,
            });
          if (live.partialWrite)
            throw new BridgeError("Interrupted edit", "BRIDGE_ERROR", {
              partialWritePossible: true,
            });
          if (live.writes === 1) live.beforeProbeReceipt();
          const guards = edits.map(({ noteIndex }) => ({
            noteIndex,
            fingerprint: fingerprint(notes[noteIndex - 1]),
          }));
          if (live.writes === 1) {
            live.afterProbeReceipt();
            if (live.cancelAt === "probe") caller.abort();
          }
          return {
            trackIndex: 1,
            groupIndex: 2,
            groupUuid: live.receiptGroup,
            postNoteGuards: live.writes === 1
              ? live.probeGuards(guards)
              : live.restoreGuards(guards),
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
        live.onRender();
        if (live.cancelAt === "render") {
          caller.abort();
          throw new BridgeError("Cancelled", "BRIDGE_CANCELLED");
        }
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
            fileFingerprint: live.badAudio && live.renders === 2
              ? "0".repeat(64)
              : createHash("sha256").update(out).digest("hex"),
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
    runWithIpcRequest(AbortSignal.any([caller.signal, access.signal]), () =>
      runtime.trial(
        {
          action: "run_diction_trial",
          contextId: context,
          args: { ...args, ...overrides },
        },
        preview,
        caller.signal,
      ),
    );
  return {
    caller,
    runtime,
    filePath,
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

for (const cancel of [true, false])
  for (const field of ["strength", "leftOffset"] as const)
    test(`manual ${field} change before first read stops recovery (cancel=${cancel})`, async (t) => {
      const { live, run, notes } = await fixture(t, 4);
      if (cancel) live.cancelAt = "probe";
      const manual = field === "strength" ? 0.1000005 : -0.0019995;
      live.afterProbeReceipt = () => {
        notes[1]!.phonemeAttributes[0]![field] = manual;
      };
      await assert.rejects(run(), (error: unknown) => {
        assert.ok(error instanceof BridgeError);
        assert.equal(error.code, "RESTORE_UNVERIFIED");
        checkDetails(error, {
          restored: false,
          outcomeUnknown: true,
          ...(cancel
            ? { cause: "BRIDGE_CANCELLED", recoveryCause: "LOCKED_FIELD_CHANGED" }
            : { cause: "LOCKED_FIELD_CHANGED" }),
        });
        assert.equal(failedOutcome(error, "readback").undoRequired, null);
        return true;
      });
      assert.equal(live.writes, 1);
      assert.equal(live.renders, 1);
      assert.equal(notes[1]!.phonemeAttributes[0]![field], manual);
    });

for (const phone of [0, 1])
  test(`a matching receipt cannot authorize an unlisted field on phone ${phone + 1}`, async (t) => {
    const { live, run, notes } = await fixture(t);
    live.cancelAt = "probe";
    live.beforeProbeReceipt = () => {
      notes[1]!.phonemeAttributes[phone]!.strength += 0.0000005;
    };
    await assert.rejects(run(), { code: "RESTORE_UNVERIFIED" });
    assert.equal(live.writes, 1);
    assert.equal(live.renders, 1);
  });

test("host rounding on the listed field requires the exact probe receipt", async (t) => {
  const { live, run, notes, expected } = await fixture(t);
  live.cancelAt = "probe";
  live.beforeProbeReceipt = () => {
    notes[1]!.phonemeAttributes[0]!.leftOffset = Math.fround(-0.002);
  };
  await assert.rejects(run(), { code: "BRIDGE_CANCELLED" });
  assert.equal(live.writes, 2);
  assert.deepEqual(notes, expected);
});

for (const kind of ["missing", "duplicate", "wrongIndex", "wrongGroup", "stale"] as const)
  test(`a ${kind} probe guard cannot authorize restoration`, async (t) => {
    const { live, run, expected } = await fixture(t);
    live.cancelAt = "probe";
    if (kind === "wrongGroup") live.receiptGroup = "other";
    live.probeGuards = ([guard]) => {
      if (kind === "wrongGroup") return [guard];
      if (kind === "missing") return undefined;
      if (kind === "duplicate") return [guard, guard];
      if (kind === "wrongIndex") return [{ ...guard, noteIndex: 1 }];
      return [{ ...guard, fingerprint: fingerprint(expected[1]) }];
    };
    await assert.rejects(run(), (error: unknown) => {
      assert.ok(error instanceof BridgeError);
      assert.equal(error.code, "RESTORE_UNVERIFIED");
      assert.equal(failedOutcome(error, "readback").undoRequired, null);
      return true;
    });
    assert.equal(live.writes, 1);
    assert.equal(live.renders, 1);
  });

for (const manual of [false, true])
  test(`combined probe checks every note in request order (manual=${manual})`, async (t) => {
    const { live, run, notes, expected, query, filePath } = await fixture(t, 4);
    const target = { trackIndex: 1, groupIndex: 2, noteIndices: [1, 2] };
    const { analysisId } = await query("analyze_sung_diction", {
      ...target, lead: { filePath }, rightsConfirmed: true,
    });
    const { planId } = await query("plan_diction_trial", {
      analysisId, goal: "combined", writeScope: [1, 2],
      variables: [2, 1].map((noteIndex) => ({
        noteIndex, phonemeIndex: 1, field: "leftOffset", symbol: "l", deltaMs: 8,
      })),
    });
    const { contextId } = await query("get_phrase_context", target, "writeIntent");
    live.cancelAt = "probe";
    if (manual) live.afterProbeReceipt = () => {
      notes[0]!.phonemeAttributes[1]!.leftOffset = 0.0000005;
    };
    await assert.rejects(run(false, { planId, candidateIndex: 4 }, contextId as string), {
      code: manual ? "RESTORE_UNVERIFIED" : "BRIDGE_CANCELLED",
    });
    assert.equal(live.writes, manual ? 1 : 2);
    if (manual) assert.equal(notes[0]!.phonemeAttributes[1]!.leftOffset, 0.0000005);
    else assert.deepEqual(notes, expected);
  });

test("an inconsistent restore receipt cannot be repaired by a later baseline read", async (t) => {
  const { live, run, notes, expected } = await fixture(t);
  live.cancelAt = "probe";
  live.restoreGuards = ([guard]) => [{ ...guard, fingerprint: "private-stale-guard" }];
  await assert.rejects(run(), (error: unknown) => {
    assert.ok(error instanceof BridgeError);
    assert.equal(error.code, "RESTORE_UNVERIFIED");
    checkDetails(error, {
      restored: false, stage: "restoreConfirmed", residual: "unknown",
      recoveryCause: "LOCKED_FIELD_CHANGED",
    });
    const failure = failedOutcome(error, "readback");
    assert.equal(failure.undoRequired, null);
    assert.doesNotMatch(JSON.stringify(failure), /private-stale-guard|postNoteGuards/);
    return true;
  });
  assert.equal(live.writes, 2);
  assert.deepEqual(notes, expected);
});

test("ordinary tuning never exposes private post-write guards", async (t) => {
  const { runtime, read, args, notes } = await fixture(t);
  const result = await runtime.command({
    action: "apply_group_tuning",
    contextId: await read("writeIntent"),
    args: {
      trackIndex: 1, groupIndex: 2, expectedProjectFile: args.projectFile,
      summary: "test",
      noteEdits: [{
        noteIndex: 2,
        phonemeChanges: { phonemeAttributes: [{ strength: 0.3 }] },
      }],
    },
  }, "edit", false);
  assert.equal(result.outcome, "changed");
  assert.doesNotMatch(JSON.stringify(result), /postNoteGuards|fingerprint|gid/);
  assert.ok(!JSON.stringify(result).includes(fingerprint(notes[1])));
});

for (const stage of ["probe", "render", "restore"])
  test("caller cancellation after " + stage + " restores the verified probe", async (t) => {
    const { run, notes, expected, live, caller } = await fixture(t, 4);
    live.cancelAt = stage;
    live.onSend = (action) => {
      if (stage === "restore" && live.writes === 2 && action === "get_project_info")
        caller.abort();
    };
    await assert.rejects(run(), (error: unknown) => {
      assert.ok(error instanceof BridgeError);
      assert.equal(error.code, "BRIDGE_CANCELLED");
      checkDetails(error, {
        restored: true, undoRequired: false, residual: "none",
      });
      return true;
    });
    assert.equal(live.writes, 2);
    assert.equal(live.renders, stage === "probe" ? 1 : 2);
    assert.deepEqual(notes, expected);
  });

for (const cause of ["stop", "session", "project", "manual", "lateGuard"] as const)
  test("cancelled recovery respects " + cause, async (t) => {
    const { run, live, access, notes } = await fixture(t, 4);
    live.cancelAt = "render";
    live.onRender = () => {
      if (cause === "stop") access.stopWrites();
      if (cause === "session") live.sessionToken = "replacement";
      if (cause === "project") live.project += ".other";
      if (cause === "manual") notes[1]!.phonemeAttributes[0]!.strength = 1;
    };
    live.onSend = (action, args) => {
      if (cause === "lateGuard" && live.renders === 2 &&
          action === "get_phrase_context" && (args.include as string[]).length === 1)
        notes[1]!.phonemeAttributes[0]!.strength = 1;
    };
    await assert.rejects(run(), (error: unknown) => {
      assert.ok(error instanceof BridgeError);
      assert.equal(error.code, "RESTORE_UNVERIFIED");
      checkDetails(error, {
        cause: "BRIDGE_CANCELLED",
        recoveryCause: {
          stop: "ACCESS_DENIED",
          session: "SYNTHV_SESSION_CHANGED",
          project: "SYNTHV_SESSION_CHANGED",
          manual: "LOCKED_FIELD_CHANGED",
          lateGuard: "CONTEXT_SCOPE_MISMATCH",
        }[cause],
        restored: false,
        outcomeUnknown: true,
      });
      assert.equal(failedOutcome(error, "readback").undoRequired, null);
      return true;
    });
    assert.equal(live.writes, 1);
    if (cause === "manual" || cause === "lateGuard")
      assert.equal(notes[1]!.phonemeAttributes[0]!.strength, 1);
  });

for (const read of ["get_project_info", "get_note_retakes"])
  test("interrupted candidate check at " + read + " recovers once", async (t) => {
    const { live, run, notes, expected, caller } = await fixture(t);
    live.onSend = (action) => {
      if (live.writes === 1 && action === read) caller.abort();
    };
    await assert.rejects(run(), { code: "BRIDGE_CANCELLED" });
    assert.equal(live.renders, 1);
    assert.equal(live.writes, 2);
    assert.deepEqual(notes, expected);
  });

test("recovery details exclude private error content and unknown nested codes", async (t) => {
  const { live, run } = await fixture(t);
  live.onRender = () => {
    throw new BridgeError("private message", "PRIVATE_CODE", {
      prefix: "private path", postNoteGuards: ["private guard"],
    });
  };
  live.onSend = (action) => {
    if (live.renders === 2 && action === "get_project_info")
      throw new BridgeError("private recovery failure", "PRIVATE_RECOVERY_CODE");
  };
  await assert.rejects(run(), (error: unknown) => {
    assert.ok(error instanceof BridgeError);
    assert.equal(error.code, "RESTORE_UNVERIFIED");
    checkDetails(error, {
      cause: "TRIAL_FAILED", recoveryCause: "TRIAL_FAILED", restored: false,
    });
    assert.doesNotMatch(JSON.stringify(error.details), /private|postNoteGuards|causeDetails/iu);
    return true;
  });
  assert.equal(live.writes, 1);
});

test("a manually reverted candidate needs no further write", async (t) => {
  const { run, live, notes, expected } = await fixture(t);
  live.onRender = () => {
    notes[1] = structuredClone(expected[1]!);
  };
  await assert.rejects(run(), (error: unknown) => {
    assert.ok(error instanceof BridgeError);
    checkDetails(error, {
      stage: "baselineFound", restored: true, residual: "none",
    });
    return true;
  });
  assert.equal(live.writes, 1);
  assert.deepEqual(notes, expected);
});

test("stopWrites during recovery prevents publication", async (t) => {
  const { live, run, access } = await fixture(t);
  live.cancelAt = "render";
  live.onSend = (action) => {
    if (live.renders === 2 && action === "get_note_retakes") access.stopWrites();
  };
  await assert.rejects(run(), (error: unknown) => {
    assert.ok(error instanceof BridgeError);
    checkDetails(error, {
      recoveryCause: "ACCESS_DENIED", residual: "probeNotRestored",
    });
    return true;
  });
  assert.equal(live.writes, 1);
});

test("lost restore receipt never repeats the edit or recommends Undo", async (t) => {
  const { live, run } = await fixture(t);
  live.loseRestore = true;
  await assert.rejects(run(), (error: unknown) => {
    assert.ok(error instanceof BridgeError);
    assert.equal(error.code, "RESTORE_UNVERIFIED");
    checkDetails(error, {
      stage: "restoreAttempted", residual: "unknown",
    });
    assert.equal(failedOutcome(error, "readback").undoRequired, null);
    return true;
  });
  assert.equal(live.writes, 2);
});

test("audio failure after recovery preserves baseline verification", async (t) => {
  const { live, run, notes, expected } = await fixture(t);
  live.badAudio = true;
  await assert.rejects(run(), (error: unknown) => {
    assert.ok(error instanceof BridgeError);
    checkDetails(error, {
      restored: true, completedFiles: 2, residual: "none", undoRequired: false,
    });
    return true;
  });
  assert.deepEqual(notes, expected);
});

test("a recovery deadline bounds stalled reads and late IPC continuations", async (t) => {
  // Keep the wall clock behind the real timer to exercise early timer delivery.
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const authorization = new AbortController();
  const caller = new AbortController();
  caller.abort();
  await runWithIpcRequest(caller.signal, async () => {
    const invalidation = new AbortController();
    pinIpcSession({ token: "pinned", invalidated: invalidation.signal });
    const recover = (operation: () => Promise<void>) =>
      runWithIpcRecovery("pinned", authorization.signal, 20, operation);
    let resume!: () => void;
    const pause = new Promise<void>((resolve) => { resume = resolve; });
    let late!: Promise<void>;
    let outstanding!: IpcBudget;
    const timer = setTimeout(resume, 1000);
    try {
      await assert.rejects(recover(() => {
        outstanding = new IpcBudget(1000);
        outstanding.check();
        late = pause.then(() => runRenderReadback(() => new IpcBudget(1000).check()));
        return late;
      }), { code: "BRIDGE_TIMEOUT" });
      assert.ok(outstanding.signal.aborted);
      resume();
      await assert.rejects(late, { code: "BRIDGE_TIMEOUT" });
    } finally {
      clearTimeout(timer);
    }
    assert.throws(() => new IpcBudget(1000).check(), { code: "BRIDGE_CANCELLED" });
    await assert.rejects(recover(async () => invalidation.abort()), {
      code: "SYNTHV_SESSION_CHANGED",
    });
  });
});

test("isolated trial previews silently, measures a probe and restores with fresh guards", async (t) => {
  const { run, notes, expected, live, plan } = await fixture(t);
  assert.doesNotMatch(JSON.stringify(plan), /fingerprint|gid/i);
  const preview = await run(true);
  assert.equal(preview.wrote, false);
  assert.equal(live.renders, 0);
  assert.equal(live.writes, 0);
  const result = await run();
  assert.equal(result.restored, true);
  assert.doesNotMatch(JSON.stringify(result), /postNoteGuards|noteFingerprint|gid/);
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
