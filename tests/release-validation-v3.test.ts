import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { EXECUTOR_BUILD_ID } from "../src/build-info.js";
import { SERVER_VERSION } from "../src/config.js";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { createActionDefinitions } from "../src/actions/index.js";
import { addNestedContexts } from "../src/context-capture.js";
import { expandContext } from "../src/context-expansion.js";
import { GuardTokenStore } from "../src/guard-token-store.js";
import { V3ContextStore } from "../src/v3-context-store.js";
import { queryProjectionActionNames } from "../src/v3-query-projector.js";

import {
  STAGE3_METADATA_TARGET,
  STAGE3_QUERY_ACTIONS,
  STAGE3_VERIFIED_WRITE_ACTIONS,
  createStage3ReadPlan,
  createStage3WritePlan,
  runStage3ReadValidation,
} from "../src/release-validation-v3.js";

const absoluteTestProject = path.resolve("test.svp");

function distribution(total: number, count: number) {
  return Array.from({ length: count }, (_, index) =>
    Math.floor(total / count) + Number(index < total % count));
}

test("Stage 3 read plan schedules exactly 1,000 calls across the public Query catalog", () => {
  const catalog = queryProjectionActionNames();
  assert.deepEqual([...STAGE3_QUERY_ACTIONS].sort(), [...catalog].sort());
  const source = readFileSync("scripts/release-validation-v3.mjs", "utf8");
  for (const action of catalog) assert.ok(source.includes(`case "${action}"`), action);
  const plan = createStage3ReadPlan(1_000);

  assert.equal(plan.length, 1_000);
  assert.deepEqual(
    plan.slice(0, catalog.length).map((entry) => entry.action),
    STAGE3_QUERY_ACTIONS,
  );

  const counts = new Map<string, number>();
  for (const entry of plan) {
    counts.set(entry.action, (counts.get(entry.action) ?? 0) + 1);
  }
  assert.equal(counts.size, catalog.length);
  assert.deepEqual(
    STAGE3_QUERY_ACTIONS.map((action) => counts.get(action)),
    distribution(plan.length, catalog.length),
  );
});

test("Stage 3 write plan schedules 200 calls with at least three per verified action", () => {
  const plan = createStage3WritePlan();
  assert.equal(STAGE3_VERIFIED_WRITE_ACTIONS.length, 31);
  assert.equal(plan.length, 200);
  assert.deepEqual(
    plan.slice(0, STAGE3_VERIFIED_WRITE_ACTIONS.length).map((entry) => entry.action),
    STAGE3_VERIFIED_WRITE_ACTIONS,
  );
  const counts = new Map<string, number>();
  for (const entry of plan) {
    counts.set(entry.action, (counts.get(entry.action) ?? 0) + 1);
  }
  assert.equal(counts.size, STAGE3_VERIFIED_WRITE_ACTIONS.length);
  assert.ok([...counts.values()].every((count) => count >= 3));
  assert.deepEqual(
    STAGE3_VERIFIED_WRITE_ACTIONS.map((action) => counts.get(action)),
    distribution(plan.length, STAGE3_VERIFIED_WRITE_ACTIONS.length),
  );
});

test("Stage 3 write plan rejects a count that cannot cover every action three times", () => {
  assert.throws(
    () => createStage3WritePlan(92),
    /must be at least 93/u,
  );
});

test("Stage 3 write/Undo driver has one reversible fixture for every verified write", () => {
  const source = readFileSync("scripts/stage3-write-undo-v3.mjs", "utf8");

  for (const action of STAGE3_VERIFIED_WRITE_ACTIONS) {
    assert.match(source, new RegExp(`case "${action}"`, "u"), action);
  }
  assert.match(source, /payload\.outcome !== "changed"/u);
  assert.match(source, /payload\.undoRecords !== 1/u);
  assert.match(source, /payload\.verified !== true/u);
  assert.match(source, /requiresVisibleSynthVUndo: true/u);
  assert.doesNotMatch(source, /FileIpcClient/u);
  assert.match(source, /sourceContextId: referencedGroupRead\.contextId/u);
  assert.match(source, /destinationContextId: scratchTrackRead\.contextId/u);
  assert.match(source, /endPosition: 10_000_000_000, parameter: "tension", threshold: 4/u);
  assert.match(source, /"linked-clone-write": runWrite/u);
  assert.match(source, /30 - state\.completed\.length/u);

  const visibleUndoSource = readFileSync("scripts/stage3-visible-undo-loop.ps1", "utf8");
  assert.match(visibleUndoSource, /GetForegroundWindow/u);
  assert.match(visibleUndoSource, /ShowWindowAsync/u);
  assert.match(visibleUndoSource, /Wait-SynthVForeground/u);
  assert.match(visibleUndoSource, /-AttemptCount 3/u);
  assert.match(visibleUndoSource, /verified as the foreground window before visible Undo/u);
});

