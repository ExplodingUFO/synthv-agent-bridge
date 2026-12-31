import assert from "node:assert/strict";
import childProcess, { type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { BridgeError } from "../src/errors.js";
import { nativeProject, type ProjectRequest } from "../src/project/driver.js";

const inspect = { operation: "inspect" } as const;
const save = {
  operation: "save",
  pid: 42,
  expectedTitle: "曲名 $() & ' *",
} as const;
const state = {
  ok: true,
  triggered: false,
  pid: 42,
  title: save.expectedTitle,
  dirty: null,
  modal: false,
  capabilities: ["inspect", "save"],
};
const saved = { ...state, triggered: true, dirty: false, title: "曲名" };
const signal = new AbortController().signal;
const filePath = path.resolve("mock & $(nothing).svp");

function fakeChild() {
  const signals: string[] = [];
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    signals,
    kill(signal: string): boolean {
      signals.push(signal);
      return true;
    },
  });
}

function simulate(t: TestContext) {
  const calls: {
    file: string;
    args: string[];
    options: SpawnOptions;
    input: string;
    child: ReturnType<typeof fakeChild>;
  }[] = [];
  const mock = {
    reply: JSON.stringify(state),
    exit: 0,
    unavailable: false,
    manualClose: false,
    manualSpawn: false,
    calls,
  };
  t.mock.method(
    childProcess,
    "spawn",
    (file: string, args: string[], options: SpawnOptions) => {
      const child = fakeChild();
      const call = { file, args, options, input: "", child };
      calls.push(call);
      child.stdin.on("data", (chunk) => {
        call.input += chunk;
      });
      child.stdin.on("finish", () => {
        if (mock.manualClose) return;
        const bytes = Buffer.from(mock.reply);
        const split = bytes.indexOf("曲") + 1;
        child.stdout.write(bytes.subarray(0, split));
        child.stdout.end(bytes.subarray(split));
        child.emit("close", mock.exit);
      });
      if (!mock.manualSpawn)
        queueMicrotask(() => {
          if (mock.unavailable) {
            child.emit("error", new Error("unavailable"));
            child.emit("close", -1);
          } else child.emit("spawn");
        });
      return child;
    },
  );
  return mock;
}

function fails(code: string, triggered = false, outcomeUnknown = triggered) {
  return (error: unknown) => {
    assert.ok(error instanceof BridgeError);
    assert.equal(error.code, code);
    assert.deepEqual(error.details, { triggered, outcomeUnknown });
    assert.ok(!error.message.includes(save.expectedTitle));
    return true;
  };
}

test("each platform uses a fixed helper and passes the exact target only on stdin", async (t) => {
  const mock = simulate(t);
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    for (const [platform, helper] of [
      ["darwin", "dist/native/project-macos"],
      ["linux", "scripts/native/project-linux.py"],
      ["win32", "scripts/native/project-windows.ps1"],
    ] as const) {
      Object.defineProperty(process, "platform", { value: platform });
      mock.reply = JSON.stringify(saved);
      assert.deepEqual(await nativeProject(save, signal), saved);
      const { file, args, options, input } = mock.calls.at(-1)!;
      assert.equal(options.shell, false);
      assert.deepEqual(options.stdio, ["pipe", "pipe", "ignore"]);
      assert.ok(
        (args.at(-1) ?? file).replaceAll("\\", "/").endsWith("/" + helper),
      );
      assert.ok(![file, ...args].join(" ").includes(save.expectedTitle));
      assert.deepEqual(JSON.parse(input), save);
    }
  } finally {
    Object.defineProperty(process, "platform", descriptor);
  }
});

test("new and close accept changed titles only for the requested process", async (t) => {
  const mock = simulate(t);
  for (const operation of ["new", "close"] as const) {
    const request = { ...save, operation };
    const result = {
      ...saved,
      title: operation === "new" ? "Untitled" : "Studio",
    };
    mock.reply = JSON.stringify(result);
    assert.deepEqual(await nativeProject(request, signal), result);
    assert.deepEqual(JSON.parse(mock.calls.at(-1)!.input), request);
    mock.reply = JSON.stringify({ ...result, pid: 43 });
    await assert.rejects(
      nativeProject(request, signal),
      fails("PROJECT_TARGET_MISMATCH", true),
    );
  }
});

test("inspect preserves modal and unknown dirty state and checks scoped reads", async (t) => {
  const mock = simulate(t);
  mock.reply = JSON.stringify({ ...state, modal: true });
  assert.deepEqual(await nativeProject(inspect, signal), {
    ...state,
    modal: true,
  });
  assert.deepEqual(JSON.parse(mock.calls[0]!.input), inspect);
  const scoped = { ...inspect, pid: state.pid };
  await nativeProject(scoped, signal);
  assert.deepEqual(JSON.parse(mock.calls[1]!.input), scoped);
  for (const target of [{ pid: 43 }, { expectedTitle: "other" }]) {
    await assert.rejects(
      nativeProject({ ...inspect, ...target }, signal),
      fails("PROJECT_TARGET_MISMATCH"),
    );
  }
});

