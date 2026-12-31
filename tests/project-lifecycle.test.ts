import assert from "node:assert/strict";
import { mkdtemp, open, realpath, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { type TestContext } from "node:test";

import { ActionRegistry } from "../src/action-registry.js";
import type { ActionDependencies } from "../src/actions/index.js";
import { registerProject } from "../src/actions/project.js";
import { BridgeError, BridgeTimeoutError } from "../src/errors.js";
import type {
  ProjectInspection,
  ProjectRequest,
} from "../src/project/driver.js";
import {
  runProjectCommand,
  type ProjectCommand,
} from "../src/project/lifecycle.js";

type Services = Parameters<typeof runProjectCommand>[3];
type ReadOptions = Parameters<Services["state"]>[1];
const pid = 4242;
const timeoutMs = 2_750;
const expectedProjectId = "a".repeat(64);

async function touch(file: string) {
  await (await open(file, "wx")).close();
}

function snapshot(
  fileName: string,
  dirty: boolean | null,
  projectId = expectedProjectId,
) {
  const native: ProjectInspection = {
    ok: true,
    triggered: false,
    pid,
    modal: false,
    dirty,
    title: (basename(fileName) || "未命名") + (dirty ? "*" : ""),
    capabilities: ["inspect", "new", "close", "save", "open", "saveAs"],
  };
  return { ready: true, fileName, dirty, projectId, native };
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(
    join(await realpath(tmpdir()), "project-lifecycle-"),
  );
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, "原稿.svp");
  const target = join(directory, "试验 副本.svp");
  await touch(source);

  const calls: ProjectRequest[] = [];
  const reads: ReadOptions[] = [];
  const host = {
    before: snapshot(source, false),
    after: snapshot(target, false, "b".repeat(64)),
    touchSource: false,
    driverError: undefined as BridgeError | undefined,
    readError: undefined as BridgeError | undefined,
  };
  const services: Services = {
    directory,
    pid,
    async state(_signal, options) {
      reads.push(options);
      if (!calls.length) return host.before;
      if (host.readError) throw host.readError;
      return host.after;
    },
    async driver(request) {
      calls.push(request);
      if (host.driverError) throw host.driverError;
      // A successful trigger alone provides no evidence about the new project.
      if (request.operation === "saveAs" && request.filePath === target)
        await touch(target);
      // A fixed time keeps the change observable even on coarse filesystems.
      if (host.touchSource) await utimes(source, 1_600_000_000, 1_600_000_000);
      return { ...host.before.native, triggered: true };
    },
  };
  function run(action: ProjectCommand, filePath?: string, preview = false) {
    return runProjectCommand(
      action,
      {
        expectedProjectId,
        timeoutMs,
        ...(filePath !== undefined && { filePath }),
      },
      { preview, signal: new AbortController().signal },
      services,
    );
  }
  return { host, source, target, calls, reads, run };
}

const cases = [
  ["open_project", "open"],
  ["new_project", "new"],
  ["close_project", "close"],
  ["save_project", "save"],
  ["save_project_as", "saveAs"],
  ["create_trial_project", "saveAs"],
] as const;

test("project schemas require fresh targets and default waits to 15 seconds", async (t) => {
  const { target } = await fixture(t);
  const actions = new ActionRegistry();
  // Only inspect schemas. No registered handler or client is invoked.
  registerProject({ actions } as ActionDependencies);
  const schema = (name: string) => actions.definitions.get(name)!.inputSchema;
  const current = schema("get_project_state");
  assert.deepEqual(current.parse({}), {});
  assert.equal(current.safeParse({ filePath: target }).success, false);
  const wait = schema("wait_project_ready");
  assert.deepEqual(wait.parse({}), { timeoutMs: 15_000 });
  assert.deepEqual(wait.parse({ filePath: target, timeoutMs }), {
    filePath: target,
    timeoutMs,
  });
  for (const [command, operation] of cases) {
    const input = schema(command);
    const needsPath = operation === "open" || operation === "saveAs";
    const path = needsPath ? { filePath: target } : {};
    assert.equal(input.safeParse(path).success, false, command);
    assert.equal(
      input.safeParse({ expectedProjectId }).success,
      !needsPath,
      command,
    );
    assert.deepEqual(
      input.parse({ expectedProjectId, ...path }),
      { expectedProjectId, ...path, timeoutMs: 15_000 },
      command,
    );
  }
});

