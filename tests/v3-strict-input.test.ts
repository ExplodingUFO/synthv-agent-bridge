import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { EXECUTOR_BUILD_ID } from "../src/build-info.js";
import { commandPayload } from "../src/command-preview.js";
import { loadConfig } from "../src/config.js";
import { toPublicError } from "../src/errors.js";
import { FileIpcClient } from "../src/ipc/file-ipc-client.js";
import { LOCAL_ACTIONS } from "../src/local-actions.js";
import { BRIDGE_ACTIONS } from "../src/protocol.js";
import {
  STAGE3_QUERY_ACTIONS,
  STAGE3_VERIFIED_WRITE_ACTIONS,
} from "../src/release-validation-v3.js";
import { createServer } from "../src/server.js";
import { SidebarStatusMonitor } from "../src/sidebar-status-monitor.js";
import { invalidInput } from "../src/v3-input.js";

type Args = Record<string, unknown>;

const projectQueries = ["get_project_state", "wait_project_ready"];
const projectCommands = [
  "open_project", "new_project", "save_project", "save_project_as",
  "close_project", "create_trial_project",
];

test("project lifecycle actions stay local and only reads enter Stage 3", () => {
  const local = new Set<string>(LOCAL_ACTIONS);
  const bridge = new Set<string>(BRIDGE_ACTIONS);
  const reads = new Set<string>(STAGE3_QUERY_ACTIONS);
  const writes = new Set<string>(STAGE3_VERIFIED_WRITE_ACTIONS);
  for (const action of [...projectQueries, ...projectCommands]) {
    assert.ok(local.has(action), action);
    assert.equal(bridge.has(action), false, action);
    assert.equal(reads.has(action), projectQueries.includes(action), action);
    assert.equal(writes.has(action), false, action);
  }
});

