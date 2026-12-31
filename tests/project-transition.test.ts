import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

import { EXECUTOR_BUILD_ID } from "../src/build-info.js";
import { loadConfig, SERVER_VERSION } from "../src/config.js";
import { FileIpcClient } from "../src/ipc/file-ipc-client.js";
import { withProjectTransition } from "../src/ipc/project-transition.js";
import {
  pinIpcSession,
  runWithIpcRequest,
} from "../src/ipc/request-context.js";
import { parseBridgeRequest } from "../src/protocol.js";

async function fixture(t: TestContext) {
  const directory = await fs.mkdtemp(join(tmpdir(), "transition-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const config = {
    ...loadConfig({}, directory),
    timeoutMs: 3000,
    lockWaitMs: 2000,
  };
  const { paths } = config;
  const client = new FileIpcClient(config);
  const controller = new AbortController();
  const transition = <T>(task: () => Promise<T>) =>
    withProjectTransition(directory, controller.signal, task);
  const heartbeat = (sessionToken: string) =>
    fs.writeFile(
      paths.statusFile,
      JSON.stringify({
        protocolVersion: 3,
        state: "running",
        updatedAtEpochMs: Date.now(),
        bridgeVersion: SERVER_VERSION,
        executorBuildId: EXECUTOR_BUILD_ID,
        host: {},
        projectFile: "",
        ipcDirectory: directory,
        sessionToken,
      }),
    );
  async function claim() {
    const deadline = Date.now() + 2000;
    for (;;) {
      try {
        await fs.rename(paths.requestFile, paths.processingFile);
        break;
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code !== "ENOENT" ||
          Date.now() >= deadline
        )
          throw error;
        await sleep(5);
      }
    }
    const request = parseBridgeRequest(
      JSON.parse(await fs.readFile(paths.processingFile, "utf8")),
    );
    assert.equal(request.action, "get_project_info");
    const reply = async () => {
      const temporary = paths.responseFile + ".tmp";
      await fs.writeFile(
        temporary,
        JSON.stringify({
          v: 3,
          id: request.requestId,
          t: request.traceId,
          b: EXECUTOR_BUILD_ID,
          r: "verified",
        }),
      );
      await fs.rename(temporary, paths.responseFile);
    };
    return { token: request.expectedSessionToken, reply };
  }
  return { paths, client, controller, transition, heartbeat, claim };
}

test("a transition waits for an active client and holds the channel across awaits", async (t) => {
  const { client, transition, claim, heartbeat, paths } = await fixture(t);
  await heartbeat("old");
  const active = client.send("get_project_info");
  const { reply } = await claim();
  let entered = false;
  const switching = transition(async () => {
    entered = true;
    await assert.rejects(fs.stat(paths.processingFile), { code: "ENOENT" });
    assert.equal((await fs.readdir(paths.lockFile)).length, 1);
    return 42;
  });
  await sleep(40);
  assert.equal(entered, false);
  await reply();
  await active;
  assert.equal(await switching, 42);
  await assert.rejects(fs.stat(paths.lockFile), { code: "ENOENT" });
});

test("a fresh probe bypasses a queued write without replacing the caller's pin", async (t) => {
  const { client, transition, heartbeat, claim, paths } = await fixture(t);
  await heartbeat("old");
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  let resume!: () => void;
  const queued = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const switching = runWithIpcRequest(undefined, async () => {
    pinIpcSession({ token: "old" });
    await transition(async () => {
      enter();
      await queued;
      await heartbeat("new");
      const result = client.send("get_project_info");
      const { token, reply } = await claim();
      assert.equal(token, "new");
      await assert.rejects(client.send("get_project_info"), {
        code: "BRIDGE_BUSY",
      });
      await reply();
      assert.equal(await result, "verified");
    });
    assert.equal(client.requestBudget().session?.token, "old");
  });
  await entered;
  const write = runWithIpcRequest(undefined, () => {
    pinIpcSession({ token: "old" });
    return assert.rejects(client.send("add_track"), {
      code: "SYNTHV_SESSION_CHANGED",
    });
  });
  resume();
  await Promise.all([switching, write]);
  await assert.rejects(fs.stat(paths.requestFile), { code: "ENOENT" });
});