test("Stage 3 one-hour soak synchronizes writes, resources, reloads, and idle time", () => {
  const source = readFileSync("scripts/stage3-four-hour-soak.ps1", "utf8");

  assert.match(source, /\[double\]\$DurationHours = 1/u);
  assert.match(source, /\[int\]\$WriteCount = 200/u);
  assert.match(source, /\$readDriver, "--dry-run"/u);
  assert.match(source, /\$readsPerCycle = \[int\]\$readPlan\.actionCount/u);
  assert.match(source, /"--iterations", \[string\]\$readsPerCycle/u);
  assert.match(source, /\$read\.actionCounts\.\$action -ne 1/u);
  assert.equal(source.match(/\$readCount \+= Invoke-SoakReadCycle/gu)?.length, 2);
  assert.match(source, /\$expectedReadCount = \$WriteCount \* \$readsPerCycle/u);
  assert.match(source, /"--mode", "reload"/u);
  assert.match(source, /Invoke-VisibleUndo|stage3-visible-undo-loop/u);
  assert.match(source, /while \(\[DateTimeOffset\]::UtcNow -lt \$scheduledNext\)/u);
  assert.match(source, /\$final\.ordinaryCompletedCount -ne \$WriteCount/u);
  assert.match(source, /\$final\.linkedCloneCount -ne 0/u);
  assert.match(source, /\$final\.restoredDigest -ne \[string\]\$initial\.preparedDigest/u);
  assert.match(source, /restoredDigest = \$final\.restoredDigest/u);
  assert.match(source, /"--mode", "after-reload"/u);
  assert.match(source, /"--mode", "checkpoint"/u);
  assert.match(source, /\$readCount -ne \$expectedReadCount/u);
  assert.match(source, /\$reloadCount -ne \$expectedReloadCount/u);
  assert.match(source, /\[switch\]\$Resume/u);
  assert.match(source, /recoveredAfterInterruption/u);
  assert.match(source, /\[switch\]\$RequireResourceCheckpoints/u);
  assert.match(source, /Wait-ResourceMonitorStart/u);
  assert.match(source, /Wait-ResourceCheckpoint \$index/u);
  assert.match(source, /event = "resourceCheckpoint"/u);
  assert.match(source, /\$deadline\.AddSeconds\(-\$ResourceBatchSettleSeconds\)/u);
});

test("Stage 3 resource monitor samples settled and post-batch host state", () => {
  const source = readFileSync("scripts/stage3-resource-monitor.ps1", "utf8");

  assert.match(source, /synthvWorkingSetBytes/u);
  assert.match(source, /synthvPrivateBytes/u);
  assert.match(source, /heartbeatAgeMs/u);
  assert.match(source, /SYNTHV_AGENT_BRIDGE_DIR/u);
  assert.match(source, /missingHeartbeatSampleCount/u);
  assert.match(source, /staleResidualSampleCount/u);
  assert.match(source, /Get-CompletedBatchIndex/u);
  assert.match(source, /\[int\]\$BatchSettleSeconds = 60/u);
  assert.match(source, /\[int\]\$WarmupWrites = 10/u);
  assert.match(source, /cycleIndex -ge \$WarmupWrites/u);
  assert.match(source, /\$pendingBatchDue/u);
  assert.match(source, /\$batchSamples\.Count -eq 10/u);
  assert.match(source, /-le 1\.2/u);
  assert.match(source, /Test-MonotonicGrowth/u);
  assert.match(source, /workingSetMonotonicGrowth/u);
  assert.match(source, /privateMonotonicGrowth/u);
  assert.match(source, /\[switch\]\$Resume/u);
  assert.match(source, /advanced beyond resource checkpoint/u);
  assert.match(source, /refusing to fabricate a historical settled sample/u);
  assert.match(source, /Get-SaneFileAgeMilliseconds/u);
  assert.match(source, /\[double\]0/u);
  assert.match(source, /\$lastWriteUtc\.Year -ge 2000/u);
  assert.match(source, /\[switch\]\$SelfTestFileAge/u);
});

