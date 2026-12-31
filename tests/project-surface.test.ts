import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { SessionAccess, type AccessPolicy } from "../src/access-policy.js";
import type { ActionDefinition } from "../src/action-registry.js";
import { connectionHealth } from "../src/connection-health.js";
import { BridgeError } from "../src/errors.js";
import { GuardTokenStore } from "../src/guard-token-store.js";
import { commandPolicyFor } from "../src/v3-command-policy.js";
import { registerV3Facade } from "../src/v3-facade.js";

const commands = [
  "open_project",
  "new_project",
  "save_project",
  "save_project_as",
  "close_project",
  "create_trial_project",
];
const queries = ["get_project_state", "wait_project_ready"];

// Register only in-memory handlers. No host, filesystem or native driver.
async function fixture(t: TestContext, policy?: AccessPolicy) {
  const calls: string[] = [];
  const host = {
    session: "first",
    run: async (_action: string, _signal: AbortSignal): Promise<unknown> => ({
      outcome: "changed",
      verified: true,
      undoRecords: 0,
    }),
  };
  const definitions = new Map<string, ActionDefinition>();
  for (const action of [...commands, ...queries, "list_tracks"]) {
    definitions.set(action, {
      title: action,
      description: action,
      annotations: { readOnlyHint: !commands.includes(action) },
      inputSchema: z.strictObject({}),
      async invoke(_args, options) {
        if (action === "list_tracks")
          return { tracks: [{ trackIndex: 1, trackFingerprint: "track" }] };
        assert.ok(options);
        calls.push(action);
        if (options.preview && commands.includes(action))
          return { preview: true, wouldChange: true, undoRecords: 0 };
        return host.run(action, options.signal);
      },
    });
  }
  const guards = new GuardTokenStore();
  const access = new SessionAccess(definitions, policy);
  const server = new McpServer({ name: "mock", version: "1" });
  registerV3Facade(
    server.registerTool.bind(server),
    definitions,
    guards,
    access,
    async () => host.session,
  );
  const client = new Client({ name: "mock", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await Promise.all([client.connect(a), server.connect(b)]);
  async function call(
    name: string,
    input: Record<string, unknown>,
    error = false,
  ) {
    const result = await client.callTool({ name, arguments: input });
    const text = (result.content as { text: string }[])[0]!.text;
    assert.equal(result.isError === true, error, text);
    return JSON.parse(text);
  }
  async function target() {
    const page = await call("sv_query", {
      action: "list_tracks",
      contextMode: "writeIntent",
    });
    const contextId = page.tracks[0].contextId;
    assert.ok(contextId);
    const binding = {
      kind: "note",
      trackIndex: 1,
      groupUuid: "g",
      noteIndex: 1,
    } as const;
    const guard = guards.issue("fingerprint", binding);
    return async () => {
      const stale = await call("sv_describe", { contextId }, true);
      assert.equal(stale.error.code, "UNKNOWN_CONTEXT");
      assert.throws(() => guards.resolve(guard, binding), {
        code: "UNKNOWN_GUARD_TOKEN",
      });
    };
  }
  return { call, calls, host, access, target };
}

test("project commands are single native calls outside transactions and Undo", async (t) => {
  const { call, calls, target } = await fixture(t);
  for (const action of commands) {
    const policy = commandPolicyFor(action);
    assert.equal(policy.postconditionStrategy, "projectReadback");
    assert.equal(policy.transactionEligibility, "notEligible");
    const [item] = (await call("sv_describe", { action })).actions;
    assert.equal(item.undoRecords, 0);
    assert.equal(item.automaticReplay, false);
    const revoked = await target();
    const result = await call("sv_command", { action });
    assert.equal(result.verified, true);
    assert.equal(result.undoRecords, 0);
    await revoked();
  }
  assert.deepEqual(calls, commands);
});

test("project state reads cross sessions without creating Contexts or offline access", async (t) => {
  const { call, host, target } = await fixture(t);
  for (const action of queries) {
    const revoked = await target();
    host.run = async () => {
      host.session += "x";
      return { ready: true, trackIndex: 1, trackFingerprint: "synthetic" };
    };
    const result = await call("sv_query", {
      action,
      contextMode: "writeIntent",
    });
    assert.equal(result.ready, true);
    assert.equal(result.sessionReset.cachesCleared, true);
    assert.equal(result.contextId, undefined);
    await revoked();
  }
  const { access } = await fixture(t, { actions: queries });
  const health = connectionHealth({}, { state: "absent" }, access, true, true);
  assert.equal(health.readyForHostReads, true);
  assert.equal(health.readyForOfflineAnalysis, false);
});

test("ambiguous project failure revokes old targets and spends once without receipt replay", async (t) => {
  const { call, calls, host, target, access } = await fixture(t, {
    maxWrites: 1,
  });
  const revoked = await target();
  host.run = async () => {
    throw new BridgeError("private", "PROJECT_DIALOG_PENDING", {
      triggered: true,
      outcomeUnknown: true,
      failurePhase: "projectReadback",
      title: "private",
    });
  };
  const result = await call("sv_command", { action: "close_project" }, true);
  assert.equal(result.wrote, null);
  assert.equal(result.undoRequired, false);
  assert.equal(result.error.details.triggered, true);
  assert.deepEqual(result.recovery, {
    tool: "sv_query",
    arguments: { action: "get_project_state" },
  });
  assert.doesNotMatch(JSON.stringify(result), /private|receipt/);
  assert.equal(access.describe().remainingWrites, 0);
  assert.deepEqual(calls, ["close_project"]);
  await revoked();
});

test("lifecycle ACL, previews, budget and stopWrites apply before dispatch", async (t) => {
  const action = "new_project";
  const { call, calls, access } = await fixture(t, {
    actions: [action],
    maxWrites: 1,
  });
  for (const denied of ["open_project", "get_project_state"]) {
    const result = await call(
      queries.includes(denied) ? "sv_query" : "sv_command",
      { action: denied, args: { typo: 1 } },
      true,
    );
    assert.equal(result.error.code, "ACCESS_DENIED");
  }
  assert.equal(
    (await call("sv_command", { action, expectedEffect: "mustChange" }, true))
      .error.code,
    "UNSUPPORTED_HOST_CAPABILITY",
  );
  assert.equal(
    (await call("sv_command", { action, preview: true })).preview,
    true,
  );
  assert.equal(access.describe().remainingWrites, 1);
  await call("sv_command", { action });
  assert.equal(
    (await call("sv_command", { action }, true)).error.code,
    "ACCESS_DENIED",
  );
  assert.deepEqual(calls, [action, action]);
  const stopped = await fixture(t);
  await stopped.call("sv_status", { operation: "stopWrites" });
  assert.equal(
    (await stopped.call("sv_command", { action }, true)).error.code,
    "ACCESS_DENIED",
  );
  assert.deepEqual(stopped.calls, []);
});

test("unverified project reply refreshes a changed session and cannot refund or replay", async (t) => {
  const { call, host, calls, access, target } = await fixture(t, {
    maxWrites: 2,
  });
  const revoked = await target();
  host.run = async () => {
    host.session = "next";
    return { outcome: "changed" };
  };
  const result = await call("sv_command", { action: "open_project" }, true);
  assert.equal(result.phase, "projectReadback");
  assert.equal(result.wrote, null);
  assert.equal(access.describe().remainingWrites, 1);
  assert.equal(access.describe().stopped, true);
  await revoked();
  assert.deepEqual(calls, ["open_project"]);
});

test(
  "stopWrites aborts an in-flight native command and leaves reads available",
  { timeout: 5000 },
  async (t) => {
    const { host, call, calls } = await fixture(t);
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    host.run = async (action, signal) => {
      if (action === "get_project_state") return { ready: true };
      started();
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      throw new BridgeError("Cancelled", "BRIDGE_CANCELLED", {
        triggered: true,
      });
    };
    const pending = call("sv_command", { action: "save_project" }, true);
    await ready;
    await call("sv_status", { operation: "stopWrites" });
    assert.equal((await pending).retry, "inspect_project_state");
    assert.equal(
      (await call("sv_query", { action: "get_project_state" })).ready,
      true,
    );
    assert.deepEqual(calls, ["save_project", "get_project_state"]);
  },
);