test("an inspect trigger or a modal after dispatch cannot confirm success", async (t) => {
  const mock = simulate(t);
  mock.reply = JSON.stringify(saved);
  await assert.rejects(
    nativeProject(inspect, signal),
    fails("PROJECT_ACTION_FAILED", true),
  );
  mock.reply = JSON.stringify({ ...saved, modal: true });
  await assert.rejects(
    nativeProject(save, signal),
    fails("PROJECT_DIALOG_PENDING", true),
  );
  mock.reply = "invalid";
  await assert.rejects(
    nativeProject(inspect, signal),
    fails("PROJECT_ACTION_FAILED"),
  );
});

test("invalid requests and prior cancellation never launch a helper", async (t) => {
  const mock = simulate(t);
  for (const input of [
    { operation: "new" },
    { operation: "close", pid: 42 },
    { ...save, pid: 0 },
    { ...save, pid: 1.5 },
    { ...save, expectedTitle: " " },
    { ...save, filePath },
    { ...save, operation: "open", filePath: "relative.svp" },
    { ...save, operation: "open", filePath: filePath + "/" },
    { ...save, operation: "saveAs" },
    { ...save, operation: "other" },
    { ...inspect, discard: true },
  ]) {
    await assert.rejects(
      nativeProject(input as ProjectRequest, signal),
      fails("INVALID_ARGUMENT"),
    );
  }
  await assert.rejects(
    nativeProject(save, AbortSignal.abort()),
    fails("PROJECT_ACTION_FAILED"),
  );
  assert.equal(mock.calls.length, 0);
});

test("cancelling a pending file check prevents later dispatch", async (t) => {
  const mock = simulate(t);
  const caller = new AbortController();
  t.mock.method(fs, "lstat", async () => {
    caller.abort();
    return { isFile: () => true };
  });
  await assert.rejects(
    nativeProject({ ...save, operation: "open", filePath }, caller.signal),
    fails("PROJECT_ACTION_FAILED"),
  );
  assert.equal(mock.calls.length, 0);
});

test("open requires a regular file and saveAs requires confirmed absence", async (t) => {
  const mock = simulate(t);
  mock.reply = JSON.stringify(saved);
  const open = { ...save, operation: "open", filePath } as const;
  const saveAs = { ...save, operation: "saveAs", filePath } as const;
  let status = "file";
  t.mock.method(fs, "lstat", async () => {
    if (status.startsWith("E"))
      throw Object.assign(new Error(), { code: status });
    return { isFile: () => status === "file" };
  });
  t.mock.method(fs, "stat", async () => ({ isDirectory: () => true }));
  await assert.rejects(
    nativeProject(saveAs, signal),
    fails("INVALID_ARGUMENT"),
  );
  await nativeProject(open, signal);
  status = "link";
  await assert.rejects(nativeProject(open, signal), fails("INVALID_ARGUMENT"));
  await assert.rejects(
    nativeProject(saveAs, signal),
    fails("INVALID_ARGUMENT"),
  );
  status = "EACCES";
  await assert.rejects(
    nativeProject(saveAs, signal),
    fails("INVALID_ARGUMENT"),
  );
  status = "ENOENT";
  await assert.rejects(nativeProject(open, signal), fails("INVALID_ARGUMENT"));
  await nativeProject(saveAs, signal);
  assert.deepEqual(
    mock.calls.map(({ input }) => JSON.parse(input)),
    [open, saveAs],
  );
});

test("distinguishes unavailable, explicit failure and unverified dispatch", async (t) => {
  const mock = simulate(t);
  mock.unavailable = true;
  await assert.rejects(
    nativeProject(save, signal),
    fails("PROJECT_DRIVER_UNAVAILABLE"),
  );
  mock.unavailable = false;
  for (const triggered of [false, true]) {
    mock.reply = JSON.stringify({
      ok: false,
      code: "PROJECT_DIALOG_PENDING",
      triggered,
    });
    await assert.rejects(
      nativeProject(save, signal),
      fails("PROJECT_DIALOG_PENDING", triggered),
    );
  }
  mock.reply = JSON.stringify({ ...saved, pid: 43 });
  await assert.rejects(
    nativeProject(save, signal),
    fails("PROJECT_TARGET_MISMATCH", true),
  );
  for (const reply of [
    "not json",
    "{}{}",
    "x".repeat(65537),
    JSON.stringify(state),
    JSON.stringify({ ...saved, capabilities: ["discard"] }),
    JSON.stringify({ ...saved, dirty: 0 }),
    JSON.stringify({ ok: false, code: "UNKNOWN", triggered: false }),
  ]) {
    mock.reply = reply;
    await assert.rejects(
      nativeProject(save, signal),
      fails("PROJECT_ACTION_FAILED", false, true),
    );
  }
  mock.exit = 1;
  mock.reply = JSON.stringify(saved);
  await assert.rejects(
    nativeProject(save, signal),
    fails("PROJECT_ACTION_FAILED", true),
  );
});