test("Stage 3 resource quiescence regression rejects samples crossed by later writes", () => {
  const source = readFileSync(
    "scripts/stage3-resource-quiescence-regression.ps1",
    "utf8",
  );

  assert.match(source, /laterDestructiveCycle/u);
  assert.match(source, /batchSampleCount/u);
  assert.match(source, /quiescenceViolationCount/u);
  assert.match(source, /ExpectedBatchCount = 10/u);
});

test("release validation CLI dry-run emits a redacted plan without connecting to SynthV", () => {
  const iterations = STAGE3_QUERY_ACTIONS.length * 2;
  const result = spawnSync(
    process.execPath,
    [
      "scripts/release-validation-v3.mjs",
      "--dry-run",
      "--iterations",
      String(iterations),
    ],
    { cwd: process.cwd(), encoding: "utf8" },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.deepEqual(JSON.parse(result.stdout), {
    actionCount: STAGE3_QUERY_ACTIONS.length,
    actionDistribution: Object.fromEntries(
      STAGE3_QUERY_ACTIONS.map((action) => [action, 2]),
    ),
    dryRun: true,
    iterations,
    mode: "stage3Reads",
    projectDataIncluded: false,
  });
});

test("release validation CLI refuses the full read matrix before Stage 2 acknowledgement", () => {
  const result = spawnSync(
    process.execPath,
    [
      "scripts/release-validation-v3.mjs",
      "--live",
      "--project-file",
      absoluteTestProject,
      "--track-index",
      "1",
      "--group-index",
      "2",
      "--note-index",
      "1",
    ],
    { cwd: process.cwd(), encoding: "utf8" },
  );

  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /requires explicit --stage2-complete/u);
});

test("Stage 3 stability CLI dry-run declares the reduced-capability and lifecycle matrices", () => {
  const result = spawnSync(
    process.execPath,
    ["scripts/stage3-stability-v3.mjs", "--dry-run", "--mode", "all"],
    { cwd: process.cwd(), encoding: "utf8" },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const payload = JSON.parse(result.stdout) as Record<string, unknown>;
  assert.equal(payload.dryRun, true);
  assert.equal(payload.mode, "stage3Stability");
  assert.equal(payload.projectDataIncluded, false);
  assert.equal(payload.traceOverheadLimitPercent, 5);
  assert.deepEqual(payload.writeUndo, {
    actionCount: 31,
    actionDistribution: Object.fromEntries(
      STAGE3_VERIFIED_WRITE_ACTIONS.map((action, index) => [
        action,
        index < 14 ? 7 : 6,
      ]),
    ),
    linkedCloneUndoCycles: 30,
    ordinaryWriteUndoCycles: 200,
    requiresVisibleSynthVUndo: true,
  });
  assert.deepEqual(payload.formalCounts, {
    concurrency: 200,
    experimental: 30,
    reload: 30,
    trace: 100,
    transaction: 100,
  });
});

test("Stage 3 stability CLI refuses formal live counts before Stage 2 acknowledgement", () => {
  const result = spawnSync(
    process.execPath,
    [
      "scripts/stage3-stability-v3.mjs",
      "--live",
      "--mode",
      "concurrency",
      "--project-file",
      absoluteTestProject,
      "--track-index",
      "1",
      "--group-index",
      "2",
    ],
    { cwd: process.cwd(), encoding: "utf8" },
  );

  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /requires explicit --stage2-complete/u);
});

