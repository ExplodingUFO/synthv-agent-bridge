import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { EXECUTOR_BUILD_ID } from "../src/build-info.js";
import { commandPayload } from "../src/command-preview.js";
import { loadConfig } from "../src/config.js";
import { BridgeRemoteError } from "../src/errors.js";
import { FileIpcClient } from "../src/ipc/file-ipc-client.js";
import { createServer } from "../src/server.js";
import { SidebarStatusMonitor } from "../src/sidebar-status-monitor.js";
import { commandOutcome } from "../src/v3-command-kernel.js";

type Args = Record<string, unknown>;
const action = "apply_group_tuning";

test("fusion receipts retain every outside delta within 2 KB, without host guards", () => {
  for (const count of [1, 2, 6, 16, 32]) {
    const curveReports = Array.from({ length: count }, (_, i) => ({
      parameter: "vocalMode_" + "测".repeat(count === 32 ? 180 : 2) + i,
      maxOutsideDelta: (1 + i) * 1.2345678901234567e-212,
      afterCount: 10000,
      clampedCount: 20,
      maxInsideDelta: 0.125,
      maxError: 0.001,
      clampedPositions: Array.from({ length: 16 }, (_, n) => 1e12 + n),
      fingerprint: "private",
      groupUuid: "private",
      points: ["private"],
    }));
    const receipt = commandOutcome(action, {
      trackIndex: 1,
      groupIndex: 1,
      verified: true,
      undoRecordCount: 1,
      changedCount: count,
      automationChangedCount: count,
      voiceChanged: false,
      noteEditedCount: 0,
      pitchControlChangedCount: 0,
      curveReports,
      ...(count === 32 ? { verificationScope: "测".repeat(128) } : {}),
      warnings: ["测".repeat(250), "测".repeat(250), "测".repeat(250)],
    });
    const encoded = JSON.stringify(receipt);
    assert.ok(Buffer.byteLength(encoded) <= 2048, encoded);
    assert.doesNotMatch(encoded, /private|fingerprint|groupUuid|points/u);
    const rows = receipt.curveReports as Args[];
    assert.deepEqual(
      rows.map((r) => r.maxOutsideDelta),
      curveReports.map((r) => r.maxOutsideDelta),
    );
    if (count === 32) assert.equal(receipt.curveReportOrder, "preview");
    if (count <= 2)
      assert.deepEqual(
        rows[0]?.clampedPositions,
        curveReports[0]?.clampedPositions,
      );
  }
  assert.throws(
    () =>
      commandOutcome(action, {
        verified: true,
        undoRecordCount: 1,
        changedCount: 1,
        curveReports: [{ parameter: "tension", maxOutsideDelta: NaN }],
      }),
    {
      code: "BRIDGE_PROTOCOL_ERROR",
      details: { undoRequired: true, partialWritePossible: true },
    },
  );
});

