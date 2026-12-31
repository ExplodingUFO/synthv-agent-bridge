import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { test } from "node:test";

const driver = resolve("scripts/native/project-linux.py");
const python = process.platform === "win32" ? "python" : "python3";
const flags = ["-I", "-B", "-S"];
const available = spawnSync(python, [
  ...flags,
  "-c",
  "import sys; sys.exit(sys.version_info.major != 3)",
]);
const options = {
  skip: available.status === 0 ? false : "Python 3 unavailable",
};

// Isolated interpreter, no site packages. Install the fake before loading the
// entrypoint, even for the missing-package case. No desktop or files required.
const harness = String.raw`
import runpy, sys, time, types
driver, case, expected = sys.argv[1:]
api = types.ModuleType("pyatspi")
sys.modules["pyatspi"] = None if case == "missing" else api
sys.platform = "linux"
time.sleep = lambda _: None
for key in ("ROLE_MENU_BAR", "ROLE_MENU", "ROLE_MENU_ITEM", "ROLE_FRAME",
            "ROLE_DIALOG", "ROLE_FILE_CHOOSER", "ROLE_ALERT", "STATE_MODAL",
            "STATE_ENABLED", "STATE_SENSITIVE"):
    setattr(api, key, key)
calls = []
product = "Synthesizer V Studio 2 Pro"

class Node:
    def __init__(self, role, name="", kids=(), pid=42):
        self.role, self.name, self.kids, self.pid = role, name, list(kids), pid
    @property
    def childCount(self): return len(self.kids)
    def getChildAtIndex(self, i): return self.kids[i]
    def get_process_id(self): return self.pid
    def getRole(self): return self.role
    def getState(self): return self
    def getAttributes(self):
        if self is not frame: return []
        if case == "noAttributes": raise NotImplementedError
        if self.name == product and case == "dirtyBlank": return ["modified:true"]
        if self.name == product and case == "unknownBlank": return []
        if case == "flagDirty" or (case == "lateDirty" and reads >= 2):
            return ["modified:true"]
        if case == "conflicting": return ["modified:false", "modified:true"]
        if case == "flagLost" and reads >= 2: return []
        if case == "starWins" or case in clean_cases: return ["modified:false"]
        return []
    def contains(self, state):
        if state == api.STATE_MODAL: return case == "modal"
        return case != "disabled"
    def queryAction(self):
        if case == "noAction": raise NotImplementedError
        return self
    nActions = 2 if case == "twoActions" else 1
    def getName(self, i): return "toggle" if case == "toggle" else "click"
    def doAction(self, i):
        calls.append((self.name, i))
        if case == "denied": return False
        if case == "error": raise RuntimeError("private")
        if case == "prompt": app.kids.append(Node(api.ROLE_ALERT, "Discard"))
        elif case == "exit": desktop.kids.remove(app)
        elif case == "otherFrame": app.kids = [Node(api.ROLE_FRAME, product)]
        elif case == "notBlank": frame.name = "Untitled"
        elif case == "replacement": app.kids = [Node(api.ROLE_FRAME, "作品")]
        elif case == "suffix": frame.name = "作品 - " + product
        elif case == "unexpected": frame.name = "Different"
        elif case != "unchanged":
            frame.name = {"Save": "作品", "Close Project": product, "New Project": "Untitled"}[self.name]
        return True

names = ["Save", "Save As...", "New Project", "Close Project", "Close", "Quit", "Exit", "Discard"]
if case == "quitOnly": names.remove("Close Project")
if case == "duplicate": names.append("Save Project")
menu = Node(api.ROLE_MENU, "File", [Node(api.ROLE_MENU_ITEM, name) for name in names])
if case == "foreign": menu.kids[0].pid = 43
if case == "otherMenu": menu.name = "Edit"
bar = Node(api.ROLE_MENU_BAR, kids=[menu])
clean_cases = {"clean", "lateDirty", "flagLost", "quitOnly", "exit", "otherFrame",
               "notBlank", "lateExit", "dirtyBlank", "unknownBlank"}
named = clean_cases | {"unknown", "conflicting", "flagDirty", "noAttributes"}
frame = Node(api.ROLE_FRAME, "作品.svp" if case in named else "作品*", [bar])
if case == "suffix": frame.name = "作品* - " + product
if case == "ambiguousMarker": frame.name = "作*品"
app = Node("app", product, [frame])
desktop = Node("root", kids=[Node("app", "Editor", [Node(api.ROLE_FRAME, product, pid=10)], 10), app])
if case == "twoApps": desktop.kids.append(Node("app", product, pid=43))
if case == "twoFrames": app.kids.append(Node(api.ROLE_FRAME, "作品*"))
if case == "dialog": app.kids.append(Node(api.ROLE_DIALOG, "Overwrite"))
if case == "embedded": frame.kids.append(Node(api.ROLE_FILE_CHOOSER, "Save As"))
if case == "wrongApp": app.name += " Helper"
if case == "noMenu": frame.kids.clear()

reads = 0
def get_desktop(i):
    global reads
    reads += 1
    if case == "delayedPrompt" and reads == 4:
        app.kids.append(Node(api.ROLE_ALERT, "Overwrite"))
    if case == "lateExit" and reads == 4: desktop.kids.remove(app)
    if reads == 2:
        if case == "rename": frame.name = "Changed"
        if case == "lateDialog": app.kids.append(Node(api.ROLE_FILE_CHOOSER))
        if case == "swap": menu.kids[0] = Node(api.ROLE_MENU_ITEM, "Save")
    return desktop

api.Registry = types.SimpleNamespace(getDesktop=get_desktop)
runpy.run_path(driver, run_name="__main__")
assert calls == ([(expected, 0)] if expected else []), calls
`;