test("Stage 3 read runner stops before the next query when the SynthV Session changes", async () => {
  let probes = 0;
  let queries = 0;

  await assert.rejects(
    runStage3ReadValidation({
      baseline: {
        executorBuildId: "executor-a",
        projectFile: "D:\\Projects\\sv\\test.svp",
        sessionToken: "session-a",
      },
      plan: createStage3ReadPlan(2),
      probeBaseline: async () => {
        probes += 1;
        return {
          executorBuildId: "executor-a",
          projectFile: "D:\\Projects\\sv\\test.svp",
          sessionToken: probes === 1 ? "session-a" : "session-b",
        };
      },
      runQuery: async () => {
        queries += 1;
        return { responseBytes: 128, responseCharacters: 128 };
      },
    }),
    /Stage 3 baseline changed: sessionToken/u,
  );
  assert.equal(queries, 1);
});

test("Stage 3 read runner stops on an oversized public Query response", async () => {
  const baseline = {
    executorBuildId: "executor-a",
    projectFile: "D:\\Projects\\sv\\test.svp",
    sessionToken: "session-a",
  };
  let queries = 0;

  await assert.rejects(
    runStage3ReadValidation({
      baseline,
      plan: createStage3ReadPlan(2),
      probeBaseline: async () => baseline,
      runQuery: async () => {
        queries += 1;
        return { responseBytes: 20_001, responseCharacters: 10 };
      },
    }),
    /Stage 3 response budget exceeded: convert_pitch/u,
  );
  assert.equal(queries, 1);
});

const script = (file: string) => import(pathToFileURL(path.resolve("scripts", file)).href);
const evidence = await script("stage3-evidence.mjs");
const validation = await script("stage3-client.mjs");
const driver = await script("stage3-write-undo-v3.mjs");

test("validation launch uses one resolved IPC directory and forwards only runtime settings", () => {
  const directory = path.resolve("临时 目录");
  const policy = '{ "actions": ["get_script_data"], "maxWrites": 0 }';
  const env = validation.validationEnvironment({
    SYNTHV_AGENT_BRIDGE_POLICY: policy,
    SYNTHV_AGENT_BRIDGE_DIR: directory,
    SYNTHV_AGENT_BRIDGE_TIMEOUT_MS: "4200",
    SYNTHV_AGENT_TRACE_ENABLED: "1",
    PRIVATE_VALUE: "ignored",
  }, false);
  assert.equal(env.SYNTHV_AGENT_BRIDGE_DIR, directory);
  assert.equal(env.SYNTHV_AGENT_BRIDGE_TIMEOUT_MS, "4200");
  assert.equal(env.SYNTHV_AGENT_TRACE_ENABLED, "0");
  assert.equal(env.PRIVATE_VALUE, undefined);
  assert.equal(env.SYNTHV_AGENT_BRIDGE_POLICY, policy);
  assert.ok(!Object.hasOwn(validation.validationEnvironment({}), "SYNTHV_AGENT_BRIDGE_POLICY"));
  assert.throws(() => validation.validationEnvironment({ SYNTHV_AGENT_BRIDGE_POLICY: "private-invalid" }),
    (error: Error) => /Invalid SYNTHV_AGENT_BRIDGE_POLICY/u.test(error.message) &&
      !error.message.includes("private-invalid"));
});

