import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { EXECUTOR_BUILD_ID } from "../src/build-info.js";
import { BridgeError } from "../src/errors.js";
import type { BridgeStatusSnapshot } from "../src/ipc/file-ipc-client.js";
import {
  IpcBudget,
  pinIpcSession,
  runWithIpcRequest,
} from "../src/ipc/request-context.js";
import type {
  ProjectDriver,
  ProjectInspection,
} from "../src/project/driver.js";
import { projectState, samePath } from "../src/project/state.js";

const file = "/mock/song.svp";
const token = "private-session-value";
const signal = new AbortController().signal;
const native: ProjectInspection = {
  ok: true,
  triggered: false,
  pid: 12,
  title: "Synthesizer V Studio 2 Pro - song.svp*",
  dirty: true,
  modal: false,
  capabilities: ["inspect", "save"],
};

function beat(
  time = 1,
  projectFile = file,
  sessionToken = token,
  executorBuildId: string = EXECUTOR_BUILD_ID,
): BridgeStatusSnapshot {
  return {
    connected: true,
    fresh: true,
    ageMs: 0,
    ipcDirectory: "",
    status: {
      protocolVersion: 3,
      state: "running",
      updatedAtEpochMs: time,
      projectFile,
      sessionToken,
      executorBuildId,
      host: {},
      bridgeVersion: "test",
      ipcDirectory: "",
    },
  };
}

function fake(
  beats = [beat()],
  inspection = native,
  fileName = file,
  status = "stopped",
) {
  const calls = { reads: 0, sends: 0, inspections: 0 };
  const client = {
    async getStatus() {
      const index = Math.min(calls.reads++, beats.length - 1);
      return beats[index]!;
    },
    async send<T>(action: string, payload?: Record<string, unknown>) {
      calls.sends++;
      assert.equal(action, "get_project_info");
      assert.deepEqual(payload, {});
      return { fileName, playback: { status }, sessionToken: token } as T;
    },
  };
  const driver: ProjectDriver = async (request) => {
    calls.inspections++;
    assert.equal(request.operation, "inspect");
    return inspection;
  };
  return { client, driver, calls };
}

test("one read uses its own IPC pin, keeps a dirty project ready and exposes no session", async () => {
  const { client, calls } = fake();
  const read = client.getStatus;
  client.getStatus = async () => {
    assert.notEqual(new IpcBudget(1000).session?.token, "outer");
    return read();
  };
  const requests: unknown[] = [];
  await runWithIpcRequest(signal, async () => {
    pinIpcSession({ token: "outer" });
    const state = await projectState(
      client,
      async (request) => {
        requests.push(request);
        assert.equal(new IpcBudget(1000).session?.token, token);
        return native;
      },
      signal,
      { pid: 12, filePath: file },
    );
    assert.deepEqual(requests, [{ operation: "inspect", pid: 12 }]);
    assert.equal(calls.sends, 1);
    assert.equal(state.ready, true);
    assert.equal(state.dirty, true);
    assert.equal(state.fileName, file);
    assert.match(state.projectId!, /^[a-f0-9]{64}$/);
    assert.equal(JSON.stringify(state).includes(token), false);
    assert.equal(new IpcBudget(1000).session?.token, "outer");
  });
});

test("project identity binds session, full path, PID, title and dirty state", async () => {
  async function id(
    path = file,
    session = token,
    changes: Partial<ProjectInspection> = {},
  ) {
    const { client, driver } = fake(
      [beat(1, path, session)],
      { ...native, ...changes },
      path,
    );
    const state = await projectState(client, driver, signal);
    assert.ok(state.ready && state.projectId);
    return state.projectId;
  }
  const first = await id();
  assert.equal(first, await id());
  assert.equal(
    new Set([
      first,
      await id("/other/song.svp"),
      await id(file, "other"),
      await id(file, token, { pid: 13 }),
      await id(file, token, { title: "song.svp*" }),
      await id(file, token, { dirty: null }),
    ]).size,
    6,
  );
});

test("wrong or missing heartbeat evidence blocks all probes", async () => {
  for (const initial of [
    { ...beat(), connected: false },
    beat(1, file, ""),
    beat(1, file, token, "old"),
    beat(1, "/other/song.svp"),
  ]) {
    const { client, driver, calls } = fake([initial]);
    const result = await projectState(client, driver, signal, {
      filePath: file,
    });
    assert.equal(result.ready, false);
    assert.ok(result.reason);
    assert.equal(result.projectId, undefined);
    assert.deepEqual(calls, { reads: 1, sends: 0, inspections: 0 });
  }
});

test("modal, owner, playback, path, title and final heartbeat must agree", async () => {
  for (const fixture of [
    fake(undefined, { ...native, modal: true }),
    fake(undefined, { ...native, pid: 14 }),
    fake(undefined, { ...native, title: "other-song.svp*" }),
    fake(undefined, { ...native, title: "other/../song.svp" }),
    fake(undefined, {
      ...native,
      title: "Synthesizer V Studio 2 Pro - /else/song.svp",
    }),
    fake(undefined, native, "/else/song.svp"),
    fake(undefined, native, file, "playing"),
    fake([beat(), beat(2, file, "new")]),
    fake([beat(), beat(2, file, token, "wrong")]),
    fake([beat(), beat(2, "/other/song.svp")]),
    fake([beat(3), beat(2)]),
  ]) {
    const state = await projectState(fixture.client, fixture.driver, signal, {
      pid: 12,
    });
    assert.ok(!state.ready && state.reason);
    assert.equal(state.projectId, undefined);
  }
  const { client } = fake();
  const state = await projectState(
    client,
    async () => {
      throw new BridgeError(token, "PROJECT_DRIVER_UNAVAILABLE", { token });
    },
    signal,
  );
  assert.deepEqual(state, {
    ready: false,
    reason: "PROJECT_DRIVER_UNAVAILABLE",
    dirty: null,
    fileName: file,
  });
});

