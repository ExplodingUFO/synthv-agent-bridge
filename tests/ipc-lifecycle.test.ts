import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { EXECUTOR_BUILD_ID } from "../src/build-info.js";
import { loadConfig } from "../src/config.js";
import { FileIpcClient } from "../src/ipc/file-ipc-client.js";
import { runWithIpcRequest } from "../src/ipc/request-context.js";
import { parseBridgeRequest, type BridgeRequest } from "../src/protocol.js";
import { createServer } from "../src/server.js";

type Json = Record<string, unknown>;

const changed = { changedCount: 1, undoRecordCount: 1, verified: true };
const tracks = {
  tracks: [{ trackIndex: 1, trackFingerprint: "private-fingerprint" }],
};

async function publish(file: string, value: unknown) {
  const temporary = file + randomUUID();
  const raw = JSON.stringify(value) + "\n";
  await fs.writeFile(temporary, raw);
  await fs.rename(temporary, file);
  return Buffer.byteLength(raw);
}

async function fixture(t: TestContext, timeout = 10_000, policy?: Json) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "sv-ipc-"));
  const config = loadConfig({
    ...(policy ? { SYNTHV_AGENT_BRIDGE_POLICY: JSON.stringify(policy) } : {}),
    SYNTHV_AGENT_BRIDGE_DIR: directory,
    SYNTHV_AGENT_BRIDGE_POLL_MS: "3",
    SYNTHV_AGENT_BRIDGE_TIMEOUT_MS: String(timeout),
  });
  const { paths } = config;
  const status = (sessionToken: string, extra: Json = {}) =>
    publish(paths.statusFile, {
      protocolVersion: 3,
      state: "running",
      updatedAtEpochMs: Date.now(),
      bridgeVersion: "test",
      executorBuildId: EXECUTOR_BUILD_ID,
      host: {},
      projectFile: "private-project",
      ipcDirectory: directory,
      sessionToken,
      ...extra,
    });
  await status("A");
  const client = new Client({ name: "lifecycle-test", version: "1" });
  const server = createServer(config);
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await Promise.allSettled([client.close(), server.close()]);
    await fs.rm(directory, { recursive: true, force: true });
  });
  await Promise.all([client.connect(a), server.connect(b)]);

  async function call(name: string, args: Json) {
    const response = await client.callTool({ name, arguments: args });
    const content = response.content as { text: string }[];
    return JSON.parse(content[0]!.text) as Json;
  }

  async function claim() {
    const end = performance.now() + 10_000;
    for (;;) {
      try {
        await fs.rename(paths.requestFile, paths.processingFile);
        const raw = await fs.readFile(paths.processingFile, "utf8");
        return {
          ...parseBridgeRequest(JSON.parse(raw)),
          bytes: Buffer.byteLength(raw),
        };
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code !== "ENOENT" ||
          performance.now() >= end
        )
          throw error;
        await delay(3);
      }
    }
  }

  async function reply(request: BridgeRequest, result: Json) {
    const bytes = await publish(paths.responseFile, {
      v: 3,
      id: request.requestId,
      t: request.traceId,
      b: EXECUTOR_BUILD_ID,
      r: result,
    });
    await fs.rm(paths.processingFile, { force: true });
    return bytes;
  }

  return {
    config,
    client,
    paths,
    status,
    claim,
    reply,
    call,
    query: () =>
      call("sv_query", { action: "list_tracks", contextMode: "writeIntent" }),
    add: () =>
      call("sv_command", { action: "add_track", args: { name: "合成🎤" } }),
    receipt: async (traceId: string) =>
      (await call("sv_status", { operation: "receipt", traceId }))
        .receipt as Json,
  };
}

function code(result: Json) {
  return (result.error as Json)?.code;
}