test(
  "in-memory sv_query and sv_command drive isolated Lua fusion preview, guarded apply and stale rejection",
  { timeout: 15_000 },
  async (t) => {
    const lua = [process.env.SYNTHV_AGENT_LUA54, "lua54", "lua5.4", "lua"].find(
      (name) => name && spawnSync(name, ["-v"]).status === 0,
    );
    if (!lua) return t.skip("Lua interpreter unavailable");
    const dir = await mkdtemp(join(tmpdir(), "sv-fusion-public-"));
    const harness = await readFile("scripts/mock-synthv-smoke.lua", "utf8");
    const end = harness.indexOf("do\n    for legacyVersion=1,2 do");
    assert.ok(end > 0);
    const script = join(dir, "fusion.lua");
    await writeFile(
      script,
      harness.slice(0, end) +
        `
project.tracks[1].refs[1].group:addNote(makeNote())
for line in io.lines() do
    local action, payload = line:match("^(%w[%w_]+) (.+)$")
    local result = callRaw(action, payload)
    print((result:gsub("%s+$", "")))
    io.flush()
end
`,
    );
    const child = spawn(lua, [script], {
      env: {
        ...process.env,
        SYNTHV_AGENT_BRIDGE_DIR: dir,
        BRIDGE_SCRIPT: resolve("synthv/SynthVAgentBridge.lua"),
      },
    });
    const lines = createInterface({ input: child.stdout })[
      Symbol.asyncIterator
    ]();
    let diagnostics = "";
    child.stderr.on("data", (chunk) => {
      diagnostics += chunk;
    });
    const exited = new Promise<void>((done) =>
      child.once("close", () => done()),
    );
    t.after(async () => {
      child.stdin.end();
      await exited;
      await rm(dir, { recursive: true, force: true });
    });
    let sessionToken = "test-session";
    const sent: Args[] = [];
    t.mock.method(SidebarStatusMonitor.prototype, "start", () => {});
    t.mock.method(SidebarStatusMonitor.prototype, "stop", async () => {});
    t.mock.method(FileIpcClient.prototype, "getStatus", async () => ({
      connected: true,
      fresh: true,
      status: { executorBuildId: EXECUTOR_BUILD_ID, sessionToken },
    }));
    t.mock.method(
      FileIpcClient.prototype,
      "send",
      async (name: string, args: Args) => {
        const payload = commandPayload(args);
        if (name === action) sent.push(payload);
        child.stdin.write(name + " " + JSON.stringify(payload) + "\n");
        const next = await lines.next();
        assert.ok(!next.done, diagnostics);
        const response = JSON.parse(next.value);
        if (response.e) {
          const { code, message, details } = response.e;
          throw new BridgeRemoteError(code, message, details);
        }
        return response.r;
      },
    );
    const server = createServer(loadConfig({}, dir));
    const client = new Client({ name: "fusion-test", version: "1" });
    t.after(async () => {
      await client.close();
      await server.close();
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(a), server.connect(b)]);
    async function call(name: string, args: Args, code?: string) {
      const result = await client.callTool({ name, arguments: args });
      const data = (result.content as { text: string }[])[0]!.text;
      assert.equal(result.isError === true, !!code, data);
      if (name !== "sv_describe")
        assert.doesNotMatch(
          data,
          /"(?:fingerprint|groupUuid|guardToken|expectedFingerprint)":/u,
        );
      const value = JSON.parse(data);
      if (code) assert.equal(value.error.code, code, data);
      return value;
    }
    const read = (contextMode = "writeIntent") =>
      call("sv_query", {
        action: "get_phrase_context",
        contextMode,
        include: ["automation"],
        args: {
          trackIndex: 1,
          groupIndex: 1,
          startSeconds: 0.1,
          endSeconds: 0.4,
          automationParameters: ["tension", "breathiness"],
        },
      });
    const automations = ["tension", "breathiness"].map((parameter) => ({
      parameter,
      clearMode: "range",
      rangeBegin: 141120000,
      rangeEnd: 564480000,
      fusion: { mode: "add", fadeIn: 70560000, fadeOut: 70560000 },
      points: [{ position: 352800000, value: 0.25 }],
    }));
    const args = { summary: "test", automations };
    const schema = (await call("sv_describe", { action })).actions[0]
      .inputSchema;
    assert.ok(
      !schema.properties.automations.items.required.includes(
        "expectedFingerprint",
      ),
    );
    const raw = {
      ...args,
      trackIndex: 1,
      groupIndex: 1,
      automations: automations.map((row) => ({
        ...row,
        expectedFingerprint: "raw",
      })),
    };
    const readonly = (await read("readOnly")).contextId;
    const contextId = (await read()).contextId;
    assert.ok(readonly && contextId);
    for (const preview of [true, false]) {
      await call(
        "sv_command",
        { action, args: raw, preview },
        "CONTEXT_NOT_WRITE_CAPABLE",
      );
      await call(
        "sv_command",
        { action, args, preview, contextId: readonly },
        "CONTEXT_NOT_WRITE_CAPABLE",
      );
    }
    await call("sv_command", { action, args, contextId }, "INVALID_ARGUMENT");
    const plain = { ...automations[1], fusion: undefined };
    await call(
      "sv_command",
      {
        action,
        contextId,
        preview: true,
        args: { ...args, automations: [plain, automations[0]] },
      },
      "INVALID_ARGUMENT",
    );
    for (const override of [
      { rangeBegin: 0 },
      { parameter: "gender" },
      { expectedFingerprint: "stale" },
    ]) {
      await call(
        "sv_command",
        {
          action,
          contextId,
          preview: true,
          args: { ...args, automations: [{ ...automations[0], ...override }] },
        },
        "CONTEXT_SCOPE_MISMATCH",
      );
    }
    assert.equal(sent.length, 0);
    const preview = await call("sv_command", {
      action,
      args,
      contextId,
      preview: true,
    });
    assert.equal(preview.undoRecords, 0);
    assert.equal(preview.impact.curveReports.length, 2);
    assert.ok(preview.impact.fusionRevision);
    assert.equal(sent[0]?._preview, true);
    const apply = {
      action,
      args: { ...args, fusionRevision: preview.impact.fusionRevision },
      contextId: (await read()).contextId,
    };
    const result = await call("sv_command", apply);
    assert.equal(result.outcome, "changed");
    assert.equal(result.undoRecords, 1);
    assert.equal(result.automationChangedCount, 2);
    assert.deepEqual(
      result.curveReports.map((row: Args) => [
        row.parameter,
        row.maxOutsideDelta,
        row.maxInsideDelta,
      ]),
      [
        ["tension", 0, 0.25],
        ["breathiness", 0, 0.25],
      ],
    );
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 2048);
    assert.equal(sent[1]?._preview, undefined);
    await call("sv_command", apply, "STALE_AUTOMATION");
    await call(
      "sv_command",
      { ...apply, contextId: (await read()).contextId },
      "STALE_AUTOMATION",
    );
    // A fresh preview after a confirmed add must not silently add it again.
    const fresh = (await read()).contextId;
    const again = await call("sv_command", {
      action,
      args,
      contextId: fresh,
      preview: true,
    });
    assert.equal(again.wouldChange, false);
    assert.deepEqual(
      again.impact.curveReports.map((row: Args) => row.alreadyApplied),
      [true, true],
    );
    const duplicate = await call("sv_command", {
      action,
      contextId: fresh,
      args: { ...args, fusionRevision: again.impact.fusionRevision },
    });
    assert.equal(duplicate.outcome, "alreadySatisfied");
    assert.equal(duplicate.undoRecords, 0);
    assert.deepEqual(
      duplicate.curveReports.map((row: Args) => row.maxInsideDelta),
      [0, 0],
    );

    // Only a full curve read permits the Lua host to derive the range.
    const single = (scoped: boolean) =>
      call("sv_query", {
        action: "get_automation",
        contextMode: "writeIntent",
        args: {
          trackIndex: 1,
          groupIndex: 1,
          parameter: "tension",
          ...(scoped ? { rangeBegin: 141120000, rangeEnd: 564480000 } : {}),
        },
      });
    const noop = {
      summary: "noop",
      automations: [
        {
          parameter: "tension",
          clearMode: "range",
          fusion: { mode: "add", projectSeconds: { start: 0.1, end: 0.4 } },
          points: [{ position: 352800000, value: 0 }],
        },
      ],
    };
    await call(
      "sv_command",
      {
        action,
        args: noop,
        preview: true,
        contextId: (await single(true)).contextId,
      },
      "CONTEXT_SCOPE_MISMATCH",
    );
    const full = (await single(false)).contextId;
    const plan = await call("sv_command", {
      action,
      args: noop,
      contextId: full,
      preview: true,
    });
    assert.equal(plan.wouldChange, false);
    const once = {
      action,
      contextId: full,
      args: { ...noop, fusionRevision: plan.impact.fusionRevision },
    };
    const unchanged = await call("sv_command", once);
    assert.equal(unchanged.outcome, "alreadySatisfied");
    assert.equal(unchanged.undoRecords, 0);
    assert.equal(unchanged.curveReports[0].maxOutsideDelta, 0);
    await call("sv_command", once, "STALE_AUTOMATION");

    sessionToken = "changed";
    await call("sv_command", apply, "SYNTHV_SESSION_CHANGED");
    await call("sv_command", apply, "UNKNOWN_CONTEXT");
  },
);