function toolResult(payload: object) {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

test("Stage 3 compares the public metadata value without the query trace", async () => {
  const fixture = { projectFile: absoluteTestProject, trackIndex: 1, groupIndex: 2, noteIndex: 1 };
  const status = { projectFile: absoluteTestProject, executorBuildId: "build", sessionToken: "session" };
  let trace = 0;
  const value = { actionIteration: 1 };
  const client = {
    async callTool({ name, arguments: input }: { name: string; arguments: Record<string, unknown> }) {
      if (name === "sv_status") return toolResult({
        connected: true, fresh: true, status, coherence: { state: "matched", writesAllowed: true },
      });
      assert.equal(name, "sv_query");
      assert.equal(input.contextMode, "readOnly");
      if (input.action === "get_script_data") {
        assert.deepEqual(input.args, { ...STAGE3_METADATA_TARGET, operation: "get" });
        return toolResult({ exists: true, value, traceId: String(++trace), byteCount: 21 });
      }
      return toolResult({ tracks: [], traceId: String(++trace) });
    },
  };
  const before = await driver.captureState(client, fixture, status);
  const after = await driver.captureState(client, fixture, status);
  assert.deepEqual(before.metadata, { exists: true, value });
  assert.deepEqual(after.metadata, before.metadata);
  assert.equal(evidence.digest(before), evidence.digest(after));
});

test("Stage 3 write fixtures expand fresh guards and satisfy the action schemas", async () => {
  const contexts = new V3ContextStore();
  const guardTokens = new GuardTokenStore();
  // Only the input schemas are used. No action handler or transport runs.
  const definitions = createActionDefinitions({ client: null!, sidebar: null!, guardTokens });
  const state = {
    fixture: { trackIndex: 1, groupIndex: 2, scratchTrackIndex: 3, noteIndex: 1, takeId: 8 },
    scoreFile: path.resolve("probe.musicxml"),
  };
  const client = {
    async callTool({ name, arguments: input }: {
      name: string;
      arguments: { action: string; args: Record<string, unknown>; contextMode: "writeIntent" | "readOnly" };
    }) {
      assert.equal(name, "sv_query");
      const { action, args, contextMode } = input;
      definitions.get(action)!.inputSchema.parse(args);
      if (action === "inspect_score_file") return toolResult({
        fileFingerprint: "sha256:" + "0".repeat(64), selectedPreview: { preview: { notes: [{}] } },
      });
      assert.equal(contextMode, "writeIntent");
      const group = { trackIndex: args.trackIndex, groupIndex: args.groupIndex, groupUuid: "group" };
      const responses: Record<string, Record<string, unknown>> = {
        list_tracks: { tracks: [1, 3].map(trackIndex => ({ trackIndex, trackFingerprint: "track" + trackIndex })) },
        list_note_groups: { groups: [{
          name: "Stage 3 Unused Scratch", libraryIndex: 4, groupUuid: "unused", fingerprint: "library",
        }] },
        get_time_axis: { fingerprint: "axis" },
        get_group_voice: { ...group, referenceFingerprint: "voice" },
        get_track_notes: { trackIndex: args.trackIndex, groups: [{
          ...group, referenceFingerprint: "reference", notes: [{ noteIndex: Number(args.offset) + 1, fingerprint: "note" }],
        }] },
        get_note_retakes: { ...group, noteIndex: args.noteIndex, noteFingerprint: "retake" },
        get_pitch_controls: { ...group, pitchControls: [{ pitchControlIndex: 1, fingerprint: "control" }] },
        get_automation: { ...group, parameter: args.parameter, fingerprint: "curve" },
        get_track_mixer: {
          trackIndex: args.trackIndex, trackFingerprint: "mixer", gainDecibel: 0, muted: false, solo: false, pan: 0,
        },
      };
      const response = responses[action];
      assert.ok(response, action);
      addNestedContexts(action, response, contexts, guardTokens, contextMode, "session");
      return toolResult(response);
    },
  };
  for (const action of [...STAGE3_VERIFIED_WRITE_ACTIONS, "clone_group_reference"]) {
    const built = action === "clone_group_reference"
      ? await driver.buildLinkedClone(client, state)
      : await driver.buildWrite(client, state, { action, actionIteration: 1 });
    const args = expandContext(action, built.args, built.contextId, contexts, "writeIntent");
    definitions.get(action)!.inputSchema.parse(args);
    if (action === "add_group_reference") {
      assert.equal(args.targetFingerprint, "library");
      assert.equal(args.trackFingerprint, "track3");
    }
    if (action === "clone_group_reference") {
      assert.equal(args.cloneIntent, "linked");
      assert.equal(args.sourceTrackIndex, 3);
      assert.equal(args.sourceReferenceFingerprint, "reference");
      assert.equal(args.targetTrackFingerprint, "track1");
    }
    if (action.endsWith("_note_retake")) assert.equal(args.fingerprint, "retake");
    if (action === "set_track_mixer") {
      assert.equal(args.trackFingerprint, "mixer");
      assert.deepEqual(args.expectedMixer, { gainDecibel: 0, muted: false, solo: false, pan: 0 });
    }
  }
});

test("only Retake activation uses observable evidence and still requires a changed one-Undo receipt", async () => {
  const receipt = {
    outcome: "changed", verified: true, undoRecords: 1, requestedTakeId: 8,
    activationVerified: false, verificationScope: "takeCountAndTrackedIds",
  };
  const client = {
    async callTool({ arguments: input }: { arguments: { expectedEffect: string; action: string } }) {
      assert.equal(input.expectedEffect, input.action === "activate_note_retake" ? "allowAlreadySatisfied" : "mustChange");
      return toolResult(receipt);
    },
  };
  const action = "activate_note_retake";
  const args = { takeId: 8 };
  const before = { retakes: { trackedTakeIds: [8], takeCount: 2 } };
  const activate = () => driver.command(client, action, args, "context");
  await driver.command(client, "generate_note_retake", {}, "context");
  const result = await activate();
  const verify = (outcome: object) => evidence.verifyWriteEffect(action, before, before, {}, args, outcome);
  assert.equal(verify(result).manualReviewRequired, true);
  assert.throws(() => verify({ ...result, requestedTakeId: 9 }), /activation receipt/u);
  assert.throws(() => verify({ ...result, activationVerified: true }), /activation receipt/u);
  receipt.outcome = "alreadySatisfied";
  await assert.rejects(activate(), /changed\/one Undo/u);
});

test("Stage 3 reads fresh project, build and session identity around observations", async () => {
  const status = { projectFile: absoluteTestProject, executorBuildId: "a", sessionToken: "1" };
  const response = {
    fresh: true, connected: true, status,
    coherence: { state: "matched", writesAllowed: true },
  };
  const client = {
    callTool: async () => ({ content: [{ type: "text", text: JSON.stringify(response) }] }),
  };
  const initial = await validation.bridgeBaseline(client, absoluteTestProject);
  await assert.rejects(validation.bridgeBaseline(client, absoluteTestProject + ".other"), /project/u);
  status.sessionToken = "2";
  const reloaded = await validation.bridgeBaseline(client, absoluteTestProject);
  assert.throws(() => validation.assertStableBaseline(initial, reloaded), /sessionToken/u);
  validation.assertStableBaseline(initial, reloaded, false);
  status.executorBuildId = "b";
  const stale = await validation.bridgeBaseline(client, absoluteTestProject);
  assert.throws(() => validation.assertStableBaseline(initial, stale, false), /executorBuildId/u);
  response.fresh = false;
  await assert.rejects(validation.bridgeBaseline(client, absoluteTestProject), /fresh/u);
});

test("Stage 3 needs a target change and a separate Undo observation, including metadata", () => {
  const { digest, verifyWriteEffect, verifyRestoration, assertCompleteReadback } = evidence;
  const before = { metadata: { exists: false, value: null }, traceId: "one", unrelated: 1 };
  const args = { value: { actionIteration: 1 } };
  const written = { ...before, metadata: { exists: true, value: args.value } };
  const check = (after: unknown) => verifyWriteEffect("script_data", before, after, {}, args);
  assert.throws(() => check({ ...before, traceId: "two" }), /requested effect/u);
  assert.throws(() => check({ ...before, unrelated: 2 }), /requested effect/u);
  assert.throws(() => check({ ...written, unrelated: 2 }), /other state/u);
  const observed = check(written);
  assert.equal(observed.manualReviewRequired, false);
  const preparedDigest = digest(before);
  const state = { preparedDigest, pending: { beforeDigest: preparedDigest, ...observed } };
  assert.throws(() => verifyRestoration(state, digest(written)), /prepared fixture/u);
  verifyRestoration(state, digest({ ...before, traceId: "fresh" }));
  assert.throws(() => verifyRestoration({ ...state, pending: { beforeDigest: preparedDigest } },
    preparedDigest), /post-write/u);
  assert.throws(() => verifyRestoration({ ...state, pending: null }, digest(written)), /prepared fixture/u);
  assert.throws(() => assertCompleteReadback([{ hasMore: true }]), /bounded/u);
  assert.throws(() => verifyWriteEffect("activate_note_retake", before, written, {}, {}), /other observed/u);
});

test("Stage 3 checks the requested changes in each readback family", () => {
  const { verifyWriteEffect } = evidence;
  const fixture = {
    trackIndex: 1, groupIndex: 2, scratchTrackIndex: 2, unusedLibraryIndex: 2,
    referencedLibraryIndex: 1, transformNoteIndex: 1,
  };
  const observed = new Set<string>();
  function change(action: string, before: object, after: object, args: object = {}) {
    const result = verifyWriteEffect(action, before, after, fixture, args);
    assert.equal(result.manualReviewRequired, false, action);
    assert.throws(() => verifyWriteEffect(action, before, { ...before, unrelated: 1 }, fixture, args),
      /requested effect/u, action);
    observed.add(action);
  }
  const axis = (bpm: number) => ({ timeAxis: { tempoMarks: [{ bpm, position: 0 }] } });
  change("set_time_axis", axis(100), axis(110), axis(110).timeAxis);
  const tracks = (name?: string, count = 2, pan = 0, references = 1, unused = 0) => {
    const items = [{ trackIndex: 1, name: "main", groupCount: references + 1, mixer: { pan } }];
    if (name) items.push({ trackIndex: 2, name, groupCount: count, mixer: { pan: 0 } });
    const groups = [{ libraryIndex: 1, name: "ref", referenceCount: references }];
    if (unused >= 0) groups.push({ libraryIndex: 2, name: "extra", referenceCount: unused });
    return { tracks: { trackCount: items.length, tracks: items }, groups: { groupCount: groups.length, groups } };
  };
  const start = tracks("scratch");
  change("add_track", tracks(), start, { name: "scratch" });
  change("delete_track", start, tracks());
  change("update_track", start, tracks("new"), { name: "new" });
  change("set_track_mixer", start, tracks("scratch", 2, 0.2), { pan: 0.2 });
  change("add_group_reference", start, tracks("scratch", 3, 0, 1, 1));
  change("delete_group_reference", start, tracks("scratch", 1, 0, 0));
  change("clone_group_reference", start, tracks("scratch", 2, 0, 2), { cloneIntent: "linked" });
  change("delete_note_group", start, tracks("scratch", 2, 0, 1, -1));
  change("create_note_group", start, { groups: { groupCount: 3, groups: [{ name: "extra2", noteCount: 1 }] } },
    { name: "extra2", notes: [{}] });
  const voice = (tension: number) => ({ voice: { parameters: { tension } } });
  change("set_group_voice", voice(0), voice(0.3), voice(0.3).voice);
  change("apply_group_tuning", voice(0), voice(0.3), voice(0.3));
  const group = (notes: object[], muted = false) => ({
    trackDetails: [{ trackIndex: 1, groups: [{ groupIndex: 2, noteCount: notes.length, notes, muted }] }],
  });
  const original = { noteIndex: 1, onset: 0, duration: 10, pitch: 60, detune: 0, lyrics: "a", attributes: {} };
  const selected = group([original]);
  const addition = { ...original, noteIndex: 2, onset: 10 };
  const both = group([original, addition]);
  change("add_notes", selected, both, { notes: [addition] });
  Object.assign(fixture, { importNotes: [addition] });
  change("import_monophonic_score", selected, both, {});
  change("delete_notes", both, selected, { notes: [{ noteIndex: 2 }] });
  change("update_group", selected, group([original], true), { muted: true });
  change("edit_notes", selected, group([{ ...original, detune: 5 }]),
    { edits: [{ noteIndex: 1, changes: { detune: 5 } }] });
  change("transform_notes", selected, group([{ ...original, pitch: 61 }]), { transform: { pitchOffsetSemitones: 1 } });
  assert.throws(() => verifyWriteEffect("transform_notes", both,
    group([{ ...original, pitch: 61 }, { ...addition, duration: 9 }]), fixture,
    { transform: { pitchOffsetSemitones: 1 } }), /neighboring note/u);
  change("humanize_notes", selected, group([{ ...original, duration: 8 }]),
    { notes: [{ noteIndex: 1 }], maxDurationOffset: 2 });
  change("fit_lyrics", selected, group([{ ...original, lyrics: "b" }]),
    { notes: [{ noteIndex: 1 }], syllables: ["b"] });
  change("apply_expression_preset", selected, group([{ ...original, attributes: { dF0VbrMod: 0.5 } }]),
    { notes: [{ noteIndex: 1 }], strength: 0.5 });
  const phonemes = (evenSyllableDuration: boolean) => ({ phonemes: { notes: [{ noteIndex: 1, evenSyllableDuration }] } });
  change("set_note_phoneme_properties", { ...selected, ...phonemes(true) }, { ...selected, ...phonemes(false) },
    { edits: [{ noteIndex: 1, changes: { evenSyllableDuration: false } }] });
  const retakes = (...ids: number[]) => ({ retakes: { takeCount: ids.length, trackedTakeIds: ids } });
  change("generate_note_retake", retakes(), retakes(1));
  assert.equal(evidence.generatedRetakeId(retakes(9).retakes, retakes(9, 3).retakes), 3);
  assert.throws(() => evidence.generatedRetakeId(retakes(9).retakes, retakes(9, 3).retakes, 9), /requested effect/u);
  assert.throws(() => verifyWriteEffect("generate_note_retake", retakes(9), retakes(7, 3), fixture, {}),
    /requested effect/u);
  change("delete_note_retake", retakes(1), retakes(), { takeId: 1 });
  const control = { pitchControlIndex: 1, position: 10, pitch: 2 };
  const pitch = (...items: object[]) => ({ pitchControls: { pitchControls: items } });
  change("add_pitch_controls", pitch(), pitch(control), { pitchControls: [control] });
  change("edit_pitch_controls", pitch(control), pitch({ ...control, pitch: 3 }),
    { edits: [{ pitchControlIndex: 1, changes: { pitch: 3 } }] });
  change("delete_pitch_controls", pitch(control), pitch(), { pitchControls: [control] });
  const curve = (...values: number[]) => ({
    automations: { tension: { points: values.map((value, position) => ({ position, value })) } },
  });
  change("set_automation_points", curve(), curve(1), { parameter: "tension", points: [{ position: 0, value: 1 }] });
  change("simplify_automation", curve(1, 2), curve(1), { parameter: "tension" });
  change("clear_automation", curve(1), curve(), { parameter: "tension" });
  assert.deepEqual(STAGE3_VERIFIED_WRITE_ACTIONS.filter((action) => !observed.has(action)),
    ["activate_note_retake", "script_data"]);
});

test("Stage 3 checkpoints observe the isolated stdio session instead of trusting the saved digest", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "检查 目录-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const projectFile = path.join(directory, "synthetic.svp");
  const stateFile = path.join(directory, "state.json");
  const fixture = { projectFile, trackIndex: 1, groupIndex: 2 };
  const identity = { executorBuildId: EXECUTOR_BUILD_ID, sessionToken: "prepared" };
  await writeFile(stateFile, JSON.stringify({
    ...identity, fixture, completed: [], pending: null, preparedDigest: "baseline",
  }));
  const check = (mode: string) => spawnSync(process.execPath, [
    "scripts/stage3-write-undo-v3.mjs", "--mode", mode, "--state-file", stateFile,
  ], {
    encoding: "utf8",
    timeout: 8_000,
    env: { ...process.env, SYNTHV_AGENT_BRIDGE_DIR: directory, SYNTHV_AGENT_BRIDGE_TIMEOUT_MS: "1000" },
  });
  assert.equal(check("status").status, 0);
  const heartbeat = (project: string) => writeFile(path.join(directory, "synthv-agent-bridge.status.json"),
    JSON.stringify({
      ...identity, projectFile: project, state: "running", updatedAtEpochMs: Date.now(),
      protocolVersion: 3, preferredProtocolVersion: 3, protocolVersions: [3],
      bridgeVersion: SERVER_VERSION, host: { osType: "Linux" }, ipcDirectory: directory,
    }));
  await heartbeat(projectFile);
  const unchanged = check("after-reload");
  assert.equal(unchanged.status, 1, unchanged.stderr);
  assert.match(unchanged.stderr, /reload did not change session/u);
  await heartbeat(path.join(directory, "other.svp"));
  const switched = check("checkpoint");
  assert.equal(switched.status, 1, switched.stderr);
  assert.match(switched.stderr, /Active SynthV project does not match/u);
});