test("a session switch rejects a queued write and prevents a late read minting credentials", async (t) => {
  const f = await fixture(t);
  const first = f.query();
  await f.reply(await f.claim(), tracks);
  const contextId = ((await first).tracks as Json[])[0]?.contextId;
  assert.equal(typeof contextId, "string");

  const blocked = f.query();
  const old = await f.claim();
  assert.equal(old.expectedSessionToken, "A");
  const write = f.call("sv_command", {
    action: "set_track_mixer",
    contextId,
    args: { muted: true },
  });
  await delay(40);
  await f.status("B");
  const status = await f.call("sv_status", { operation: "bridge" });
  assert.equal((status.status as Json).sessionToken, "B");
  await f.reply(old, tracks);
  const late = await blocked;
  assert.equal(code(late), "SYNTHV_SESSION_CHANGED");
  assert.equal(late.tracks, undefined);
  assert.equal(code(await write), "SYNTHV_SESSION_CHANGED");
  await assert.rejects(fs.access(f.paths.requestFile), { code: "ENOENT" });
  const fresh = f.query();
  const current = await f.claim();
  assert.equal(current.expectedSessionToken, "B");
  await f.reply(current, tracks);
  assert.ok((await fresh).tracks);
});

test("a same-build session change while waiting on a competing lock prevents publication", async (t) => {
  const f = await fixture(t);
  await fs.writeFile(f.paths.lockFile, "busy");
  const write = f.add();
  await delay(50);
  await f.status("B");
  await fs.unlink(f.paths.lockFile);
  assert.equal(code(await write), "SYNTHV_SESSION_CHANGED");
  await assert.rejects(fs.access(f.paths.requestFile), { code: "ENOENT" });
});

test("losing and regaining the same token cannot revive a pending write", async (t) => {
  const f = await fixture(t);
  const blocked = runWithIpcRequest(undefined, f.query);
  const request = await f.claim();
  const queued = runWithIpcRequest(undefined, f.add);
  await delay(40);
  await f.status("");
  await f.call("sv_status", { operation: "bridge" });
  await f.status("A");
  await f.reply(request, tracks);
  assert.equal(code(await blocked), "SYNTHV_SESSION_CHANGED");
  assert.equal(code(await queued), "SYNTHV_SESSION_CHANGED");
  await assert.rejects(fs.access(f.paths.requestFile), { code: "ENOENT" });
});

test("missing heartbeat blocks public reads and writes without consuming late evidence", async (t) => {
  const f = await fixture(t);
  await fs.unlink(f.paths.statusFile);
  await fs.writeFile(f.paths.responseFile, "late");
  assert.equal(code(await f.query()), "BRIDGE_NOT_CONNECTED");
  assert.equal(code(await f.add()), "BRIDGE_NOT_CONNECTED");
  assert.equal((await f.receipt("tr_0123456789abcdef")).state, "notFound");
  assert.equal(await fs.readFile(f.paths.responseFile, "utf8"), "late");
  await assert.rejects(fs.access(f.paths.requestFile), { code: "ENOENT" });
});

test("stopped, stale, unidentified, and old-protocol executors cannot accept commands", async (t) => {
  const f = await fixture(t);
  for (const [token, extra] of [
    ["A", { state: "stopped" }],
    ["A", { updatedAtEpochMs: 1 }],
    ["", {}],
  ] as const) {
    await f.status(token, extra);
    const status = await f.call("sv_status", { operation: "bridge" });
    assert.equal((status.coherence as Json).writesAllowed, false);
    assert.equal(code(await f.add()), "BRIDGE_NOT_CONNECTED");
  }
  for (const version of [1, 2]) {
    await f.status("A", { protocolVersion: version });
    assert.equal(code(await f.call("sv_status", {})), "PROTOCOL_MISMATCH");
    assert.equal(code(await f.add()), "PROTOCOL_MISMATCH");
    await f.status("A");
    const read = f.query();
    const request = await f.claim();
    await publish(
      f.paths.responseFile,
      version === 1
        ? { protocolVersion: 1, requestId: request.requestId }
        : { v: 2, id: request.requestId },
    );
    await fs.rm(f.paths.processingFile, { force: true });
    assert.equal(code(await read), "PROTOCOL_MISMATCH");
  }
  await assert.rejects(fs.access(f.paths.requestFile), { code: "ENOENT" });
});

