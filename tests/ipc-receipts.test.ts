import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { EXECUTOR_BUILD_ID } from "../src/build-info.js";
import { loadConfig, SERVER_NAME } from "../src/config.js";
import { FileIpcClient } from "../src/ipc/file-ipc-client.js";
import { IpcReceipts, lookupIpcReceipt } from "../src/ipc/receipts.js";
import { parseBridgeRequest, parseBridgeResponse } from "../src/protocol.js";

const token = "private-session";
const changed = { verified: true, changedCount: 1, undoRecordCount: 1 };
const id = () => randomBytes(12).toString("base64url");
const envelope = () => ({
  v: 3,
  id: id(),
  t: "tr_" + id(),
  b: EXECUTOR_BUILD_ID,
  a: "add_track",
  p: { _expectedSessionToken: token, name: "private-track" },
});

async function publish(file: string, value: unknown) {
  await fs.writeFile(file + ".new", JSON.stringify(value));
  await fs.rename(file + ".new", file);
}

async function fixture(t: TestContext) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "ipc-receipts-"));
  const env = {
    SYNTHV_AGENT_BRIDGE_DIR: directory,
    SYNTHV_AGENT_BRIDGE_TIMEOUT_MS: "1400",
    SYNTHV_AGENT_BRIDGE_POLL_MS: "5",
    SYNTHV_AGENT_BRIDGE_STATUS_STALE_MS: "60000",
  };
  const config = loadConfig(env);
  const { paths } = config;
  const prefix = path.join(directory, SERVER_NAME);
  const clients = new Set<Client>();
  t.after(async () => {
    await Promise.allSettled([...clients].map((client) => client.close()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const heartbeat = (
    sessionToken = token,
    executorBuildId: string = EXECUTOR_BUILD_ID,
  ) =>
    publish(paths.statusFile, {
      protocolVersion: 3,
      state: "running",
      updatedAtEpochMs: Date.now(),
      bridgeVersion: "test",
      executorBuildId,
      host: {},
      sessionToken,
      projectFile: "private-project",
      ipcDirectory: directory,
    });
  await heartbeat();

  async function connect() {
    const source = import.meta.url.endsWith(".ts");
    const cli = fileURLToPath(
      new URL(source ? "../src/cli.ts" : "../src/cli.js", import.meta.url),
    );
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: source ? ["--import", "tsx", cli] : [cli],
      env,
      stderr: "ignore",
    });
    const client = new Client({ name: "receipt-test", version: "1" });
    clients.add(client);
    await client.connect(transport);
    async function call(name: string, args: Record<string, unknown>) {
      const result = await client.callTool({ name, arguments: args });
      return JSON.parse((result.content as { text: string }[])[0]!.text);
    }
    return {
      pid: transport.pid,
      close: async () => {
        await client.close();
        clients.delete(client);
      },
      add: () =>
        call("sv_command", {
          action: "add_track",
          args: { name: "private-track" },
        }),
      receipt: async (traceId: string) =>
        (await call("sv_status", { operation: "receipt", traceId })).receipt,
    };
  }

  async function claim() {
    const deadline = Date.now() + 4000;
    for (;;) {
      try {
        await fs.rename(paths.requestFile, paths.processingFile);
        const { v, id, t, b } = JSON.parse(
          await fs.readFile(paths.processingFile, "utf8"),
        );
        return { v, id, t, b };
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code !== "ENOENT" ||
          Date.now() > deadline
        )
          throw error;
        await delay(5);
      }
    }
  }

  async function reply(response: unknown) {
    await publish(paths.responseFile, response);
    await fs.rm(paths.processingFile, { force: true });
  }

  return {
    directory,
    config,
    paths,
    connect,
    heartbeat,
    claim,
    reply,
    file: prefix + ".receipts.json",
    marker: prefix + ".response-failure.json",
    lookup: (trace: string) => lookupIpcReceipt(trace, directory, token),
  };
}