for (const [command, operation] of cases) {
  const needsPath = operation === "open" || operation === "saveAs";

  test(`${command} checks the latest project ID before acting`, async (t) => {
    const { host, source, target, calls, reads, run } = await fixture(t);
    if (operation === "open") await touch(target);
    host.before = snapshot(source, operation === "save", "c".repeat(64));
    await assert.rejects(run(command, needsPath ? target : undefined), {
      code: "PROJECT_TARGET_MISMATCH",
    });
    assert.ok(reads.length > 0);
    assert.deepEqual(calls, []);
  });

  test(`${command} previews without triggering, then verifies one native ${operation}`, async (t) => {
    const { host, source, target, calls, reads, run } = await fixture(t);
    if (operation === "open") await touch(target);
    host.before = snapshot(
      source,
      command === "save_project_as" || command === "save_project",
    );
    host.touchSource = operation === "save";
    const filePath = needsPath ? target : undefined;
    const destination = filePath ?? (operation === "save" ? source : "");
    host.after = snapshot(destination, false, "b".repeat(64));

    const preview = await run(command, filePath, true);
    assert.ok("preview" in preview && preview.preview === true);
    assert.equal(preview.wouldChange, true);
    assert.equal(preview.wrote, false);
    assert.equal(preview.undoRecords, 0);
    assert.deepEqual(calls, []);
    if (operation === "saveAs")
      await assert.rejects(stat(target), { code: "ENOENT" });

    reads.length = 0;
    const result = await run(command, filePath);
    assert.ok("outcome" in result);
    assert.equal(result.outcome, "changed");
    assert.equal(result.verified, true);
    assert.equal(result.undoRecords, 0);
    assert.equal(result.undoRequired, false);
    assert.deepEqual(result.state, host.after);
    assert.deepEqual(calls, [
      {
        operation,
        pid,
        expectedTitle: host.before.native.title,
        ...(filePath && { filePath }),
      },
    ]);
    assert.ok(reads.length >= 2);
    assert.equal(reads[0]?.pid, pid);
    assert.deepEqual(reads.at(-1), { pid, filePath: destination, timeoutMs });
  });
}

for (const command of [
  "open_project",
  "new_project",
  "close_project",
  "create_trial_project",
] as const) {
  test(`${command} refuses to leave a dirty project`, async (t) => {
    const { host, source, target, calls, run } = await fixture(t);
    host.before = snapshot(source, true);
    if (command === "open_project") await touch(target);
    const hasPath =
      command === "open_project" || command === "create_trial_project";
    await assert.rejects(run(command, hasPath ? target : undefined), {
      code: "PROJECT_UNSAVED_CHANGES",
    });
    assert.deepEqual(calls, []);
  });
}

for (const command of ["save_project_as", "create_trial_project"] as const) {
  test(`${command} never overwrites an existing destination`, async (t) => {
    const { target, calls, run } = await fixture(t);
    await touch(target);
    await assert.rejects(run(command, target), { code: "PROJECT_FILE_EXISTS" });
    assert.deepEqual(calls, []);
  });
}

test("save and trial require a named source", async (t) => {
  const { host, target, calls, run } = await fixture(t);
  host.before = snapshot("", true);
  await assert.rejects(run("save_project"), { code: "PROJECT_PATH_REQUIRED" });
  host.before = snapshot("", false);
  await assert.rejects(run("create_trial_project", target), {
    code: "PROJECT_PATH_REQUIRED",
  });
  assert.deepEqual(calls, []);
});

for (const command of [
  "save_project",
  "open_project",
  "new_project",
  "close_project",
] as const) {
  test(`${command} skips dispatch when the clean project already satisfies it`, async (t) => {
    const { host, source, calls, run } = await fixture(t);
    if (command === "new_project" || command === "close_project")
      host.before = snapshot("", false);
    const filePath = command === "open_project" ? source : undefined;
    const preview = await run(command, filePath, true);
    assert.ok("wouldChange" in preview);
    assert.equal(preview.wouldChange, false);
    const result = await run(command, filePath);
    assert.ok("outcome" in result);
    assert.equal(result.outcome, "alreadySatisfied");
    assert.equal(result.verified, true);
    assert.equal(result.wrote, false);
    assert.deepEqual(result.state, host.before);
    assert.deepEqual(calls, []);
  });
}