test("cancellation while queued leaves the active MCP read and later requests intact", async (t) => {
  const f = await fixture(t);
  const active = f.query();
  const request = await f.claim();
  const controller = new AbortController();
  // In-memory SDK transport preserves the caller's async context.
  const pending = runWithIpcRequest(controller.signal, () =>
    f.client.callTool(
      {
        name: "sv_command",
        arguments: { action: "add_track", args: { name: "Cancelled" } },
      },
      undefined,
      { signal: controller.signal },
    ),
  );
  await delay(40);
  controller.abort();
  await assert.rejects(pending);
  await f.reply(request, tracks);
  assert.ok((await active).tracks);
  const next = f.query();
  const nextRequest = await f.claim();
  assert.equal(nextRequest.action, "list_tracks");
  await f.reply(nextRequest, tracks);
  assert.ok((await next).tracks);
});

test("the queue and pre-dispatch work consume the same deadline as the response", async (t) => {
  const f = await fixture(t);
  const ipc = new FileIpcClient(f.config);
  const active = ipc.send("ping");
  const request = await f.claim();
  assert.equal(request.action, "ping");
  // Model pre-dispatch work consuming all but 50 ms of the queued request.
  const now = Date.now;
  const clock = t.mock.method(
    Date,
    "now",
    () => now() - f.config.timeoutMs + 50,
  );
  const pending = runWithIpcRequest(undefined, async () => {
    clock.mock.restore();
    return ipc.send("add_track");
  });
  await assert.rejects(pending, { code: "BRIDGE_TIMEOUT" });
  await f.reply(request, {});
  await active;
  await assert.rejects(fs.access(f.paths.requestFile), { code: "ENOENT" });
});

// Advance the request clock only after the simulated executor owns the file.
// Real timers remain live for polling and as a watchdog for a stalled test.
async function claimedTimeout(t: TestContext) {
  const timeout = 10_000;
  const f = await fixture(t, timeout);
  const pending = f.add();
  const request = await f.claim();
  const now = Date.now;
  const clock = t.mock.method(Date, "now", () => now() + timeout);
  try {
    return { f, request, failure: await pending };
  } finally {
    clock.mock.restore();
  }
}

test("MCP claimed timeout is uncertain and a correlated late success survives channel reuse", async (t) => {
  const { f, request, failure } = await claimedTimeout(t);
  assert.equal(code(failure), "BRIDGE_TIMEOUT");
  assert.equal(failure.traceId, request.traceId);
  assert.equal(failure.phase, "ipcClaimed");
  assert.equal(failure.wrote, null);
  assert.equal(failure.undoRequired, null);
  assert.equal(failure.retry, "check_receipt_then_query");
  assert.deepEqual(failure.recovery, {
    tool: "sv_status",
    arguments: { operation: "receipt", traceId: request.traceId },
  });
  assert.doesNotMatch(JSON.stringify(failure), /private-project|sv-ipc-|合成/u);
  assert.equal((await f.receipt(request.traceId)).state, "claimed");
  await fs.utimes(f.paths.processingFile, 1, 1);
  assert.equal(code(await f.add()), "BRIDGE_BUSY");
  await publish(f.paths.responseFile, {
    v: 3,
    id: request.requestId,
    t: "other-trace",
    b: EXECUTOR_BUILD_ID,
    r: changed,
  });
  assert.equal((await f.receipt(request.traceId)).outcome, "unknown");
  await f.reply(request, { ...changed, lyrics: "secret" });
  const next = f.query();
  await f.reply(await f.claim(), tracks);
  await next;
  assert.deepEqual(await f.receipt(request.traceId), {
    traceId: request.traceId,
    action: "add_track",
    state: "completed",
    outcome: "changed",
    verified: true,
    changedCount: 1,
    undoRecords: 1,
  });
});

