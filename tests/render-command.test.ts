import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { renderAudio, withLease } from "../src/audio/render.js";
import { nativePanel, type PanelRequest } from "../src/audio/render-driver.js";
import { BridgeError } from "../src/errors.js";
import { failedOutcome } from "../src/v3-command-kernel.js";
import {
  pinIpcSession,
  runWithIpcRequest,
  runRenderReadback,
  IpcBudget,
} from "../src/ipc/request-context.js";
import { silence } from "./fixtures/pcm.js";

async function fixture(t: TestContext) {
  const outputDirectory = await mkdtemp(path.resolve("render-command-"));
  t.after(() => rm(outputDirectory, { recursive: true, force: true }));
  const input = {
    projectFile: path.join(outputDirectory, "test.svp"),
    outputDirectory,
    suffixes: ["Stem"],
    startSeconds: 0,
    endSeconds: 0.1,
    timeoutMs: 3000,
  };
  const host = { fileName: input.projectFile, playback: { status: "stopped" } };
  const calls: PanelRequest[] = [];
  const stop = new AbortController();
  const services = {
    lockFile: path.join(outputDirectory, "lock"),
    readHost: async () => host,
    panel: async (req: PanelRequest) => {
      calls.push(req);
      if (req.mode === "render")
        await writeFile(
          path.join(req.folder, req.prefix + "_Stem.wav"),
          silence(),
          { flag: "wx" },
        );
      return {
        ok: true as const,
        triggered: req.mode === "render",
        bypassGain: false,
        bypassEffects: true,
      };
    },
  };
  const run = (preview = false) =>
    renderAudio(input, { signal: stop.signal, preview }, services);
  return { input, host, calls, stop, services, run };
}

test("panel inspection never exports, verified files do not require project Undo", async (t) => {
  const { input, calls, run } = await fixture(t);
  const preview = await run(true);
  assert.equal(preview.outcome, "preview");
  assert.deepEqual(await readdir(input.outputDirectory), []);
  const result = await run();
  assert.ok("files" in result);
  assert.equal(result.undoRecords, 0);
  assert.equal(result.projectChanged, false);
  assert.equal(result.files[0]?.fileFingerprint.length, 64);
  assert.deepEqual(
    calls.map((c) => c.mode),
    ["inspect", "render"],
  );
  assert.notEqual(calls[0]?.prefix, calls[1]?.prefix);
});

test("identity, stopped transport, cancellation and competing lease checks precede the press", async (t) => {
  const { input, host, calls, services, run, stop } = await fixture(t);
  await withLease(services.lockFile, async () => {
    await assert.rejects(run(), { code: "BRIDGE_BUSY" });
  });
  host.fileName += ".other";
  await assert.rejects(run(), { code: "RENDER_TARGET_MISMATCH" });
  host.fileName = input.projectFile;
  host.playback.status = "playing";
  await assert.rejects(run(), { code: "TRANSPORT_NOT_STOPPED" });
  stop.abort();
  await assert.rejects(run(), { code: "BRIDGE_CANCELLED" });
  assert.equal(calls.length, 0);
  assert.deepEqual(await readdir(input.outputDirectory), []);
});

test("an uncertain press, missing export or changed project cannot yield success or a second press", async (t) => {
  for (const problem of ["timeout", "changed", "unknown", "cancel"]) {
    const { input, services, run, host, stop } = await fixture(t);
    const panel = services.panel;
    let presses = 0;
    services.panel = async (req) => {
      presses++;
      if (problem === "unknown")
        throw new BridgeError("lost reply", "RENDER_TRIGGER_FAILED", {
          outcomeUnknown: true,
        });
      if (problem === "timeout") {
        return {
          ok: true,
          triggered: true,
          bypassGain: false,
          bypassEffects: true,
        };
      }
      if (problem === "cancel") stop.abort();
      if (problem === "changed") host.fileName += ".other";
      return panel(req);
    };
    if (problem === "timeout") input.timeoutMs = 30;
    await assert.rejects(run(), (error: unknown) => {
      assert.ok(error instanceof BridgeError);
      const result = failedOutcome(error, "failed");
      assert.equal(result.undoRequired, false);
      assert.equal(result.wrote, null);
      assert.equal(result.retry, "inspect_render_outputs");
      assert.equal(result.recovery, undefined);
      assert.deepEqual(error.details, {
        partialWritePossible: true,
        outcomeUnknown: true,
        undoRequired: false,
        prefix: (error.details as { prefix: string }).prefix,
      });
      assert.match(
        (error.details as { prefix: string }).prefix,
        /^sv[a-f0-9]+$/,
      );
      return true;
    });
    assert.equal(presses, 1);
    assert.ok(!(await readdir(input.outputDirectory)).includes("lock"));
  }
});

test(
  "macOS rejects unsafe prefixes before inspecting any application",
  { skip: process.platform !== "darwin" },
  async () => {
    await assert.rejects(
      nativePanel(
        {
          mode: "inspect",
          projectFile: path.resolve("test.svp"),
          folder: process.cwd(),
          prefix: "../unsafe",
        },
        new AbortController().signal,
      ),
      (e: unknown) =>
        e instanceof BridgeError &&
        ["INVALID_ARGUMENT", "RENDER_DRIVER_UNAVAILABLE"].includes(e.code),
    );
  },
);

test("long exports retain cancellation and session identity while resetting only the readback deadline", (t) => {
  const start = Date.now();
  const now = t.mock.method(Date, "now", () => start);
  const cancel = new AbortController();
  runWithIpcRequest(cancel.signal, () => {
    const pin = { token: "expected" };
    pinIpcSession(pin);
    now.mock.mockImplementation(() => start + 40000);
    assert.throws(() => new IpcBudget(30000).check(), {
      code: "BRIDGE_TIMEOUT",
    });
    runRenderReadback(() => {
      const readback = new IpcBudget(30000);
      assert.equal(readback.session, pin);
      readback.check();
      cancel.abort();
      assert.throws(() => readback.check(), { code: "BRIDGE_CANCELLED" });
    });
  });
});