async function fixture(t: TestContext, actions?: string[]) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sv-strict-"));
  t.mock.method(SidebarStatusMonitor.prototype, "start", () => {});
  t.mock.method(SidebarStatusMonitor.prototype, "stop", async () => {});
  const status = t.mock.method(FileIpcClient.prototype, "getStatus", async () => ({
    connected: true,
    fresh: true,
    status: { executorBuildId: EXECUTOR_BUILD_ID, sessionToken: "test-session" },
  }));
  const sent: Args[] = [];
  t.mock.method(FileIpcClient.prototype, "send", async (action: string, args: Args) => {
    sent.push(commandPayload(args));
    if (action === "get_track_notes") {
      if (args.trackIndex === 3) {
        const notes = [4, 5].map((noteIndex, i) => ({
          noteIndex,
          fingerprint: "private",
          onset: 100 * i,
          absoluteOnset: 500 + 100 * i,
          absoluteOnsetSeconds: 5 + i,
          duration: args.groupIndex === 2 ? 120 : 100,
          absoluteDurationSeconds: i ? 0.03 : 0.5,
          pitch: 60 + 10 * i,
          absolutePitch: 62 + 10 * i,
          lyrics: i ? "" : "x",
        }));
        return {
          trackIndex: 3,
          groups: [
            {
              groupIndex: args.groupIndex,
              instrumental: false,
              noteCount: 5,
              returnedNoteOffset: 3,
              returnedNoteCount: 2,
              notes,
            },
          ],
        };
      }
      const notes = [7, 8].map(noteIndex => ({ noteIndex, fingerprint: "test-" + noteIndex }));
      return {
        trackIndex: 1,
        groups: [{ groupIndex: 2, groupUuid: "test-group", notes: notes.slice(0, Number(args.limit)) }],
      };
    }
    return { preview: true, undoRecordCount: 0, wouldChange: true };
  });
  const server = createServer(loadConfig(actions
    ? { SYNTHV_AGENT_BRIDGE_POLICY: JSON.stringify({ actions }) }
    : {}, directory));
  const client = new Client({ name: "strict-input", version: "1" });
  t.after(async () => {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  async function call(name: string, input: Args, error = false) {
    const result = await client.callTool({ name, arguments: input });
    const text = (result.content as { text: string }[])[0]!.text;
    assert.equal(result.isError === true, error, text);
    return JSON.parse(text);
  }
  return { call, sent, status, client };
}

test("part queries use project coordinates, enforce explicit scope and decline unsafe geometry", async (t) => {
  const { call, sent } = await fixture(t);
  const span = { trackIndex: 3, groupIndex: 1, firstNote: 4, lastNote: 5 };
  const harmony = (options: Args, error = false) =>
    call(
      "sv_query",
      {
        action: "plan_harmony_part",
        args: { ...span, name: "Double", ...options },
      },
      error,
    );
  for (const bad of [
    {},
    { pitches: [65] },
    { pitches: [65, 66], semitones: 1 },
    { semitones: 0, lastNote: 516 },
    { semitones: 0, pitchRange: [72, 62] },
  ])
    assert.equal((await harmony(bad, true)).error.code, "INVALID_ARGUMENT");
  assert.equal(sent.length, 0);
  const plan = await harmony({ semitones: -2 });
  assert.deepEqual(sent[0], {
    trackIndex: 3,
    groupIndex: 1,
    offset: 3,
    limit: 2,
  });
  assert.deepEqual(plan.addNotes.args.notes, [
    { onset: 500, duration: 100, pitch: 60, lyrics: "x" },
    { onset: 600, duration: 100, pitch: 70, lyrics: "" },
  ]);
  assert.equal(
    (await harmony({ semitones: 0, lastNote: 6 }, true)).error.code,
    "CONTEXT_SCOPE_MISMATCH",
  );
  for (const options of [
    { groupIndex: 2, semitones: 0 },
    { semitones: 60 },
    { pitches: [58, 65], pitchRange: [60, 70] },
  ])
    assert.equal(
      (await harmony(options, true)).error.code,
      "PART_OUT_OF_RANGE",
    );
  const result = await call("sv_query", {
    action: "review_transcription",
    args: {
      ...span,
      groupIndex: 2,
      minDurationMs: 50,
      maxLeapSemitones: 5,
      pitchRange: [60, 70],
    },
  });
  assert.equal(result.overlaps, 1);
  assert.deepEqual(result.findings, [
    {
      noteIndex: 5,
      startSeconds: 6,
      durationMs: 30,
      pitch: 72,
      gapBlicks: -20,
      leapSemitones: 10,
      reasons: [
        "overlap",
        "missingLyrics",
        "outsidePitchRange",
        "shortNote",
        "pitchLeap",
      ],
    },
  ]);
});

test("part queries require the underlying host read permission", async (t) => {
  const { call, sent } = await fixture(t, [
    "review_transcription",
    "plan_harmony_part",
  ]);
  for (const action of ["review_transcription", "plan_harmony_part"]) {
    const args = {
      trackIndex: 1,
      groupIndex: 1,
      firstNote: 1,
      lastNote: 2,
      ...(action === "plan_harmony_part" && { name: "Part", semitones: 0 }),
    };
    assert.equal(
      (await call("sv_query", { action, args }, true)).error.code,
      "ACCESS_DENIED",
    );
  }
  assert.equal(sent.length, 0);
});

test("SDK rejects invalid tool and action fields before any host access", async (t) => {
  const { call, sent, status } = await fixture(t);
  for (const [name, input, field, suggestion] of [
    ["sv_command", { action: "add_track", preveiw: true }, ["preveiw"], "preview"],
    ["sv_command", { action: "add_track", preview: "true" }, ["preview"]],
    ["sv_command", {}, ["action"]],
    ["sv_ui", {}, ["action"]],
    ["sv_command", { action: "edit_notes", args: { preview: true } }, ["args", "[redacted]"]],
    ["sv_query", { action: "plan_vocal_iteration", args: { typo: 1 } }, ["args", "[redacted]"]],
    ["sv_query", { args: {} }, ["action"]],
    ["sv_query", { action: "get_track_notes", args: { trackIndex: 1, limt: 1 } }, ["args", "limt"], "limit"],
    ["sv_command", { action: "edit_notes", args: { trackIndex: 1, edits: [
      { noteIndex: 1, fingerprint: "test", changes: { pitch: 60, pith: 61 } },
    ] } }, ["args", "edits", 0, "changes", "pith"], "pitch"],
    ["sv_command", { action: "apply_group_tuning", args: { summary: "test", trackIndex: 1,
      pitchControls: { add: [{ kind: "point", position: 0, pitch: 1, points: [] }] } } },
      ["args", "pitchControls", "add", 0, "[redacted]"]],
    ["sv_ui", { action: "playback", args: { operation: "stop", postion: 1 } }, ["args", "[redacted]"]],
    ["sv_status", { operaton: "reload" }, ["operaton"], "operation"],
    ["sv_review", { operaton: "status" }, ["operaton"], "operation"],
    ["sv_describe", { acton: "edit_notes" }, ["acton"], "action"],
  ] as const) {
    const failure = await call(name, input, true);
    assert.ok(failure.traceId);
    assert.equal(failure.phase, "preflighted");
    assert.equal(failure.wrote, false);
    assert.equal(failure.undoRequired, false);
    assert.equal(failure.error.code, "INVALID_ARGUMENT");
    assert.deepEqual(failure.error.details.issues[0].path, field);
    assert.equal(failure.error.details.issues[0].suggestedField, suggestion);
    if (field[0] === "args") assert.equal(failure.error.details.action, input.action);
    assert.equal(status.mock.callCount(), 0);
    assert.equal(sent.length, 0);
  }
});

test("unrelated keys and dynamic record keys never become spelling hints", async (t) => {
  const { call, sent, status } = await fixture(t);
  const failure = await call("sv_command", {
    action: "edit_notes", args: { edits: [
      { noteIndex: 1, changes: { pitch: 60, privateCanary: 1 } },
    ] },
  }, true);
  assert.doesNotMatch(JSON.stringify(failure), /privateCanary|suggestedField/);
  assert.deepEqual(failure.error.details.issues[0].path,
    ["args", "edits", 0, "changes", "[redacted]"]);
  assert.equal(status.mock.callCount(), 0);
  assert.deepEqual(sent, []);

  const schema = z.strictObject({ metrics: z.record(z.string(), z.number()) });
  for (const key of ["privateCanary", "limt", "pitch"]) {
    const parsed = schema.safeParse({ metrics: { [key]: "bad" } });
    assert.ok(!parsed.success);
    const error = toPublicError(invalidInput("test", parsed.error, schema));
    assert.deepEqual((error.details as { issues: { path: string[] }[] }).issues[0]?.path,
      ["metrics", "[redacted]"]);
    assert.doesNotMatch(JSON.stringify(error), /suggestedField/);
  }
});

test("denied commands never validate arguments or consult the host", async (t) => {
  const { call, sent, status } = await fixture(t, ["list_tracks"]);
  for (const args of [{ privateCanary: true }, { name: "ok" }]) {
    const result = await call("sv_command", { action: "add_track", args }, true);
    assert.equal(result.error.code, "ACCESS_DENIED");
    assert.doesNotMatch(JSON.stringify(result), /privateCanary/);
  }
  assert.equal(status.mock.callCount(), 0);
  assert.deepEqual(sent, []);
});

test("script_data binds index only for indexed metadata targets", async (t) => {
  const { call, sent, status } = await fixture(t);
  const preview = (objectType: string, extra: Args, error = false) =>
    call("sv_command", { action: "script_data", preview: true, args: {
      operation: "set", key: "synthv-agent-bridge.test", value: true,
      trackIndex: 1, groupIndex: 2, objectType, index: 7, fingerprint: "test", ...extra,
    } }, error);
  for (const objectType of ["project", "group", "track", "automation"]) {
    assert.equal((await preview(objectType, {}, true)).error.code, "INVALID_ARGUMENT");
  }
  assert.equal((await preview("note", { index: 0 }, true)).error.code, "INVALID_ARGUMENT");
  assert.equal((await preview("pitchControl", { noteIndex: 7 }, true)).error.code, "INVALID_ARGUMENT");
  assert.equal((await preview("note", { pitchControlIndex: 7 }, true)).error.code, "INVALID_ARGUMENT");
  assert.equal(status.mock.callCount(), 0);
  for (const objectType of ["note", "retakes", "pitchControl"]) {
    const field = objectType === "pitchControl" ? "pitchControlIndex" : "noteIndex";
    assert.equal((await preview(objectType, { [field]: 8 }, true)).error.code, "CONTEXT_SCOPE_MISMATCH");
    await preview(objectType, {});
    const payload = sent.at(-1)!;
    assert.equal(payload[field], 7);
    assert.equal(payload.fingerprint, "test");
    assert.equal(payload._preview, true);
    assert.ok(!Object.hasOwn(payload, "index"));
  }
  assert.equal(sent.length, 3);
});

test("SDK discovery lists project lifecycle actions without executing them", async (t) => {
  const { call, sent, client, status } = await fixture(t);
  const { tools } = await client.listTools();
  assert.equal(tools.length, 6);
  const command = tools.find(tool => tool.name === "sv_command")!.inputSchema;
  assert.deepEqual(command.required, ["action"]);
  assert.equal(command.additionalProperties, false);
  assert.equal((command.properties?.preview as Args).default, false);
  const catalog = await call("sv_describe", {});
  const actions = Object.values(catalog.categories).flat();
  assert.equal(actions.length, 92);
  assert.equal(new Set(actions).size, 92);
  const [trial] = (await call("sv_describe", { action: "run_phrase_trial" })).actions;
  assert.equal(trial.tool, "sv_command");
  assert.equal(trial.requiresPreviewIdForTrial, true);
  assert.equal(trial.context.mode, "writeIntent");
  assert.equal(trial.inputSchema.properties.plan.properties.candidates.maxItems, 8);
  for (const action of projectQueries) {
    assert.ok(catalog.categories.read.includes(action), action);
  }
  for (const action of projectCommands) {
    const [description] = (await call("sv_describe", { action })).actions;
    assert.equal(description.tool, "sv_command", action);
    assert.equal(description.undoRecords, 0, action);
  }
  assert.equal(status.mock.callCount(), 0);
  assert.deepEqual(sent, []);
});

test("one-note Context previews preserve guards and dictionaries", async (t) => {
  const { call, sent } = await fixture(t);
  const page = await call("sv_query", {
    action: "get_track_notes", contextMode: "writeIntent",
    args: { trackIndex: 1, limit: 1 },
  });
  assert.equal(sent[0]?.limit, 1);
  const contextId = page.groups[0].contextId;
  const preview = (action: string, args: Args) => call("sv_command", { action, contextId, preview: true, args });
  await preview("transform_notes", { target: "contextNotes", transform: { pitchOffsetSemitones: 1 } });
  assert.deepEqual(sent[1]?.notes, [{ noteIndex: 7, fingerprint: "test-7" }]);
  const changes = { attributes: { custom: { property: 1 } } };
  await preview("edit_notes", { sharedGroupPolicy: "reject", edits: [{ index: 7, changes }] });
  assert.deepEqual(sent[2]?.edits, [{ noteIndex: 7, fingerprint: "test-7", changes }]);
  assert.equal(sent[2]?.sharedGroupPolicy, "reject");
  await preview("set_note_phoneme_properties", {
    edits: [{ noteIndex: 7, changes: { evenSyllableDuration: true } }],
  });
  assert.deepEqual(sent[3]?.edits, [{
    noteIndex: 7,
    fingerprint: "test-7",
    changes: { evenSyllableDuration: true },
  }]);
  assert.ok(sent.slice(1).every(payload => payload._preview === true));
});