test("support diagnostics correlate late receipts without sharing the request or reply", async (t) => {
  const { f, request } = await claimedTimeout(t);
  await f.reply(request, {
    ...changed,
    lyrics: "secret",
    path: f.paths.directory,
    stack: "traceback",
  });
  const report = await f.call("sv_status", {
    operation: "diagnostics",
    level: "support",
    traceId: request.traceId,
  });
  const [trace] = (report.observability as Json).traces as Json[];
  assert.deepEqual(trace?.failure, {
    code: "BRIDGE_TIMEOUT",
    phase: "ipcClaimed",
  });
  assert.equal((report.receipt as Json).outcome, "changed");
  assert.equal((report.receipt as Json).traceId, request.traceId);
  assert.doesNotMatch(
    JSON.stringify(report),
    /合成|secret|sv-ipc-|private-project|traceback|sessionToken/u,
  );
  await f.status("B");
  const moved = await f.call("sv_status", {
    operation: "diagnostics",
    level: "support",
    traceId: request.traceId,
  });
  assert.equal(moved.receipt, undefined);
});

test("late receipts preserve the scope of Retake verification and evidence of incomplete writes", async (t) => {
  const f = await fixture(t);
  const ipc = new FileIpcClient(f.config);
  async function lateReceipt(result: Json) {
    const controller = new AbortController();
    const pending = runWithIpcRequest(controller.signal, () =>
      ipc.send("activate_note_retake"),
    );
    const request = await f.claim();
    controller.abort();
    await assert.rejects(pending, { code: "BRIDGE_CANCELLED" });
    await f.reply(request, result);
    return f.receipt(request.traceId);
  }
  const activated = await lateReceipt({
    ...changed,
    activationVerified: false,
    verificationScope: "takeCountAndTrackedIds",
    trackedTakeIds: ["private"],
  });
  assert.equal(activated.activationVerified, false);
  assert.equal(activated.verificationScope, "takeCountAndTrackedIds");
  assert.doesNotMatch(JSON.stringify(activated), /private/);
  const incomplete = await lateReceipt({ ...changed, verified: false });
  assert.equal(incomplete.outcome, "partial");
  assert.equal(incomplete.undoRequired, true);
});

test("receipt lookup can recover a late no-op without consuming the response file", async (t) => {
  const { f, request, failure } = await claimedTimeout(t);
  assert.equal(code(failure), "BRIDGE_TIMEOUT");
  await f.reply(request, {
    verified: true,
    changedCount: 0,
    undoRecordCount: 0,
  });
  assert.equal((await f.receipt(request.traceId)).outcome, "alreadySatisfied");
  await fs.access(f.paths.responseFile);
  assert.equal((await f.receipt("unknown-trace")).state, "notFound");
});

test("an unclaimed request can be withdrawn without an uncertain write", async (t) => {
  const f = await fixture(t, 220);
  const failure = await f.add();
  assert.equal(code(failure), "BRIDGE_TIMEOUT");
  assert.equal(failure.wrote, false);
  assert.equal((await f.receipt(String(failure.traceId))).state, "withdrawn");
  await assert.rejects(fs.access(f.paths.requestFile), { code: "ENOENT" });
});