test("a failure reply cannot establish non-delivery on abnormal exit", async (t) => {
  const mock = simulate(t);
  mock.exit = 2;
  mock.reply = JSON.stringify({
    ok: false,
    code: "PROJECT_TARGET_MISMATCH",
    triggered: false,
  });
  await assert.rejects(
    nativeProject(save, signal),
    fails("PROJECT_TARGET_MISMATCH", false, true),
  );
});

test("cancellation and timeout keep the caller's lock until the owned helper closes", async (t) => {
  const mock = simulate(t);
  mock.manualClose = true;
  const deadline = new AbortController();
  const caller = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  for (const controller of [caller, deadline]) {
    let locked = true;
    const operation = nativeProject(
      save,
      controller === caller ? caller.signal : signal,
    ).finally(() => {
      locked = false;
    });
    const rejected = assert.rejects(
      operation,
      fails("PROJECT_ACTION_FAILED", false, true),
    );
    await nextTurn();
    const { child, input } = mock.calls.at(-1)!;
    assert.deepEqual(JSON.parse(input), save);
    controller.abort();
    await nextTurn();
    assert.equal(locked, true);
    assert.deepEqual(child.signals, ["SIGKILL"]);
    child.emit("error", new Error("late helper error"));
    child.stdout.end(JSON.stringify(saved));
    await nextTurn();
    assert.equal(locked, true);
    child.emit("exit", 0);
    child.emit("close", 0);
    await rejected;
    assert.equal(locked, false);
    assert.deepEqual(child.signals, ["SIGKILL"]);
  }
  assert.deepEqual(
    timeout.mock.calls.map((call) => call.arguments),
    [[12000], [12000]],
  );
  assert.equal(mock.calls.length, 2);
});

test("cancellation before spawn prevents input and waits for the new helper", async (t) => {
  const mock = simulate(t);
  mock.manualSpawn = true;
  mock.manualClose = true;
  const caller = new AbortController();
  let released = false;
  const result = nativeProject(save, caller.signal).finally(() => {
    released = true;
  });
  const rejected = assert.rejects(result, fails("PROJECT_ACTION_FAILED"));
  await nextTurn();
  const call = mock.calls[0]!;
  caller.abort();
  assert.deepEqual(call.child.signals, []);
  call.child.emit("spawn");
  await nextTurn();
  assert.equal(call.input, "");
  assert.deepEqual(call.child.signals, ["SIGKILL"]);
  assert.equal(released, false);
  call.child.emit("exit", null, "SIGKILL");
  call.child.emit("close", null, "SIGKILL");
  await rejected;
  assert.equal(released, true);
});

test("a failed termination request never substitutes for exit", async (t) => {
  const mock = simulate(t);
  mock.manualClose = true;
  for (const mode of ["throw", "false"]) {
    const caller = new AbortController();
    let released = false;
    const result = nativeProject(save, caller.signal).finally(() => {
      released = true;
    });
    const rejected = assert.rejects(
      result,
      fails("PROJECT_ACTION_FAILED", false, true),
    );
    await nextTurn();
    const { child } = mock.calls.at(-1)!;
    child.kill = (signal) => {
      child.signals.push(signal);
      if (mode === "throw") throw new Error("signal failed");
      return false;
    };
    caller.abort();
    await nextTurn();
    assert.deepEqual(child.signals, ["SIGKILL"]);
    assert.equal(released, false);
    child.emit("exit", 1);
    child.emit("close", 1);
    await rejected;
    assert.equal(released, true);
  }
});

test("cancelling during stream drain cannot signal an exited helper", async (t) => {
  const mock = simulate(t);
  mock.manualClose = true;
  const caller = new AbortController();
  const rejected = assert.rejects(
    nativeProject(save, caller.signal),
    fails("PROJECT_ACTION_FAILED", false, true),
  );
  await nextTurn();
  const { child } = mock.calls[0]!;
  child.emit("exit", 0);
  caller.abort();
  child.stdout.end(JSON.stringify(saved));
  child.emit("close", 0);
  await rejected;
  assert.deepEqual(child.signals, []);
});

test("only the cancelled invocation's helper receives a signal", async (t) => {
  const mock = simulate(t);
  mock.manualClose = true;
  const caller = new AbortController();
  const rejected = assert.rejects(
    nativeProject(save, caller.signal),
    fails("PROJECT_ACTION_FAILED", false, true),
  );
  const other = nativeProject(inspect, signal);
  await nextTurn();
  const first = mock.calls[0]!.child;
  const second = mock.calls[1]!.child;
  caller.abort();
  assert.deepEqual(first.signals, ["SIGKILL"]);
  assert.deepEqual(second.signals, []);
  first.emit("exit", null, "SIGKILL");
  first.emit("close", null, "SIGKILL");
  second.stdout.end(JSON.stringify(state));
  second.emit("close", 0);
  await rejected;
  assert.deepEqual(await other, state);
});