test("independent MCP processes archive a late partial write before reuse and recover after restart", async (t) => {
  const f = await fixture(t);
  const a = await f.connect();
  const b = await f.connect();
  assert.notEqual(a.pid, b.pid);
  const first = a.add();
  const request = await f.claim();
  assert.equal((await first).error.code, "BRIDGE_TIMEOUT");
  assert.equal((await b.receipt(request.t)).state, "claimed");
  await a.close();
  await f.reply({
    ...request,
    e: {
      code: "HOST_POSTCONDITION_FAILED",
      message: "private-error",
      details: {
        undoRequired: true,
        partialWritePossible: true,
        lyrics: "private-lyrics",
      },
    },
  });

  const next = b.add();
  const rejected = await f.claim();
  await assert.rejects(fs.access(f.paths.responseFile), { code: "ENOENT" });
  await f.reply({
    ...rejected,
    e: { code: "STALE_NOTE", message: "private-error" },
  });
  assert.equal((await next).error.code, "STALE_NOTE");
  const restarted = await f.connect();
  const partial = {
    action: "add_track",
    traceId: request.t,
    state: "completed",
    outcome: "partial",
    undoRequired: true,
  };
  assert.deepEqual(await restarted.receipt(request.t), partial);
  assert.deepEqual(await restarted.receipt(rejected.t), {
    action: "add_track",
    traceId: rejected.t,
    state: "completed",
    outcome: "failed",
    undoRequired: false,
  });
  await publish(f.paths.responseFile, { ...request, r: changed });
  const last = restarted.add();
  await f.reply({
    ...(await f.claim()),
    r: { ...changed, verificationScope: "private-scope" },
  });
  assert.equal((await last).outcome, "changed");
  assert.deepEqual(await b.receipt(request.t), partial);
  assert.doesNotMatch(
    await fs.readFile(f.file, "utf8"),
    /private|ipc-receipts-|contextId|fingerprint/iu,
  );
  // Both clients encounter a crashed lock owner before their next write.
  const dead = spawnSync(process.execPath, ["-e", ""]);
  assert.equal(dead.status, 0);
  await fs.mkdir(f.paths.lockFile);
  await fs.writeFile(path.join(f.paths.lockFile, `${dead.pid}.${id()}`), "");
  await fs.utimes(f.paths.lockFile, 1, 1);
  const competing = Promise.all([b.add(), restarted.add()]);
  const left = await f.claim();
  await f.reply({ ...left, r: changed });
  const right = await f.claim();
  await f.reply({ ...right, r: changed });
  for (const result of await competing) assert.equal(result.outcome, "changed");
  const reader = await f.connect();
  assert.equal((await reader.receipt(left.t)).outcome, "changed");
  assert.equal((await reader.receipt(right.t)).outcome, "changed");
  await f.heartbeat(token, "different-build");
  assert.equal((await restarted.receipt(request.t)).state, "notFound");
  await f.heartbeat("different-session");
  assert.equal((await b.receipt(request.t)).state, "notFound");
  await assert.rejects(fs.access(f.paths.requestFile), { code: "ENOENT" });
});

function barrier() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

for (const format of ["legacy file", "owner directory"]) {
  test(
    `delayed recovery of a dead ${format} cannot evict the next writer`,
    { timeout: 10000 },
    async (t) => {
      const f = await fixture(t);
      const { lockFile } = f.paths;
      const child = spawnSync(process.execPath, ["-e", ""]);
      assert.equal(child.status, 0);
      const victim =
        format === "legacy file"
          ? lockFile
          : path.join(lockFile, `${child.pid}.${id()}`);
      if (victim === lockFile) {
        await publish(lockFile, { pid: child.pid, requestId: id() });
      } else {
        await fs.mkdir(lockFile);
        await fs.writeFile(victim, "");
      }
      await fs.utimes(lockFile, 1, 1);

      // Suspend B exactly after it verified the dead owner, before unlink.
      const paused = barrier(),
        resume = barrier(),
        attempted = barrier();
      const unlink = fs.unlink;
      let delayed = false;
      const hook = t.mock.method(
        fs,
        "unlink",
        async (file: Parameters<typeof unlink>[0]) => {
          if (file !== victim || delayed) return unlink(file);
          delayed = true;
          paused.open();
          await resume.wait;
          try {
            await unlink(file);
          } finally {
            attempted.open();
          }
        },
      );
      syncBuiltinESMExports();
      t.after(() => {
        resume.open();
        hook.mock.restore();
        syncBuiltinESMExports();
      });

      const b = new FileIpcClient(f.config).send("add_track");
      await Promise.race([paused.wait, b]);
      const a = new FileIpcClient(f.config).send("add_track");
      const first = await f.claim();
      const owner = await fs.readdir(lockFile);
      resume.open();
      await attempted.wait;
      assert.deepEqual(await fs.readdir(lockFile), owner);
      await f.reply({ ...first, r: changed });
      await a;
      const second = await f.claim();
      await f.reply({ ...second, r: changed });
      await b;
      assert.equal((await f.lookup(first.t))?.outcome, "changed");
      assert.equal((await f.lookup(second.t))?.outcome, "changed");
      assert.equal(
        (await fs.readdir(f.directory)).some((name) => name.includes(".lock")),
        false,
      );
    },
  );
}