test("cancelling a claimed write preserves ownership and later partial-write evidence", async (t) => {
  const f = await fixture(t);
  const ipc = new FileIpcClient(f.config);
  const controller = new AbortController();
  const pending = runWithIpcRequest(controller.signal, () =>
    ipc.send("add_track"),
  );
  const request = await f.claim();
  controller.abort();
  await assert.rejects(pending, {
    code: "BRIDGE_CANCELLED",
    details: {
      action: "add_track",
      traceId: request.traceId,
      delivery: "claimed",
      outcomeUnknown: true,
      failurePhase: "ipcClaimed",
    },
  });
  await fs.access(f.paths.processingFile);
  await publish(f.paths.responseFile, {
    v: 3,
    id: request.requestId,
    t: request.traceId,
    b: EXECUTOR_BUILD_ID,
    e: {
      code: "HOST_POSTCONDITION_FAILED",
      message: "private details",
      details: {
        partialWritePossible: true,
        undoRequired: true,
        notes: ["private"],
      },
    },
  });
  const receipt = await f.receipt(request.traceId);
  assert.equal(receipt.outcome, "partial");
  assert.equal(receipt.undoRequired, true);
  assert.doesNotMatch(JSON.stringify(receipt), /private/u);
});

test("debug trace counts actual UTF-8 bytes only for the correlated exchange", async (t) => {
  const f = await fixture(t);
  const write = f.add();
  const request = await f.claim();
  await publish(f.paths.responseFile, {
    v: 3,
    id: "unrelated-request",
    t: request.traceId,
    b: EXECUTOR_BUILD_ID,
    m: { stages: [{ stage: "unrelated", durationMs: 9 }], totalMs: 9 },
    r: {},
  });
  await delay(30);
  const bytes = await f.reply(request, { ...changed, label: "中文声部" });
  assert.equal((await write).outcome, "changed");
  const diagnostics = await f.call("sv_status", {
    operation: "diagnostics",
    level: "debug",
    traceId: request.traceId,
  });
  const [{ stages }] = (diagnostics.observability as Json).traces as [
    { stages: Json[] },
  ];
  function metadata(stage: string) {
    const entries = stages.filter((s) => s.stage === stage);
    assert.equal(entries.length, 1);
    return entries[0]!.metadata as Json;
  }
  assert.equal(metadata("ipcPublished").requestBytes, request.bytes);
  assert.equal(metadata("ipcResponded").responseBytes, bytes);
  assert.equal(
    stages.some((entry) => entry.stage === "luaUnrelated"),
    false,
  );
});

test("Lua refuses an old session before resolving or mutating the project", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "sv-lua-session-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const result = spawnSync(process.env.SYNTHV_AGENT_LUA54 || "lua5.4", ["-"], {
    encoding: "utf8",
    env: { ...process.env, SYNTHV_AGENT_BRIDGE_DIR: directory },
    input: `
      local tick
      SV = {
        getHostInfo = function() return {} end,
        getMainEditor = function(self) return self end,
        getArrangement = function(self) return self end,
        getSelection = function() return nil end,
        setTimeout = function(_, _, callback) tick = callback end,
        print = function() end
      }
      dofile("synthv/SynthVAgentBridge.lua")
      main()
      local prefix = os.getenv("SYNTHV_AGENT_BRIDGE_DIR") .. "/synthv-agent-bridge."
      local file = assert(io.open(prefix .. "request.json", "w"))
      file:write('{"v":3,"id":"test-request","t":"test-trace","b":"__SYNTHV_AGENT_EXECUTOR_BUILD_ID__","a":"add_track","p":{"_expectedSessionToken":"older-session"}}')
      file:close()
      tick()
      local response = assert(io.open(prefix .. "response.json", "r"))
      print(response:read("*a"))
      response:close()
    `,
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    return t.skip("Lua 5.4 unavailable");
  }
  assert.equal(result.status, 0, result.stderr);
  const response = JSON.parse(result.stdout);
  assert.equal(response.e.code, "SYNTHV_SESSION_CHANGED");
  assert.equal(response.e.details.undoRequired, false);
});

test("allowing only disabled writes never advertises project write access", async (t) => {
  const f = await fixture(t, 1500, { actions: ["list_tracks", "clone_track"] });
  const status = await f.call("sv_status", {});
  assert.equal((status.access as Json).writesAllowed, false);
  assert.equal((status.coherence as Json).writesAllowed, false);
});