test("unnamed, macOS Unicode and Windows paths are compared without file access", async () => {
  for (const title of [
    "Synthesizer V Studio 2 Pro",
    "未命名",
    "Untitled 2*",
    "Synthesizer V Studio 2 Pro - 未命名*",
  ]) {
    const { client, driver } = fake([beat(1, "")], { ...native, title }, "");
    assert.equal((await projectState(client, driver, signal)).ready, true);
  }
  assert.equal(samePath("", "."), false);
  assert.equal(
    samePath("/mock/café.svp", "/mock/cafe\u0301.svp"),
    process.platform === "darwin",
  );
  assert.ok(samePath("C:\\Mock\\Song.SVP", "c:/mock/song.svp"));
  assert.ok(!samePath("D:/mock/song.svp", "C:/mock/song.svp"));
  const { client, driver } = fake(
    [beat(1, "C:\\Mock\\Song.SVP")],
    native,
    "c:/mock/song.svp",
  );
  assert.equal(
    (
      await projectState(client, driver, signal, {
        filePath: "C:/Mock/song.svp",
      })
    ).ready,
    true,
  );
});

test("waiting skips repeated timestamps and resets on file or session changes", async () => {
  const { client, driver, calls } = fake([
    beat(1),
    beat(1),
    beat(2, "/other/song.svp"),
    beat(3),
    beat(4, file, "next"),
    beat(4, file, "next"),
    beat(5, file, "next"),
  ]);
  const result = await projectState(client, driver, signal, {
    timeoutMs: 3000,
  });
  assert.equal(result.ready, true);
  assert.deepEqual(calls, { reads: 8, sends: 1, inspections: 1 });
});

test("a session switch during confirmation requires fresh evidence and a new pin", async () => {
  const { client, calls } = fake([
    beat(1),
    beat(2),
    beat(3, file, "second"),
    beat(4, file, "second"),
    beat(5, file, "second"),
  ]);
  const pins: unknown[] = [];
  const state = await projectState(
    client,
    async () => {
      pins.push(new IpcBudget(1000).session?.token);
      return native;
    },
    signal,
    { filePath: file, timeoutMs: 3000 },
  );
  assert.equal(state.ready, true);
  assert.deepEqual(pins, [token, "second"]);
  assert.equal(calls.sends, 2);
});

test("waiting times out on a frozen heartbeat without contacting the driver or sending IPC", async () => {
  const { client, driver, calls } = fake();
  await assert.rejects(
    projectState(client, driver, signal, { timeoutMs: 180 }),
    { code: "BRIDGE_TIMEOUT" },
  );
  assert.equal(calls.sends + calls.inspections, 0);
});

test("a failed cross-check cannot count toward the next stable pair", async () => {
  const { client, driver, calls } = fake([
    beat(1),
    beat(2),
    beat(3, "/other/song.svp"),
    beat(4),
    beat(5),
  ]);
  const result = await projectState(client, driver, signal, {
    timeoutMs: 3000,
  });
  assert.equal(result.ready, true);
  assert.deepEqual(calls, { reads: 6, inspections: 2, sends: 2 });
});

test("a timed out project query cannot continue into the final heartbeat", async () => {
  const { client, driver, calls } = fake([beat(1), beat(2)]);
  let finish!: () => void;
  client.send = async <T>() =>
    new Promise<T>((resolve) => {
      finish = () =>
        resolve({ fileName: file, playback: { status: "stopped" } } as T);
    });
  await assert.rejects(
    projectState(client, driver, signal, { timeoutMs: 350 }),
    { code: "BRIDGE_TIMEOUT" },
  );
  finish();
  await setImmediate();
  assert.equal(calls.reads, 2);
});

test("cancelling a stalled inspection prevents a late project read", async () => {
  const { client, calls } = fake();
  const controller = new AbortController();
  let finish!: (result: ProjectInspection) => void;
  const driver: ProjectDriver = async () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const pending = projectState(client, driver, controller.signal);
  await setImmediate();
  controller.abort();
  await assert.rejects(pending, { code: "BRIDGE_CANCELLED" });
  finish(native);
  await setImmediate();
  assert.equal(calls.sends, 0);
});

test("timeout and cancellation interrupt even an unresponsive read, with no late probe", async () => {
  const { client, driver, calls } = fake();
  let finish!: (snapshot: BridgeStatusSnapshot) => void;
  client.getStatus = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  await assert.rejects(
    projectState(client, driver, signal, { timeoutMs: 30 }),
    (error) => error instanceof BridgeError && error.code === "BRIDGE_TIMEOUT",
  );
  finish(beat());
  const controller = new AbortController();
  const read = projectState(client, driver, controller.signal);
  controller.abort();
  await assert.rejects(read, { code: "BRIDGE_CANCELLED" });
  finish(beat());
  await setImmediate();
  assert.equal(calls.sends + calls.inspections, 0);
});

test("a heartbeat from another IPC directory cannot identify this project", async () => {
  const snapshot = beat();
  const { client, driver, calls } = fake([
    { ...snapshot, ipcDirectory: "/different/bridge" },
  ]);
  const result = await projectState(client, driver, signal);
  assert.equal(result.reason, "PROJECT_TARGET_MISMATCH");
  assert.equal(calls.inspections + calls.sends, 0);
});
