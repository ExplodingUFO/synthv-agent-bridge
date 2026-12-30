import { expandContext } from "../src/context-expansion.js";
import { addNestedContexts } from "../src/context-capture.js";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { EXECUTOR_BUILD_ID } from "../src/build-info.js";
import { compactAutomationGuard } from "../src/compact-results.js";
import { loadConfig } from "../src/config.js";
import { GuardTokenStore } from "../src/guard-token-store.js";
import { FileIpcClient } from "../src/ipc/file-ipc-client.js";
import { createServer } from "../src/server.js";
import { V3ContextStore } from "../src/v3-context-store.js";

type Args = Record<string, unknown>;
const group = { trackIndex: 1, groupIndex: 2, groupUuid: "private-group" };
const curve = { ...group, parameter: "tension", fingerprint: "private-curve" };

test("two identical compact reads can be transferred to Contexts in either order", () => {
  const tokens = new GuardTokenStore();
  const contexts = new V3ContextStore();
  const compact = () => compactAutomationGuard(curve, tokens) as Args;
  const first = compact();
  const second = compact();
  for (const root of [second, first]) {
    addNestedContexts("get_automation", root, contexts, tokens, "writeIntent");
    assert.doesNotMatch(JSON.stringify(root), /guardToken|private-/u);
    assert.equal(
      contexts
        .resolve(root.contextId as string)
        .automationFingerprints.get("tension"),
      curve.fingerprint,
    );
  }
});

test("a sample read binds the exact positions and parameter", () => {
  const contexts = new V3ContextStore();
  const root: Args = {
    ...curve,
    samples: [{ position: 0 }, { position: 100 }],
  };
  addNestedContexts("sample_automation", root, contexts, new GuardTokenStore());
  const update = (position: number) =>
    expandContext(
      "set_automation_points",
      { parameter: curve.parameter, points: [{ position, value: 0.1 }] },
      root.contextId as string,
      contexts,
    );
  assert.equal(update(0).expectedFingerprint, curve.fingerprint);
  assert.equal(update(100).expectedFingerprint, curve.fingerprint);
  assert.throws(() => update(50), { code: "CONTEXT_SCOPE_MISMATCH" });
});

test("destructive commands require a guard and still accept explicit guarded requests", () => {
  const contexts = new V3ContextStore();
  for (const [action, target, guard] of [
    ["delete_track", { trackIndex: 2 }, "trackFingerprint"],
    ["update_track", { trackIndex: 2, name: "Test" }, "trackFingerprint"],
    ["delete_group_reference", group, "referenceFingerprint"],
    ["delete_note_group", { libraryIndex: 3 }, "expectedFingerprint"],
    ["set_time_axis", { removeTempoPositions: [1] }, "expectedFingerprint"],
    [
      "clear_automation",
      { ...group, parameter: "tension" },
      "expectedFingerprint",
    ],
    [
      "simplify_automation",
      { ...group, parameter: "tension" },
      "expectedFingerprint",
    ],
    [
      "set_automation_points",
      { ...group, parameter: "tension" },
      "expectedFingerprint",
    ],
  ] as const) {
    assert.throws(
      () => expandContext(action, target, undefined, contexts),
      { code: "INVALID_ARGUMENT" },
      action,
    );
    const guarded = { ...target, [guard]: "fresh" };
    assert.deepEqual(
      expandContext(action, guarded, undefined, contexts),
      guarded,
    );
  }
});