test("local permissions bind destinations, limit concurrent commands and allow preview with no budget", async (t) => {
  const f = await fixture(t, 2000, {
    actions: ["list_tracks", "set_track_mixer"],
    maxWrites: 1,
    writeTargets: [{ trackIndex: 1 }],
  });
  assert.equal(code(await f.add()), "ACCESS_DENIED");
  assert.equal(
    code(
      await f.call("sv_ui", {
        action: "host_clipboard",
        args: { operation: "read" },
      }),
    ),
    "ACCESS_DENIED",
  );
  assert.equal(
    code(await f.call("sv_status", { operation: "reload" })),
    "ACCESS_DENIED",
  );
  const reading = f.query();
  await f.reply(await f.claim(), {
    tracks: [...tracks.tracks, { trackIndex: 2, trackFingerprint: "other" }],
  });
  const result = (await reading).tracks as Json[];
  const id = result[0]!.contextId;
  const summary = await f.call("sv_describe", { contextId: id });
  assert.equal((summary.context as Json).trackIndex, 1);
  assert.doesNotMatch(JSON.stringify(summary), /private-fingerprint/);
  const command = (contextId = id, preview = false) =>
    f.call("sv_command", {
      action: "set_track_mixer",
      args: { muted: true },
      contextId,
      preview,
    });
  assert.equal(code(await command(result[1]!.contextId)), "ACCESS_DENIED");
  const noop = command();
  await f.reply(await f.claim(), {
    changedCount: 0,
    verified: true,
    undoRecordCount: 0,
  });
  assert.equal((await noop).outcome, "alreadySatisfied");
  const busy = command();
  const req = await f.claim();
  assert.equal(code(await command()), "ACCESS_DENIED");
  await f.reply(req, changed);
  assert.equal((await busy).outcome, "changed");
  assert.equal(code(await command()), "ACCESS_DENIED");
  const status = await f.call("sv_status", {});
  assert.equal((status.access as Json).remainingWrites, 0);
  assert.equal((status.coherence as Json).writesAllowed, false);
  const plan = command(id, true);
  const preview = await f.claim();
  assert.equal(preview.payload._preview, true);
  await f.reply(preview, {
    preview: true,
    wouldChange: true,
    undoRecordCount: 0,
  });
  assert.equal((await plan).outcome, "preview");
});

test("stopWrites cancels a queued command and leaves the read channel available", async (t) => {
  const f = await fixture(t);
  const read = f.query();
  const first = await f.claim();
  const queued = f.add();
  await delay(35);
  const stopped = await f.call("sv_status", { operation: "stopWrites" });
  assert.equal((stopped.access as Json).stopped, true);
  const rejected = await queued;
  assert.equal(code(rejected), "BRIDGE_CANCELLED");
  await f.reply(first, tracks);
  assert.ok((await read).tracks);
  assert.equal(code(await f.add()), "ACCESS_DENIED");
  await assert.rejects(fs.access(f.paths.requestFile), { code: "ENOENT" });
});

test("local configuration cannot silently broaden access or follow a different session", async (t) => {
  assert.throws(
    () => loadConfig({ SYNTHV_AGENT_BRIDGE_POLICY: '{"maxWrite":1}' }),
    /POLICY/,
  );
  const f = await fixture(t, 1500, { maxWrites: 3 });
  await f.call("sv_status", {});
  await f.status("B");
  assert.equal(code(await f.add()), "SYNTHV_SESSION_CHANGED");
  assert.equal(code(await f.add()), "ACCESS_DENIED");
  await assert.rejects(fs.access(f.paths.requestFile), { code: "ENOENT" });
});

test("write duration expires without a round trip to the editor", async (t) => {
  const f = await fixture(t, 1500, { writeDurationMs: 15 });
  await delay(25);
  assert.equal(code(await f.add()), "ACCESS_DENIED");
  await assert.rejects(fs.access(f.paths.requestFile), { code: "ENOENT" });
});