test("a paused claimant cannot enter a replacement owner's directory", async (t) => {
  const f = await fixture(t);
  const { lockFile, requestFile } = f.paths;
  const marker = path.join(lockFile, `${process.pid}.${id()}`);
  const write = fs.writeFile;
  let replaced = false;
  const hook = t.mock.method(
    fs,
    "writeFile",
    async (...args: Parameters<typeof write>) => {
      const file = args[0];
      if (
        !replaced &&
        typeof file === "string" &&
        path.dirname(file) === lockFile
      ) {
        replaced = true;
        await fs.rmdir(lockFile);
        await fs.mkdir(lockFile);
        await write(marker, "");
      }
      return write(...args);
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    hook.mock.restore();
    syncBuiltinESMExports();
  });
  const ipc = new FileIpcClient({ ...f.config, lockWaitMs: 60 });
  await assert.rejects(ipc.send("ping"), { code: "BRIDGE_BUSY" });
  assert.ok(replaced);
  assert.deepEqual(await fs.readdir(lockFile), [path.basename(marker)]);
  await assert.rejects(fs.access(requestFile), { code: "ENOENT" });
});

test("an old live owner is protected and an interrupted final rmdir is recoverable", async (t) => {
  const f = await fixture(t);
  const { lockFile } = f.paths;
  const marker = path.join(lockFile, `${process.pid}.${id()}`);
  await fs.mkdir(lockFile);
  await fs.writeFile(marker, "");
  await fs.utimes(lockFile, 1, 1);
  const ipc = new FileIpcClient({ ...f.config, lockWaitMs: 60 });
  await assert.rejects(ipc.send("ping"), { code: "BRIDGE_BUSY" });
  await fs.unlink(marker);
  const ping = ipc.send("ping");
  await f.reply({ ...(await f.claim()), r: {} });
  await ping;
  await assert.rejects(fs.access(lockFile), { code: "ENOENT" });
});

test("response publication failures survive heartbeats and marker replacement without inferring success", async (t) => {
  const f = await fixture(t);
  const ipc = new FileIpcClient(f.config);
  for (const undoRequired of [true, false]) {
    const request = envelope();
    const { v, id, t: trace, b } = request;
    const marker = { v, id, t: trace, b, undoRequired };
    await new IpcReceipts(f.directory, token).reserve(
      parseBridgeRequest(request),
    );
    for (const mismatch of [
      { id: "wrong" },
      { b: "wrong" },
      { t: "other" },
      { v: 2 },
    ]) {
      await publish(f.marker, { ...marker, ...mismatch });
      assert.equal((await f.lookup(trace))?.state, "pending");
    }
    await publish(f.marker, marker);
    await f.heartbeat();
    await f.heartbeat();
    const expected = {
      action: "add_track",
      traceId: trace,
      state: "completed",
      responsePublishFailed: true,
      outcome: undoRequired ? "partial" : "unknown",
      ...(undoRequired ? { undoRequired } : {}),
    };
    assert.deepEqual(await f.lookup(trace), expected);
    const ping = ipc.send("ping");
    const next = await f.claim();
    await assert.rejects(fs.access(f.marker), { code: "ENOENT" });
    await f.reply({ ...next, r: {} });
    await ping;
    assert.deepEqual(await f.lookup(trace), expected);
  }
});