test("a limited driver cannot open or save as, including a trial", async (t) => {
  const { host, target, calls, run } = await fixture(t);
  host.before.native.capabilities = ["inspect", "new", "close", "save"];
  await assert.rejects(run("save_project_as", target), {
    code: "PROJECT_DRIVER_UNAVAILABLE",
  });
  await assert.rejects(run("create_trial_project", target), {
    code: "PROJECT_DRIVER_UNAVAILABLE",
  });
  await touch(target);
  await assert.rejects(run("open_project", target), {
    code: "PROJECT_DRIVER_UNAVAILABLE",
  });
  assert.deepEqual(calls, []);
});

test("file commands reject missing paths, relative paths and non-project extensions", async (t) => {
  const { target, calls, run } = await fixture(t);
  for (const command of [
    "open_project",
    "save_project_as",
    "create_trial_project",
  ] as const) {
    for (const path of [undefined, basename(target), target + ".txt"]) {
      await assert.rejects(run(command, path), { code: "INVALID_ARGUMENT" });
    }
  }
  assert.deepEqual(calls, []);
});

test("a different process, a pending dialog or unknown dirty state blocks switching", async (t) => {
  const { host, source, calls, run } = await fixture(t);
  host.before.native.pid = pid + 1;
  await assert.rejects(run("new_project"), { code: "PROJECT_TARGET_MISMATCH" });
  host.before = snapshot(source, false);
  host.before.native.modal = true;
  await assert.rejects(run("close_project"), {
    code: "PROJECT_DIALOG_PENDING",
  });
  host.before = snapshot(source, null);
  await assert.rejects(run("new_project"), { code: "PROJECT_UNSAVED_CHANGES" });
  assert.deepEqual(calls, []);
});

function unknownOutcome(code: string) {
  return (error: unknown) => {
    assert.ok(error instanceof BridgeError);
    assert.equal(error.code, code);
    assert.ok(error.details && typeof error.details === "object");
    assert.ok(
      "outcomeUnknown" in error.details &&
        error.details.outcomeUnknown === true,
    );
    assert.ok(
      "undoRequired" in error.details && error.details.undoRequired === false,
    );
    return true;
  };
}

test("a failure after native dispatch is never retried or reported as undoable", async (t) => {
  const { host, calls, run } = await fixture(t);
  host.driverError = new BridgeError(
    "Failed after dispatch",
    "PROJECT_ACTION_FAILED",
    {
      triggered: true,
      outcomeUnknown: true,
    },
  );
  await assert.rejects(
    run("close_project"),
    unknownOutcome("PROJECT_ACTION_FAILED"),
  );
  assert.equal(calls.length, 1);
});

test("a readback timeout leaves the trial outcome unknown without replaying Save As", async (t) => {
  const { host, target, calls, run } = await fixture(t);
  host.readError = new BridgeTimeoutError("Readback timed out");
  await assert.rejects(
    run("create_trial_project", target),
    unknownOutcome("BRIDGE_TIMEOUT"),
  );
  assert.equal(calls.length, 1);
});

test("a trial is unverified if the original remains active", async (t) => {
  const { host, target, calls, run } = await fixture(t);
  host.after = host.before;
  await assert.rejects(
    run("create_trial_project", target),
    unknownOutcome("PROJECT_TARGET_MISMATCH"),
  );
  assert.equal(calls.length, 1);
});

for (const condition of ["not ready", "dirty", "another process"] as const) {
  test(`opening the requested path still fails verification when readback indicates ${condition}`, async (t) => {
    const { host, target, calls, run } = await fixture(t);
    await touch(target);
    if (condition === "not ready") host.after.ready = false;
    if (condition === "dirty")
      host.after = snapshot(target, true, "b".repeat(64));
    if (condition === "another process") host.after.native.pid = pid + 1;
    await assert.rejects(
      run("open_project", target),
      unknownOutcome("PROJECT_TARGET_MISMATCH"),
    );
    assert.equal(calls.length, 1);
  });
}

test("a trial fails verification if the source timestamp changes", async (t) => {
  const { host, target, calls, run } = await fixture(t);
  host.touchSource = true;
  await assert.rejects(
    run("create_trial_project", target),
    unknownOutcome("PROJECT_SOURCE_CHANGED"),
  );
  assert.equal(calls.length, 1);
});

test("save requires a file change even after a clean readback", async (t) => {
  const { host, source, calls, run } = await fixture(t);
  host.before = snapshot(source, true);
  host.after = snapshot(source, false, "b".repeat(64));
  await assert.rejects(
    run("save_project"),
    unknownOutcome("PROJECT_SAVE_UNVERIFIED"),
  );
  assert.equal(calls.length, 1);
});