test("waiting for selection releases the writer and observes a completed drag", async (t) => {
  const f = await fixture(t);
  const wait = f.call("sv_ui", {
    action: "get_selection",
    args: {
      summary: true,
      sinceRevision: 7,
      waitMs: 1000,
    },
  });
  const response = { selectionChanged: false, selectionRevision: 7 };
  const start = await f.claim();
  assert.equal(start.action, "get_selection");
  assert.equal(start.payload.waitMs, undefined);
  await f.reply(start, { ...response, pianoRollHasUnfinishedEdits: true });
  const command = f.add();
  const next = await f.claim();
  assert.equal(next.action, "add_track");
  await f.reply(next, changed);
  assert.equal((await command).outcome, "changed");
  const poll = await f.claim();
  assert.equal(poll.action, "get_selection");
  await f.reply(poll, { ...response, pianoRollHasUnfinishedEdits: false });
  assert.equal((await wait).waitTimedOut, false);
});

test("mismatched executor permits only an explicit session-pinned reload and checks the new heartbeat", async (t) => {
  const f = await fixture(t);
  const old = { bridgeVersion: "0.8.3", executorBuildId: "sv3-lua-0.8.3-old" };
  await f.status("A", old);
  const bridge = await f.call("sv_status", {});
  assert.equal(bridge.readyForHostReads, false);
  assert.equal(bridge.readyForWrites, false);
  assert.equal(bridge.readyForOfflineAnalysis, true);
  assert.deepEqual((bridge.connection as Json).mismatches, ["executor"]);
  assert.equal((bridge.connection as Json).canReload, true);
  const blocked = await f.query();
  assert.equal(code(blocked), "BUILD_MISMATCH");
  assert.equal((blocked.recovery as Json).tool, "sv_status");
  assert.equal(code(await f.add()), "BUILD_MISMATCH");
  await fs.access(f.paths.requestFile).then(
    () => assert.fail("unexpected IPC"),
    () => {},
  );
  const reload = f.call("sv_status", { operation: "reload" });
  const request = await f.claim();
  assert.equal(request.action, "reload_bridge");
  assert.equal(request.expectedSessionToken, "A");
  assert.equal(request.expectedExecutorBuildId, old.executorBuildId);
  await publish(f.paths.responseFile, {
    v: 3,
    id: request.requestId,
    t: request.traceId,
    b: old.executorBuildId,
    r: { reloading: true, ...old },
  });
  await fs.rm(f.paths.processingFile, { force: true });
  await f.status("B");
  const receipt = await reload;
  assert.equal(receipt.reloadVerified, true);
  assert.equal(receipt.readyForHostReads, true);
  assert.equal(receipt.readyForWrites, true);
  assert.equal(receipt.cachesCleared, true);
});

test("a new token alone never certifies a reload", async (t) => {
  const f = await fixture(t);
  const reload = f.call("sv_status", { operation: "reload" });
  await f.reply(await f.claim(), {
    reloading: true,
    executorBuildId: EXECUTOR_BUILD_ID,
  });
  await f.status("B", { executorBuildId: "old" });
  const result = await reload;
  assert.equal(result.reloadVerified, false);
  assert.equal(result.readyForWrites, false);
  assert.equal(result.requiredAction, "rescan_and_start_matching_bridge");
});