test("public MCP keeps typed endpoints and shared ownership through action parsing", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sv-guard-scope-"));
  const config = loadConfig({}, directory);
  await writeFile(
    config.paths.statusFile,
    JSON.stringify({
      protocolVersion: 3,
      state: "running",
      updatedAtEpochMs: Date.now(),
      bridgeVersion: "test",
      executorBuildId: EXECUTOR_BUILD_ID,
      host: {},
      projectFile: "",
      ipcDirectory: directory,
      sessionToken: "test-session",
    }),
  );
  const writes: Args[] = [];
  t.mock.method(
    FileIpcClient.prototype,
    "send",
    async (action: string, args: Args) => {
      switch (action) {
        case "list_tracks":
          return {
            tracks: [
              {
                trackIndex: 2,
                mainGroupUuid: "private-main",
                fingerprint: "private-track",
              },
            ],
          };
        case "get_group_voice":
          return args.trackIndex === 2
            ? {
                trackIndex: 2,
                groupIndex: 3,
                groupUuid: "private-target",
                referenceFingerprint: "private-dest",
              }
            : { ...group, referenceFingerprint: "private-reference" };
        case "list_note_groups":
          return {
            groups: [
              {
                libraryIndex: 3,
                groupUuid: group.groupUuid,
                fingerprint: "private-library",
                referenceCount: 2,
              },
            ],
          };
        case "get_automation":
          return {
            ...curve,
            returnedRange: { beginPosition: 10, endPosition: 50 },
          };
        default:
          writes.push(args);
          return { changedCount: 1, verified: true, undoRecordCount: 1 };
      }
    },
  );
  const [clientPort, serverPort] = InMemoryTransport.createLinkedPair();
  const server = createServer(config);
  const client = new Client({ name: "guard-scope-test", version: "1" });
  t.after(async () => {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  await Promise.all([server.connect(serverPort), client.connect(clientPort)]);
  const call = async (name: string, input: Args, error = false) => {
    const result = await client.callTool({ name, arguments: input });
    const data = (result.content as { text: string }[])[0]!.text;
    assert.equal(result.isError === true, error, data);
    assert.doesNotMatch(data, /private-/u);
    return JSON.parse(data);
  };
  const query = (
    action: string,
    args: Args = {},
    contextMode = "writeIntent",
  ) => call("sv_query", { action, args, contextMode });
  const track = (await query("list_tracks")).tracks[0].contextId;
  const ref = (await query("get_group_voice", group)).contextId;
  const dest = (
    await query("get_group_voice", { trackIndex: 2, groupIndex: 3 })
  ).contextId;
  const readonlyRef = (await query("get_group_voice", group, "readOnly"))
    .contextId;
  const library = (await query("list_note_groups")).groups[0].contextId;
  const automation = (
    await query("get_automation", {
      ...group,
      parameter: "tension",
      rangeBegin: 10,
      rangeEnd: 50,
    })
  ).contextId;
  const roles = {
    sourceContextId: ref,
    destinationContextId: track,
    cloneIntent: "linked",
  };
  const change = {
    parameter: "tension",
    points: [{ position: 30, value: 0.2 }],
  };
  for (const [action, contextId, args] of [
    ["delete_track", undefined, { trackIndex: 2 }],
    ["delete_group_reference", automation, {}],
    ["delete_note_group", library, {}],
    ["delete_note_group", library, { sharedGroupPolicy: "reject" }],
    ["delete_note_group", library, { sharedGroupPolicy: "allowAllReferences" }],
    [
      "delete_note_group",
      library,
      { expectedReferenceCount: 1, sharedGroupPolicy: "allowAllReferences" },
    ],
    [
      "clone_group_reference",
      undefined,
      { ...roles, sourceContextId: readonlyRef },
    ],
    [
      "clone_group_reference",
      undefined,
      { ...roles, sourceContextId: automation },
    ],
    [
      "clone_group_reference",
      undefined,
      { ...roles, destinationContextId: ref },
    ],
    ["clone_group_reference", undefined, { ...roles, targetTrackIndex: 9 }],
    ["clear_automation", automation, { parameter: "tension" }],
    [
      "clear_automation",
      automation,
      { parameter: "loudness", expectedFingerprint: "some-other-guard" },
    ],
    [
      "simplify_automation",
      automation,
      { parameter: "tension", beginPosition: 9, endPosition: 50 },
    ],
    ["set_automation_points", automation, { ...change, parameter: "loudness" }],
    ["set_automation_points", automation, { ...change, clearMode: "all" }],
    [
      "set_automation_points",
      automation,
      { ...change, interpolationMethod: "linear" },
    ],
    [
      "set_automation_points",
      automation,
      { ...change, points: [{ position: 51, value: 0 }] },
    ],
    [
      "apply_group_tuning",
      automation,
      { summary: "edit", automations: [change, change] },
    ],
    [
      "apply_group_tuning",
      automation,
      { summary: "edit", automations: [{ ...change, parameter: "air" }] },
    ],
  ] as const) {
    await call("sv_command", { action, args, contextId }, true);
    assert.equal(writes.length, 0, action);
  }
  const send = async (action: string, args: Args, contextId?: string) => {
    await call("sv_command", { action, args, contextId });
    const payload = writes.pop()!;
    assert.doesNotMatch(JSON.stringify(payload), /ctx_|[cC]ontextId/u);
    return payload;
  };
  const linked = await send("clone_group_reference", roles);
  assert.equal(linked.sourceReferenceFingerprint, "private-reference");
  assert.equal(linked.targetTrackFingerprint, "private-track");
  assert.equal(linked.sourceGroupUuid, group.groupUuid);
  const voice = await send("copy_group_voice", {
    sourceContextId: ref,
    destinationContextId: dest,
  });
  assert.equal(voice.sourceGroupUuid, group.groupUuid);
  assert.equal(voice.sourceTrackIndex, 1);
  assert.equal(voice.groupUuid, "private-target");
  assert.equal(voice.referenceFingerprint, "private-dest");
  const added = await send("add_group_reference", {
    sourceContextId: library,
    destinationContextId: track,
  });
  assert.equal(added.targetFingerprint, "private-library");
  assert.equal(added.trackFingerprint, "private-track");
  const deleted = await send(
    "delete_note_group",
    {
      sharedGroupPolicy: "allowAllReferences",
      expectedReferenceCount: 2,
    },
    library,
  );
  assert.equal(deleted.sharedGroupPolicy, "allowAllReferences");
  assert.equal(deleted.expectedReferenceCount, 2);
  assert.equal(deleted.expectedFingerprint, "private-library");
  const cleared = await send(
    "clear_automation",
    {
      parameter: "tension",
      rangeBegin: 10,
      rangeEnd: 50,
    },
    automation,
  );
  assert.equal(cleared.expectedFingerprint, curve.fingerprint);
});