test("failed archival preserves the only reply and blocks publication until storage recovers", async (t) => {
  const f = await fixture(t);
  const request = envelope();
  const owner = new IpcReceipts(f.directory, token);
  await owner.reserve(parseBridgeRequest(request));
  await publish(f.paths.responseFile, { ...request, r: changed });
  const ipc = new FileIpcClient(f.config);
  await fs.mkdir(f.file + ".tmp");
  await assert.rejects(ipc.send("ping"), { code: "BRIDGE_UNAVAILABLE" });
  await fs.access(f.paths.responseFile);
  await assert.rejects(fs.access(f.paths.requestFile), { code: "ENOENT" });
  await fs.rmdir(f.file + ".tmp");
  const pending = ipc.send("ping");
  await f.reply({ ...(await f.claim()), r: {} });
  await pending;
  assert.equal((await f.lookup(request.t))?.outcome, "changed");
});

test("validate entries only for the matching scope and reject malformed scope headers", async (t) => {
  const f = await fixture(t);
  const first = envelope();
  await new IpcReceipts(f.directory, token).reserve(parseBridgeRequest(first));
  const data = JSON.parse(await fs.readFile(f.file, "utf8"));
  data.entries[0].action = "retired_action";
  await publish(f.file, data);
  await assert.rejects(f.lookup(first.t), { code: "BRIDGE_UNAVAILABLE" });
  assert.equal(await lookupIpcReceipt(first.t, f.directory, "new"), undefined);
  const next = envelope();
  const request = parseBridgeRequest({
    ...next,
    p: { _expectedSessionToken: "new" },
  });
  await new IpcReceipts(f.directory, "new").reserve(request);
  assert.equal(
    (await lookupIpcReceipt(next.t, f.directory, "new"))?.state,
    "pending",
  );
  assert.doesNotMatch(await fs.readFile(f.file, "utf8"), /retired_action/);
  await publish(f.file, { scope: "broken", entries: [] });
  await assert.rejects(new IpcReceipts(f.directory, "new").reserve(request), {
    code: "BRIDGE_UNAVAILABLE",
  });
});

test("bounded history evicts oldest writes, ignores mismatched IDs, and rotates on session change", async (t) => {
  const f = await fixture(t);
  const owner = new IpcReceipts(f.directory, token);
  const first = envelope();
  await owner.reserve(parseBridgeRequest(first));
  for (let i = 0; i < 99; i++)
    await owner.reserve(parseBridgeRequest(envelope()));
  const latest = envelope();
  await owner.reserve(parseBridgeRequest(latest));
  await owner.recordResponse(
    parseBridgeResponse({ ...latest, id: id(), r: changed }),
  );
  await owner.recordResponse(
    parseBridgeResponse({ ...latest, b: "wrong", r: changed }),
  );
  assert.equal(await f.lookup(first.t), undefined);
  assert.equal((await f.lookup(latest.t))?.outcome, "unknown");
  await owner.recordResponse(parseBridgeResponse({ ...latest, r: changed }));
  assert.equal((await f.lookup(latest.t))?.outcome, "changed");
  const raw = await fs.readFile(f.file, "utf8");
  assert.equal(JSON.parse(raw).entries.length, 100);
  assert.ok(Buffer.byteLength(raw) < 65536);
  assert.doesNotMatch(raw, /private/);
  await assert.rejects(fs.access(f.file + ".tmp"), { code: "ENOENT" });
  const other = new IpcReceipts(f.directory, "other");
  await other.reserve(
    parseBridgeRequest({
      ...envelope(),
      p: { _expectedSessionToken: "other" },
    }),
  );
  assert.equal(JSON.parse(await fs.readFile(f.file, "utf8")).entries.length, 1);
  assert.equal(await f.lookup(latest.t), undefined);
});