function invoke(input: unknown, scenario = "normal", action = "") {
  const result = spawnSync(
    python,
    [...flags, "-c", harness, driver, scenario, action],
    {
      encoding: "utf8",
      input: typeof input === "string" ? input : JSON.stringify(input),
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout.trim().split("\n").length, 1);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

const inspect = { operation: "inspect" };
const save = { operation: "save", pid: 42, expectedTitle: "作品*" };
const failure = (code: string, triggered = false) => ({
  ok: false,
  code,
  triggered,
});
const unavailable = failure("PROJECT_DRIVER_UNAVAILABLE");
const mismatch = failure("PROJECT_TARGET_MISMATCH");

test(
  "Linux driver rejects malformed and unguarded requests before probing",
  options,
  () => {
    for (const input of [
      "{",
      "[]",
      '{"operation":"save","operation":"inspect"}',
      { operation: "quit" },
      { operation: "new", pid: 42 },
      { operation: "close", expectedTitle: "作品*" },
      { ...save, pid: true },
      { ...save, pid: 0 },
      { ...save, expectedTitle: "" },
      { ...save, force: true },
      { ...save, operation: "open" },
      { ...save, operation: "saveAs", filePath: "relative" },
    ]) {
      assert.deepEqual(invoke(input, "missing"), failure("INVALID_ARGUMENT"));
    }
  },
);

test(
  "Linux inspection requires a unique application and frame, and honors PID",
  options,
  () => {
    assert.deepEqual(invoke(inspect, "missing"), unavailable);
    assert.deepEqual(invoke(inspect, "wrongApp"), unavailable);
    assert.deepEqual(invoke(inspect, "twoApps"), mismatch);
    assert.deepEqual(invoke(inspect, "twoFrames"), mismatch);
    assert.deepEqual(invoke({ ...inspect, pid: 10 }), mismatch);
    assert.deepEqual(invoke({ ...inspect, pid: 42 }, "twoApps"), {
      ok: true,
      triggered: false,
      pid: 42,
      title: "作品*",
      dirty: true,
      modal: false,
      capabilities: ["inspect", "save"],
    });
  },
);

test(
  "Linux capabilities omit ambiguous, unsupported and unscoped commands",
  options,
  () => {
    for (const scenario of [
      "noMenu",
      "otherMenu",
      "disabled",
      "duplicate",
      "foreign",
      "twoActions",
      "toggle",
      "noAction",
    ]) {
      assert.deepEqual(
        invoke(inspect, scenario).capabilities,
        ["inspect"],
        scenario,
      );
      assert.deepEqual(invoke(save, scenario), unavailable, scenario);
    }
    for (const operation of ["open", "saveAs"]) {
      const request = {
        ...save,
        operation,
        filePath: "/synthetic/example.svp",
      };
      assert.deepEqual(invoke(request), unavailable);
      assert.deepEqual(invoke({ ...request, pid: 10 }), mismatch);
    }
  },
);

test(
  "Linux menu actions guard the exact title and stop at dialogs",
  options,
  () => {
    assert.deepEqual(invoke({ ...save, expectedTitle: "作品" }), mismatch);
    assert.deepEqual(invoke(save, "rename"), mismatch);
    assert.deepEqual(invoke(save, "swap"), mismatch);
    assert.deepEqual(invoke(inspect, "ambiguousMarker").capabilities, [
      "inspect",
    ]);
    for (const scenario of ["modal", "dialog", "embedded", "lateDialog"]) {
      assert.deepEqual(
        invoke(save, scenario),
        failure("PROJECT_DIALOG_PENDING"),
      );
    }
    const state = invoke(inspect, "dialog");
    assert.equal(state.modal, true);
    assert.deepEqual(state.capabilities, ["inspect"]);
    assert.deepEqual(
      invoke(save, "prompt", "Save"),
      failure("PROJECT_DIALOG_PENDING", true),
    );
    assert.deepEqual(
      invoke(save, "delayedPrompt", "Save"),
      failure("PROJECT_DIALOG_PENDING", true),
    );
  },
);

test(
  "Linux driver distinguishes dispatch from a verified title transition",
  options,
  () => {
    assert.deepEqual(
      invoke(save, "denied", "Save"),
      failure("PROJECT_ACTION_FAILED", true),
    );
    assert.deepEqual(
      invoke(save, "replacement", "Save"),
      failure("PROJECT_TARGET_MISMATCH", true),
    );
    for (const scenario of ["error", "unexpected", "unchanged"]) {
      assert.deepEqual(
        invoke(save, scenario, "Save"),
        failure("PROJECT_ACTION_FAILED", true),
      );
    }
    assert.deepEqual(invoke(save, "normal", "Save"), {
      ok: true,
      triggered: true,
      pid: 42,
      title: "作品",
      dirty: null,
      modal: false,
      capabilities: ["inspect"],
    });
    const suffix = " - Synthesizer V Studio 2 Pro";
    assert.equal(
      invoke({ ...save, expectedTitle: "作品*" + suffix }, "suffix", "Save")
        .title,
      "作品" + suffix,
    );
  },
);

const named = { pid: 42, expectedTitle: "作品.svp" };

test(
  "Linux switching needs explicit clean evidence at inspection and dispatch",
  options,
  () => {
    for (const scenario of [
      "unknown",
      "noAttributes",
      "conflicting",
      "flagDirty",
      "normal",
      "starWins",
    ]) {
      const state = invoke(inspect, scenario);
      assert.notEqual(state.dirty, false, scenario);
      assert.deepEqual(
        state.capabilities,
        state.title === "作品*" ? ["inspect", "save"] : ["inspect"],
      );
      for (const operation of ["new", "close"]) {
        assert.deepEqual(
          invoke({ ...named, expectedTitle: state.title, operation }, scenario),
          unavailable,
        );
      }
    }
    for (const scenario of ["lateDirty", "flagLost"]) {
      for (const operation of ["new", "close"]) {
        assert.deepEqual(
          invoke({ ...named, operation }, scenario),
          unavailable,
        );
      }
    }
    const state = invoke(inspect, "clean");
    assert.equal(state.dirty, false);
    assert.deepEqual(state.capabilities, ["inspect", "new", "close"]);
    assert.equal(
      invoke({ ...named, operation: "new" }, "clean", "New Project").title,
      "Untitled",
    );
  },
);

test(
  "Linux close requires Close Project and a stable blank in the original window",
  options,
  () => {
    const close = { ...named, operation: "close" };
    assert.deepEqual(invoke(close, "quitOnly"), unavailable);
    for (const scenario of ["notBlank", "dirtyBlank", "unknownBlank"]) {
      assert.deepEqual(
        invoke(close, scenario, "Close Project"),
        failure("PROJECT_ACTION_FAILED", true),
      );
    }
    for (const scenario of ["exit", "lateExit", "otherFrame"]) {
      assert.deepEqual(
        invoke(close, scenario, "Close Project"),
        failure("PROJECT_TARGET_MISMATCH", true),
      );
    }
    const result = invoke(close, "clean", "Close Project");
    assert.equal(result.ok, true);
    assert.equal(result.pid, 42);
    assert.equal(result.title, "Synthesizer V Studio 2 Pro");
    assert.deepEqual(result.capabilities, ["inspect", "new"]);
  },
);