test("readiness waits only on heartbeats, distinguishes busy, stale, stopped and policy blocks", async (t) => {
  const f = await fixture(t);
  await f.status("A", { state: "error", message: "PROJECT_UNAVAILABLE" });
  const transition = await f.call("sv_status", {});
  assert.equal(transition.readyForWrites, false);
  assert.equal(transition.readyForHostReads, false);
  assert.equal(
    (transition.connection as Json).nextAction,
    "wait_for_project_then_recheck",
  );
  await f.status("A", { state: "stopped" });
  assert.equal(
    ((await f.call("sv_status", {})).connection as Json).state,
    "stopped",
  );
  await f.status("A", { updatedAtEpochMs: Date.now() - 3600000 });
  const stale = await f.call("sv_status", {});
  assert.equal((stale.connection as Json).state, "stale");
  assert.equal(stale.readyForHostReads, false);
  await f.status("A");
  await fs.writeFile(f.paths.processingFile, "busy");
  const busy = await f.call("sv_status", {});
  assert.equal((busy.connection as Json).channel, "claimed");
  assert.equal(busy.readyForWrites, false);
  const next = f.call("sv_status", { waitForReadyMs: 2000 });
  await delay(50);
  await fs.unlink(f.paths.processingFile);
  assert.equal((await next).readyForHostReads, true);
  await f.call("sv_status", { operation: "stopWrites" });
  const stopped = await f.call("sv_status", {});
  assert.equal(stopped.readyForHostReads, true);
  assert.equal(stopped.readyForWrites, false);
  assert.equal(
    code(await f.call("sv_status", { operation: "reload", waitForReadyMs: 1 })),
    "INVALID_ARGUMENT",
  );
  await assert.rejects(fs.access(f.paths.requestFile));
});

test("ping refuses a response from a different project or session than the heartbeat", async (t) => {
  const f = await fixture(t);
  for (const mismatch of [{ sessionToken: "B" }, { projectFile: "copy" }]) {
    const ping = f.call("sv_status", { operation: "ping" });
    await f.reply(await f.claim(), {
      sessionToken: "A",
      projectFile: "private-project",
      ...mismatch,
    });
    assert.equal(code(await ping), "SYNTHV_SESSION_CHANGED");
  }
});

test("offline-only policy never advertises project reads", async (t) => {
  const f = await fixture(t, 10000, { actions: ["analyze_vocal_acoustics"] });
  const result = await f.call("sv_status", {});
  assert.equal(result.readyForHostReads, false);
  assert.equal(result.readyForWrites, false);
  assert.equal(result.readyForOfflineAnalysis, true);
});

test("a tuning checkpoint survives host loss without inferring a write or disclosing host payloads", async (t) => {
  const f = await fixture(t);
  const traceId = "tr_1234567812345678";
  const checkpoint = "automation.4.add.before";
  const action = "apply_group_tuning";
  const updatedAtEpochMs = Date.now();
  const marker = {
    schemaVersion: 1,
    sessionToken: "private-session",
    executorBuildId: EXECUTOR_BUILD_ID,
    action,
    traceId,
    checkpoint,
    updatedAtEpochMs,
    extra: "private-project",
  };
  const file = path.join(
    f.paths.directory,
    "synthv-agent-bridge.crash-breadcrumb.json",
  );
  await publish(file, marker);
  await fs.rm(f.paths.statusFile);
  const read = (trace?: string) =>
    f.call("sv_status", { operation: "diagnostics", traceId: trace });
  const report = await read(traceId);
  assert.deepEqual(report.lastHostBoundary, {
    action,
    traceId,
    checkpoint,
    updatedAtEpochMs,
    outcome: "unknown",
  });
  assert.equal(report.receipt, undefined);
  assert.doesNotMatch(
    JSON.stringify(report),
    /private-session|private-project/,
  );
  assert.equal((await read("tr_0000000000000000")).lastHostBoundary, undefined);
  await f.status("B");
  assert.deepEqual((await read()).lastHostBoundary, report.lastHostBoundary);
  for (const bad of [
    { checkpoint: "private-project" },
    { executorBuildId: "unknown" },
    { traceId: "secret" },
  ]) {
    await publish(file, { ...marker, ...bad });
    assert.equal((await read()).lastHostBoundary, undefined);
  }
  await assert.rejects(fs.access(f.paths.requestFile));
});
