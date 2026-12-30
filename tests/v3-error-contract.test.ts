import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../src/config.js";
import { BridgeError, BridgeRemoteError, toPublicError } from "../src/errors.js";
import { createServer } from "../src/server.js";
import { failedOutcome } from "../src/v3-command-kernel.js";
import { projectQueryResult } from "../src/v3-query-projector.js";

test("action routing errors are actionable without an executor", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sv-routing-"));
  const server = createServer(loadConfig({}, directory));
  const client = new Client({ name: "routing", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  await Promise.all([client.connect(a), server.connect(b)]);
  for (const [name, action, tool] of [
    ["sv_command", "list_tracks", "sv_query"],
    ["sv_query", "edit_notes", "sv_command"],
    ["sv_command", "get_selection", "sv_ui"],
    ["sv_ui", "list_tracks", "sv_query"],
    ["sv_query", "get_selection", "sv_ui"],
    ["sv_ui", "edit_notes", "sv_command"],
    ["sv_describe", "ng_PRIVATE"],
    ["sv_command", "ng_PRIVATE"],
    ["sv_query", "ng_PRIVATE"],
    ["sv_ui", "ng_PRIVATE"],
    ["sv_command", "constructor"],
  ] as const) {
    const result = await client.callTool({ name, arguments: { action } });
    assert.equal(result.isError, true);
    const text = (result.content as { text: string }[])[0]!.text;
    assert.doesNotMatch(text, /PRIVATE/);
    const failure = JSON.parse(text);
    assert.equal(failure.error.code, tool ? "INVALID_ACTION" : "UNKNOWN_ACTION");
    assert.equal(failure.phase, "preflighted");
    assert.equal(failure.wrote, false);
    assert.equal(failure.undoRequired, false);
    assert.match(failure.traceId, /^tr_/);
    if (tool) {
      assert.equal(failure.error.details.tool, tool);
      assert.equal(failure.error.details.action, action);
      assert.ok(failure.error.message.includes(tool));
    }
  }
  const files = await readdir(directory);
  assert.deepEqual(
    files.filter((file) => /\.(?:request|processing)\./u.test(file)),
    [],
  );
});

function project(noteFields: string[]) {
  const note = {
    noteIndex: 1,
    lyrics: "PRIVATE",
    onset: 4,
    guardToken: "ng_PRIVATE",
    PRIVATE: "PRIVATE",
  };
  return projectQueryResult(
    "get_track_notes",
    { groups: [{ notes: [note] }] },
    {
      noteFields,
      fields: ["groups"],
      dense: "always",
      debug: false,
      explicitlyScoped: true,
    },
  ).publicProjection;
}

test("unknown note fields expose only public column names", () => {
  assert.throws(() => project(["ng_PRIVATE", "PRIVATE"]), (error) => {
    const failure = failedOutcome(error, "preflighted");
    assert.doesNotMatch(JSON.stringify(failure), /PRIVATE|guardToken/);
    const projected = failure.error as {
      code: string;
      details: { availableNoteFields: string[] };
    };
    assert.equal(projected.code, "INVALID_ARGUMENT");
    assert.deepEqual(projected.details.availableNoteFields, ["noteIndex", "lyrics", "onset"]);
    return true;
  });
});

test("partial note projection warns across dense and top-level field filtering", () => {
  const result = project(["onset", "onnset", "ng_PRIVATE", "guardToken"]);
  assert.match(String(result.projectionWarning), /noteFields/);
  assert.deepEqual(result.unmatchedNoteFieldIndices, [2, 3, 4]);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|guardToken/);
  assert.deepEqual(result.groups, [
    { noteFormat: "rows", notes: { columns: ["noteIndex", "onset"], rows: [[1, 4]] } },
  ]);
});

test("public errors omit untrusted exception text and keep SDK issue paths", () => {
  const secret = "PRIVATE";
  assert.equal(failedOutcome(new Error(secret), "verified").phase, "resolved");
  for (const message of ["/tmp/PRIVATE", "C:\\Users\\PRIVATE", "歌词PRIVATE", "ng_PRIVATE", "at run (PRIVATE:1:2)"]) {
    for (const error of [
      message,
      new Error(message),
      new BridgeRemoteError("HOST_ERROR", message),
      new BridgeError(message, "INVALID_ARGUMENT", {
        cause: secret, path: message, stack: message, diagnostics: { message },
        issues: [{ code: "invalid_type", path: ["notes", 0, "lyrics"], message }],
      }),
    ]) {
      assert.doesNotMatch(JSON.stringify(toPublicError(error)), /PRIVATE/);
      assert.doesNotMatch(JSON.stringify(failedOutcome(error, "preflighted")), /PRIVATE/);
    }
  }
  const issue = {
    code: "invalid_type",
    path: ["notes", 0, "lyrics"],
    message: "Invalid input: expected string, received undefined",
  };
  const details = { action: "edit_notes", issues: [issue] };
  const safe = toPublicError(
    new BridgeError("Invalid arguments for edit_notes", "INVALID_ARGUMENT", details),
  );
  assert.deepEqual(safe.details, details);
});