test("another process cannot publish while a transition owns the lock", async (t) => {
  const { transition, heartbeat, paths } = await fixture(t);
  await heartbeat("old");
  await transition(async () => {
    const script = `
      import assert from "node:assert/strict";
      import { loadConfig } from "../src/config.js";
      import { FileIpcClient } from "../src/ipc/file-ipc-client.js";
      const client = new FileIpcClient({ ...loadConfig({}, process.argv[1]), lockWaitMs: 50, timeoutMs: 1000 });
      await assert.rejects(client.send("add_track"), { code: "BRIDGE_BUSY" });
    `;
    await promisify(execFile)(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        script,
        paths.directory,
      ],
      { cwd: new URL(".", import.meta.url) },
    );
    await assert.rejects(fs.stat(paths.requestFile), { code: "ENOENT" });
  });
});

test("a probe rejects a response if its observed session changes again", async (t) => {
  const { client, transition, heartbeat, claim } = await fixture(t);
  await heartbeat("new");
  await transition(async () => {
    const result = assert.rejects(client.send("get_project_info"), {
      code: "SYNTHV_SESSION_CHANGED",
    });
    const { reply } = await claim();
    await heartbeat("changed");
    await reply();
    await result;
  });
});

test("an unawaited probe is cancelled and withdrawn before unlocking", async (t) => {
  const { client, transition, heartbeat, paths } = await fixture(t);
  await heartbeat("new");
  let cancelled!: Promise<void>;
  await transition(async () => {
    cancelled = assert.rejects(client.send("get_project_info"), {
      code: "BRIDGE_CANCELLED",
    });
    const deadline = Date.now() + 2000;
    while ((await client.getStatus(true)).channel !== "pending") {
      assert.ok(Date.now() < deadline);
      await sleep(5);
    }
  });
  await assert.rejects(fs.stat(paths.requestFile), { code: "ENOENT" });
  await assert.rejects(fs.stat(paths.lockFile), { code: "ENOENT" });
  await cancelled;
});

test("refuse pending and claimed envelopes even when stale, leaving them intact", async (t) => {
  const { transition, paths } = await fixture(t);
  for (const file of [paths.requestFile, paths.processingFile]) {
    await fs.writeFile(file, "unknown");
    await fs.utimes(file, 1, 1);
    await assert.rejects(
      transition(async () => assert.fail()),
      { code: "BRIDGE_BUSY" },
    );
    assert.equal(await fs.readFile(file, "utf8"), "unknown");
    await fs.unlink(file);
  }
});

test("deny other actions, nested transitions, missing heartbeats and escaped probes", async (t) => {
  const { transition, client, paths } = await fixture(t);
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let escaped!: Promise<unknown>;
  await assert.rejects(
    transition(async () => {
      for (const action of [
        "add_track",
        "reload_bridge",
        "list_tracks",
      ] as const) {
        await assert.rejects(client.send(action), { code: "ACCESS_DENIED" });
      }
      await assert.rejects(
        transition(async () => assert.fail()),
        { code: "BRIDGE_BUSY" },
      );
      await assert.rejects(client.send("get_project_info"), {
        code: "BRIDGE_NOT_CONNECTED",
      });
      escaped = gate.then(() => client.send("get_project_info"));
      throw new Error("task failed");
    }),
    /task failed/,
  );
  resume();
  await assert.rejects(escaped, { code: "ACCESS_DENIED" });
  await assert.rejects(fs.stat(paths.requestFile), { code: "ENOENT" });
  await transition(async () => {});
});

test("cancelling a transition waiting for the lock leaves its owner intact", async (t) => {
  const { paths, controller, transition } = await fixture(t);
  await fs.mkdir(paths.lockFile);
  await fs.writeFile(join(paths.lockFile, "owner"), "");
  const waiting = transition(async () => assert.fail());
  await sleep(30);
  controller.abort();
  await assert.rejects(waiting, { code: "BRIDGE_CANCELLED" });
  assert.deepEqual(await fs.readdir(paths.lockFile), ["owner"]);
});
