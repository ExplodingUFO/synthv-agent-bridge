import { createHash } from "node:crypto";
import { acousticsRequest } from "../src/actions/acoustics.js";
import { analyzeVocalAcoustics } from "../src/audio/acoustics.js";
import { silence } from "./fixtures/pcm.js";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { runLoop } from "../src/loop/engine.js";
import { loopSchema, type Call } from "../src/loop/contract.js";
import { iterationSchema } from "../src/actions/iteration.js";
import { planIteration } from "../src/audio/iteration.js";
import { BridgeError } from "../src/errors.js";

function fixture() {
  const config = loopSchema.parse({
    projectFile: path.resolve("fixture.svp"),
    outputDirectory: path.resolve("renders"),
    rightsConfirmed: true,
    suffix: "Voice",
    startSeconds: 0,
    endSeconds: 0.1,
    reference: {
      filePath: path.resolve("reference.wav"),
      startSeconds: 0,
      endSeconds: 0.1,
    },
    target: { kind: "gain", trackIndex: 1, trackName: "Voice" },
    controls: { min: -5, max: 3, resolution: 0.25, maxStep: 2, probeStep: -1 },
    goals: [{ metric: "rmsDeltaDb", tolerance: 0.01 }],
    minVoicedCoverage: 0.7,
    maxTrials: 5,
  });
  const options = {
    apply: true,
    restore: false,
    signal: new AbortController().signal,
    emit: (_row: Record<string, unknown>) => {},
  };
  const state = {
    gain: 0,
    renders: 0,
    writes: [] as number[],
    identity: "A",
    previewed: "",
    read: 0,
    session: "test",
    stopped: true,
    bypass: false,
  };
  const call: Call = async (tool, input) => {
    const args = input.args as Record<string, unknown>;
    if (tool === "sv_status")
      return {
        connected: true,
        fresh: true,
        coherence: { state: "matched", writesAllowed: true },
        status: {
          sessionToken: state.session,
          projectFile: config.projectFile,
          executorBuildId: "build",
        },
      };
    if (tool === "sv_describe")
      return {
        context: { targetId: state.identity, mode: "writeIntent" },
        actions: [{ allowedByClient: true }],
      };
    switch (input.action) {
      case "get_project_info":
        return {
          fileName: config.projectFile,
          playback: { status: state.stopped ? "stopped" : "playing" },
        };
      case "get_track_mixer":
        return {
          gainDecibel: state.gain,
          trackName: "Voice",
          contextId: String(++state.read),
        };
      case "detect_vocal_pitch":
        return { fileFingerprint: "a".repeat(64), voicedFrames: 5 };
      case "set_track_mixer":
        assert.equal(input.contextId, String(state.read));
        if (input.preview) {
          state.previewed = String(input.contextId);
          return { wrote: false, undoRecords: 0 };
        }
        assert.equal(input.contextId, state.previewed);
        state.previewed = "";
        state.gain = Number(args.gainDecibel);
        state.writes.push(state.gain);
        return { verified: true, undoRecords: 1, outcome: "changed" };
      case "render_audio": {
        const settings = { bypassGain: state.bypass, bypassEffects: false };
        if (input.preview) return { ...settings, wrote: false, undoRecords: 0 };
        state.renders++;
        return {
          ...settings,
          verified: true,
          files: [
            {
              filePath: path.resolve("render.wav"),
              fileFingerprint: "b".repeat(64),
            },
          ],
        };
      }
      case "compare_vocal_performance":
        assert.equal(
          (args.reference as Record<string, unknown>).expectedFileFingerprint,
          "a".repeat(64),
        );
        assert.equal(
          typeof (args.candidate as Record<string, unknown>)
            .expectedFileFingerprint,
          "string",
        );
        return {
          quality: {
            canUseFor: {
              pitch: "yes",
              rhythm: "yes",
              dynamics: "yes",
              diction: "review",
            },
          },
          summary: {
            rmsDeltaDb: state.gain + 3,
            pitchPairCount: 5,
            referenceVoicedCoverage: 1,
            candidateVoicedCoverage: 1,
          },
        };
      case "plan_vocal_iteration":
        return planIteration(iterationSchema.parse(args));
      default:
        throw new Error("Unexpected call");
    }
  };
  return { call, state, config, options };
}

test("preview checks availability and reference without triggering the panel or changing a project", async () => {
  const { call, state, config, options } = fixture();
  const result = await runLoop(config, call, { ...options, apply: false });
  assert.equal(result.outcome, "preview");
  assert.equal(state.renders, 0);
  assert.deepEqual(state.writes, []);
});
test("one baseline, guarded probes, verified convergence and optional restoration", async () => {
  for (const restore of [false, true]) {
    const { call, state, config, options } = fixture();
    const result = await runLoop(config, call, { ...options, restore });
    assert.ok("bestValue" in result);
    assert.equal(result.bestValue, -3);
    assert.equal(state.renders, 3);
    assert.deepEqual(state.writes, restore ? [-1, -3, 0] : [-1, -3]);
    assert.equal(result.converged, true);
  }
});
test("the winning earlier trial must reproduce its improvement when re-applied", async () => {
  const { call, state, config, options } = fixture();
  config.maxTrials = 3;
  const intercept: Call = async (tool, input) => {
    const result = await call(tool, input);
    if (input.action === "compare_vocal_performance") {
      const summary = (result as { summary: Record<string, unknown> }).summary;
      summary.rmsDeltaDb = [3, 2, 4, 2][state.renders - 1];
    }
    return result;
  };
  const result = await runLoop(config, intercept, options);
  assert.ok("bestValue" in result);
  assert.equal(result.bestValue, -1);
  assert.equal(result.confirmation?.value, -1);
  assert.equal(state.renders, 4);
  assert.equal(state.gain, -1);
});
test("an unverified trial restores only an unchanged, known target", async () => {
  for (const replace of [false, true]) {
    const { call, state, config, options } = fixture();
    const failing: Call = async (tool, input) => {
      if (input.action === "compare_vocal_performance" && state.renders === 2) {
        if (replace) state.identity = "B";
        throw new BridgeError("file changed", "AUDIO_FILE_CHANGED");
      }
      return call(tool, input);
    };
    await assert.rejects(
      runLoop(config, failing, options),
      replace ? /safely restore/ : /file changed/,
    );
    assert.deepEqual(state.writes, replace ? [-1] : [-1, 0]);
  }
});
test("stopped transport, unchanged session, active gain and adequate voiced coverage are required", async () => {
  for (const problem of ["transport", "session", "bypass", "coverage"]) {
    const { call, state, config, options } = fixture();
    if (problem === "transport") state.stopped = false;
    if (problem === "bypass") state.bypass = true;
    const guarded: Call = async (tool, input) => {
      const result = await call(tool, input);
      if (problem === "session" && input.action === "detect_vocal_pitch")
        state.session = "new";
      if (
        problem === "coverage" &&
        input.action === "compare_vocal_performance"
      )
        return {
          quality: {
            canUseFor: {
              pitch: "yes",
              rhythm: "yes",
              dynamics: "yes",
              diction: "review",
            },
          },
          summary: {
            rmsDeltaDb: 0,
            pitchPairCount: 5,
            referenceVoicedCoverage: 0.1,
            candidateVoicedCoverage: 1,
          },
        };
      return result;
    };
    if (problem === "coverage") {
      const result = await runLoop(config, guarded, options);
      assert.ok("reason" in result);
      assert.equal(result.reason, "noSupportedData");
    } else await assert.rejects(runLoop(config, guarded, options));
    assert.equal(state.writes.length, 0);
    assert.equal(state.renders, problem === "coverage" ? 1 : 0);
  }
});

async function temp(t: TestContext) {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), "loop-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("auto mode only hands off unavailable previews, never an ambiguous press", async (t) => {
  const { call, state, config, options } = fixture();
  config.outputDirectory = await temp(t);
  const fallback: Call = async (tool, input) => {
    if (input.action === "render_audio" && tool === "sv_command")
      throw new BridgeError("unavailable", "RENDER_DRIVER_UNAVAILABLE");
    return call(tool, input);
  };
  const dry = await runLoop(config, fallback, { ...options, apply: false });
  assert.equal(dry.driver, "desktop");
  const uncertain: Call = async (tool, input) => {
    if (input.action === "render_audio" && !input.preview)
      throw new BridgeError("unknown", "RENDER_TRIGGER_FAILED");
    return call(tool, input);
  };
  await assert.rejects(runLoop(config, uncertain, options), /unknown/);
  assert.equal(state.writes.length, 0);
});

test("desktop handoff resumes on a fresh matching WAV without invoking native controls", async (t) => {
  const { call, config, options, state } = fixture();
  config.driver = "desktop";
  config.maxTrials = 1;
  config.outputDirectory = await temp(t);
  const writes: Promise<void>[] = [];
  const result = await runLoop(config, call, {
    ...options,
    emit: (row) => {
      if (row.event !== "renderPending") return;
      const wave = silence();
      writes.push(
        writeFile(
          path.join(config.outputDirectory, String(row.prefix) + "_Voice.wav"),
          wave,
          { flag: "wx" },
        ),
      );
    },
  });
  await Promise.all(writes);
  assert.equal(writes.length, 1);
  assert.equal(result.driver, "desktop");
  assert.equal(state.renders, 0);
  assert.equal(state.writes.length, 0);
});

test("a probe leaves room for verification and recovery under a limited write policy", async () => {
  const { call, config, options, state } = fixture();
  const limited: Call = async (tool, input) => {
    const payload = await call(tool, input);
    return tool === "sv_status"
      ? {
          ...(payload as object),
          access: { remainingWrites: 3 - state.renders - state.writes.length },
        }
      : payload;
  };
  await assert.rejects(runLoop(config, limited, options), /budget/);
  assert.deepEqual(state.writes, []);
  assert.equal(state.renders, 1);
});

test("cancellation restores known edits and an ambiguous write requires inspection", async () => {
  for (const ambiguous of [false, true]) {
    const { call, config, options, state } = fixture();
    const stop = new AbortController();
    const changed: Call = async (tool, input) => {
      const result = await call(tool, input);
      if (
        input.action === "set_track_mixer" &&
        !input.preview &&
        state.writes.length === 1
      ) {
        if (ambiguous) throw new BridgeError("lost response", "BRIDGE_TIMEOUT");
        stop.abort();
      }
      return result;
    };
    await assert.rejects(
      runLoop(config, changed, { ...options, signal: stop.signal }),
      ambiguous ? /Unverified write/ : /cancelled/,
    );
    assert.deepEqual(state.writes, ambiguous ? [-1] : [-1, 0]);
  }
});

for (const afterProbe of [true, false])
  test(
    "quality blocks disputed pitch" +
      (afterProbe ? " after the probe" : " at baseline"),
    async () => {
      const { call, state, config, options } = fixture();
      config.goals = [
        { metric: "pitchOffsetCents", tolerance: 1, weight: 1, target: 0 },
      ];
      const ambiguous: Call = async (tool, input) => {
        const response = await call(tool, input);
        if (input.action !== "compare_vocal_performance") return response;
        assert.equal((input.args as Record<string, unknown>).quality, true);
        const r = response as {
          summary: Record<string, unknown>;
          quality: { canUseFor: Record<string, string> };
        };
        const blocked = !afterProbe || state.renders > 1;
        r.quality.canUseFor.pitch = blocked ? "review" : "yes";
        r.summary.pitchOffsetCents = blocked ? 1200 : 20;
        return {
          ...r,
          rawAndFiltered: {
            transposeSemitones: null,
            filtered: {
              pitchPairs: 5,
              coverage: 1,
              pitchOffsetCents: r.summary.pitchOffsetCents,
              pitchMaeCents: 20,
              pitchRmseCents: 20,
            },
          },
        };
      };
      const result = await runLoop(config, ambiguous, options);
      assert.ok("reason" in result);
      assert.equal(result.reason, "referenceReview");
      assert.equal(state.writes.length, afterProbe ? 2 : 0);
      assert.equal(state.gain, 0);
    },
  );

test("an ambiguous octave does not suppress an independently usable level target", async () => {
  const { call, state, config, options } = fixture();
  const honest: Call = async (tool, input) => {
    const r = await call(tool, input);
    if (input.action === "compare_vocal_performance")
      (
        r as { quality: { canUseFor: Record<string, string> } }
      ).quality.canUseFor.pitch = "review";
    return r;
  };
  await runLoop(config, honest, options);
  assert.equal(state.gain, -3);
});

function protectedFixture() {
  const f = fixture();
  f.config.goals[0]!.metric = "exprDynamicsSpanDeltaDb";
  f.config.timbreGuard = { maxDistanceDb: 1, maxP90Db: 2, minCoverage: 0.7 };
  const trail: number[] = [];
  const service =
    (evidence: (iteration: number) => Record<string, unknown>): Call =>
    async (tool, input) => {
      const r = await f.call(tool, input);
      if (input.action === "render_audio" && !input.preview)
        return {
          ...(r as object),
          files: [
            {
              filePath: path.resolve("take" + f.state.renders + ".wav"),
              fileFingerprint: String(f.state.renders).repeat(64),
            },
          ],
        };
      if (input.action !== "compare_vocal_performance") return r;
      const args = input.args as Record<string, unknown>;
      assert.equal(args.expression, true);
      const original = args.timbreBaseline as Record<string, unknown>;
      assert.equal(original.expectedFileFingerprint, "1".repeat(64));
      assert.equal(original.filePath, path.resolve("take1.wav"));
      trail.push(f.state.gain);
      return {
        ...(r as object),
        expression: {
          metrics: { exprDynamicsSpanDeltaDb: f.state.gain + 3 },
          coverage: {
            pitchPairs: 5,
            pitchFraction: 1,
            dynamicsPairs: 5,
            dynamicsFraction: 1,
            voicedPairs: 5,
            voicedFraction: 1,
          },
        },
        timbre: {
          baselineFingerprint: "1".repeat(64),
          distanceDb: 0.4,
          p90Db: 0.7,
          reliable: true,
          reasons: [],
          coverage: 0.9,
          ...evidence(f.state.renders),
        },
      };
    };
  return { ...f, service, trail };
}
test("expression optimization uses the original candidate's fingerprint for every trial", async () => {
  const { config, options, service, state, trail } = protectedFixture();
  const result = await runLoop(
    config,
    service(() => ({})),
    options,
  );
  assert.ok("trials" in result);
  assert.equal(result.reason, "converged");
  assert.equal(state.gain, -3);
  assert.deepEqual(trail, [0, -1, -3]);
});
for (const [reason, evidence] of Object.entries({
  "high mean": { distanceDb: 1.1 },
  "local drift": { p90Db: 3 },
  "low coverage": { coverage: 0.6 },
  indeterminate: { distanceDb: null, reliable: false },
})) {
  test("reject an otherwise improved probe for " + reason, async () => {
    const { config, options, service, state } = protectedFixture();
    const result = await runLoop(
      config,
      service((i) => (i === 2 ? evidence : {})),
      options,
    );
    assert.ok("trials" in result);
    assert.equal(result.reason, "timbreReview");
    assert.deepEqual(state.writes, [-1, 0]);
    assert.equal(result.trials[1]!.metrics.exprDynamicsSpanDeltaDb, null);
  });
}
test("a protected winner must pass its new rendering after drifting past the best trial", async () => {
  const { config, options, service, state } = protectedFixture();
  await assert.rejects(
    runLoop(
      config,
      service((i) => (i >= 3 ? { p90Db: 10 } : {})),
      options,
    ),
    /did not reproduce/,
  );
  assert.deepEqual(state.writes, [-1, -3, -1, 0]);
});
test("a different baseline on a probe fails closed and restores the known control", async () => {
  const { config, options, service, state } = protectedFixture();
  await assert.rejects(
    runLoop(
      config,
      service((i) => (i > 1 ? { baselineFingerprint: "9".repeat(64) } : {})),
      options,
    ),
    /original singer evidence/,
  );
  assert.deepEqual(state.writes, [-1, 0]);
});

test("intentional octaves use the filtered transposed residual instead of the raw 1200 cents", async () => {
  const { config, options, call, state } = fixture();
  config.transposeSemitones = 12;
  config.goals = [
    { metric: "pitchOffsetCents", target: 0, tolerance: 1, weight: 1 },
  ];
  const result = await runLoop(
    config,
    async (tool, input) => {
      const r = await call(tool, input);
      if (input.action !== "compare_vocal_performance") return r;
      assert.equal(
        (input.args as Record<string, unknown>).transposeSemitones,
        12,
      );
      const base = r as { summary: Record<string, unknown> };
      return {
        ...base,
        summary: { ...base.summary, pitchOffsetCents: 1200.01 },
        rawAndFiltered: {
          transposeSemitones: 12,
          filtered: {
            pitchPairs: 5,
            coverage: 1,
            pitchOffsetCents: 0.01,
            pitchMaeCents: 0.01,
            pitchRmseCents: 0.01,
          },
        },
      };
    },
    options,
  );
  assert.ok("trials" in result);
  assert.equal(result.reason, "converged");
  assert.deepEqual(state.writes, []);
});
for (const at of [1, 2, 4]) {
  test(
    "a full raw pitch grid cannot replace missing expression evidence at render " +
      at,
    async () => {
      const { config, options, service, state } = protectedFixture();
      const call = service((i) => (i === 3 ? { distanceDb: 5 } : {}));
      const invoke: Call = async (tool, input) => {
        const result = await call(tool, input);
        if (
          input.action === "compare_vocal_performance" &&
          state.renders === at
        ) {
          const { coverage } = (
            result as { expression: { coverage: Record<string, number> } }
          ).expression;
          coverage.dynamicsPairs = 2;
          coverage.dynamicsFraction = 0.4;
        }
        return result;
      };
      const run = runLoop(config, invoke, options);
      if (at === 4) await assert.rejects(run, /did not reproduce/);
      else {
        const r = await run;
        assert.ok("reason" in r);
        assert.equal(
          r.reason,
          at === 1 ? "noSupportedData" : "referenceReview",
        );
      }
      assert.equal(state.gain, 0);
    },
  );
}

test("review-only windows cannot rescue a trial that loses reference quality", async () => {
  const { config, options, service, state } = protectedFixture();
  const call = service(() => ({}));
  const invoke: Call = async (tool, input) => {
    const output = await call(tool, input);
    if (input.action === "compare_vocal_performance" && state.renders === 2) {
      const row = output as {
        quality: { canUseFor: { dynamics: string } };
        expression: Record<string, unknown>;
      };
      row.quality.canUseFor.dynamics = "review";
      row.expression.reviewWindows = [
        { reviewOnly: true, pairs: 200, dynamicsShapeMaeDb: 0 },
      ];
    }
    return output;
  };
  const result = await runLoop(config, invoke, options);
  assert.ok("reason" in result);
  assert.equal(result.reason, "referenceReview");
  assert.equal(state.gain, 0);
});

function vectorFixture() {
  const f = fixture();
  if (!("controls" in f.config)) throw Error("Expected scalar fixture");
  const { controls, ...common } = f.config;
  const config = loopSchema.parse({
    ...common,
    target: {
      kind: "groupVoice",
      trackIndex: 1,
      trackName: "Voice",
      groupIndex: 1,
    },
    variables: ["x", "y"].map((name) => ({
      name,
      min: 0,
      max: 0.3,
      step: 0.1,
    })),
    holdouts: [{ startSeconds: 2, endSeconds: 2.1, referenceStartSeconds: 4 }],
    maxTrials: 8,
  });
  const params = { x: 0, y: 0, untouched: 42 };
  const history: unknown[] = [];
  let reads = 0,
    held = 0;
  const call: Call = async (tool, input) => {
    const args = input.args as Record<string, unknown>;
    switch (input.action) {
      case "get_track_notes":
        return {
          projectFile: config.projectFile,
          track: { name: "Voice", bounced: true },
          groups: [],
        };
      case "get_group_voice":
        return { contextId: String(++reads), parameters: { ...params } };
      case "set_group_voice": {
        assert.equal(input.contextId, String(reads));
        const update = args.parameters as Record<string, number>;
        assert.deepEqual(Object.keys(update).sort(), ["x", "y"]);
        if (input.preview) {
          f.state.previewed = String(reads);
          return { wrote: false, undoRecords: 0 };
        }
        assert.equal(f.state.previewed, input.contextId);
        history.push(update);
        params.x = Math.fround(update.x!);
        params.y = Math.fround(update.y!);
        return { verified: true, undoRecords: 1, outcome: "changed" };
      }
      case "compare_vocal_performance": {
        const { startSeconds } = args.candidate as { startSeconds: number };
        if (startSeconds === 2) {
          held++;
          assert.equal(
            (args.reference as { startSeconds: number }).startSeconds,
            4,
          );
        }
        const result = (await f.call(tool, input)) as {
          summary: { rmsDeltaDb: number };
        };
        result.summary.rmsDeltaDb =
          Math.abs(0.1 - params.x) + Math.abs(0.1 - params.y);
        return result;
      }
      case "plan_vocal_iteration": {
        assert.equal(held, 0);
        const { jointIterationSchema, planJointIteration } = await import(
          "../src/actions/joint-iteration.js"
        );
        return planJointIteration(jointIterationSchema.parse(args));
      }
      default:
        return f.call(tool, input);
    }
  };
  return {
    ...f,
    config,
    call,
    params,
    history,
    get held() {
      return held;
    },
  };
}

test("joint trials repeat the baseline, group parameters in one write and confirm on untouched phrases", async () => {
  const f = vectorFixture();
  const result = await runLoop(f.config, f.call, f.options);
  assert.ok("reason" in result);
  assert.equal(result.reason, "converged");
  assert.equal(f.held, 1);
  assert.equal(result.trials.length, 5);
  assert.equal(f.state.renders, 6);
  assert.equal(result.projectWrites, 3);
  assert.deepEqual(result.bestValue, { x: 0.1, y: 0.1 });
  assert.equal(f.params.untouched, 42);
});
test("failed holdout restores both parameters without feeding its metrics into the planner", async () => {
  const f = vectorFixture();
  const call: Call = async (tool, input) => {
    const r = await f.call(tool, input);
    if (input.action === "compare_vocal_performance" && f.held)
      (r as { summary: { rmsDeltaDb: number } }).summary.rmsDeltaDb = 1;
    return r;
  };
  const r = await runLoop(f.config, call, f.options);
  assert.ok("reason" in r);
  assert.equal(r.reason, "holdoutReview");
  assert.equal(r.converged, false);
  assert.deepEqual(r.retainedValue, { x: 0, y: 0 });
  assert.equal(f.history.length, 4);
});
test("unexpected changes to unselected group values prohibit blind vector recovery", async () => {
  const f = vectorFixture();
  const call: Call = async (tool, input) => {
    const r = await f.call(tool, input);
    if (input.action === "render_audio" && f.history.length)
      f.params.untouched++;
    return r;
  };
  await assert.rejects(
    runLoop(f.config, call, f.options),
    /Cannot safely restore/,
  );
  assert.equal(f.history.length, 1);
});
test("joint baseline rejects ambiguous control names and holdout overlaps on either clock", () => {
  const { config } = vectorFixture();
  assert.ok("variables" in config);
  for (const patch of [
    { variables: [config.variables[0], config.variables[0]] },
    {
      holdouts: [
        { startSeconds: 0.01, endSeconds: 1, referenceStartSeconds: 2 },
      ],
    },
    {
      holdouts: [
        { startSeconds: 2, endSeconds: 3, referenceStartSeconds: 0.01 },
      ],
    },
    {
      variables: [
        ...config.variables,
        { name: "__proto__", min: 0, max: 1, step: 1 },
      ],
    },
  ])
    assert.equal(loopSchema.safeParse({ ...config, ...patch }).success, false);
});

test("abort during the vector preview prevents a commit but keeps recovery available", async () => {
  const f = vectorFixture(),
    controller = new AbortController();
  const call: Call = async (tool, input) => {
    const result = await f.call(tool, input);
    if (
      input.action === "set_group_voice" &&
      input.preview &&
      f.history.length === 1
    )
      controller.abort();
    return result;
  };
  await assert.rejects(
    runLoop(f.config, call, { ...f.options, signal: controller.signal }),
    /cancelled/,
  );
  assert.deepEqual(f.history, [
    { x: 0.1, y: 0 },
    { x: 0, y: 0 },
  ]);
});
test("a converged baseline still has to pass the held-out window", async () => {
  const f = vectorFixture();
  f.params.x = f.params.y = 0.1;
  const call: Call = async (tool, input) => {
    const result = await f.call(tool, input);
    if (input.action === "compare_vocal_performance" && f.held)
      (result as { summary: { rmsDeltaDb: number } }).summary.rmsDeltaDb = 1;
    return result;
  };
  const r = await runLoop(f.config, call, f.options);
  assert.ok("reason" in r);
  assert.equal(r.reason, "holdoutReview");
  assert.equal(r.converged, false);
  assert.equal(f.history.length, 0);
});
test("confirming a current joint winner reserves only its render and recovery", async () => {
  const f = vectorFixture();
  const call: Call = async (tool, input) => {
    const result = await f.call(tool, input);
    if (tool === "sv_status")
      return {
        ...(result as object),
        access: { remainingWrites: f.state.renders >= 5 ? 2 : 10 },
      };
    return result;
  };
  const r = await runLoop(f.config, call, f.options);
  assert.ok("reason" in r);
  assert.equal(r.reason, "converged");
  assert.equal(f.held, 1);
});

test("acoustic goals require reliable paired evidence and a confirmed dry render", async () => {
  for (const failure of [
    "none",
    "weak",
    "conflict",
    "review",
    "changed",
    "octave",
    "pitchReview",
    "fewPitchPairs",
    "alignment",
    "fx",
    "lostEvidence",
    "noAdmission",
    "replay",
  ]) {
    const f = protectedFixture();
    const plan = {
      ...f.config,
      matchScope: "sameLyrics",
      referenceKind: "solo",
      candidateKind: "drySolo",
      reference: { ...f.config.reference, startSeconds: 2, endSeconds: 2.1 },
      goals: [...f.config.goals, { metric: "hnrDeltaDb", tolerance: 0.1 }],
    };
    const config = loopSchema.parse(plan);
    for (const invalid of [
      { referenceKind: "layered" },
      { candidateKind: undefined },
      { driver: "desktop" },
      { timbreGuard: undefined },
      { minVoicedCoverage: 0 },
    ])
      assert.equal(
        loopSchema.safeParse({ ...plan, ...invalid }).success,
        false,
      );
    const service = f.service(() => ({}));
    let calls = 0;
    const call: Call = async (tool, input) => {
      if (input.action === "analyze_vocal_acoustics") {
        calls++;
        const {
          source,
          reference,
          pairedFeedback,
          limit,
          startSeconds,
          endSeconds,
        } = acousticsRequest.parse(input.args);
        assert.equal(limit, 0);
        assert.equal(pairedFeedback?.referenceStartSeconds, 2);
        assert.equal(reference?.expectedFileFingerprint, "a".repeat(64));
        assert.equal(
          source.expectedFileFingerprint,
          String(f.state.renders).repeat(64),
        );
        const side = { kind: "solo", frameCount: 10, warnings: [] };
        return {
          requiresReview:
            failure === "review" || (failure === "lostEvidence" && calls > 1),
          startSeconds,
          endSeconds,
          reference: {
            ...side,
            fileFingerprint: reference.expectedFileFingerprint,
          },
          source: {
            ...side,
            warnings: failure === "conflict" ? ["stereoPitchConflict"] : [],
            fileFingerprint:
              failure === "changed"
                ? "unexpected"
                : source.expectedFileFingerprint,
          },
          comparison: {
            direction: "sourceMinusReference",
            paired: {
              referenceStartSeconds: 2,
              usablePairs: failure === "weak" ? 1 : 9,
              coverage: 0.9,
              canUseForFeedback: failure !== "noAdmission",
              deltas: {
                hnrDeltaDb:
                  3 +
                  f.state.gain +
                  (failure === "replay" && calls === 4 ? 1 : 0),
              },
            },
          },
        };
      }
      const r = (await service(tool, input)) as Record<string, unknown>;
      if (input.action === "render_audio")
        return { ...r, bypassEffects: failure !== "fx" };
      if (input.action !== "compare_vocal_performance") return r;
      return {
        ...r,
        quality: {
          timeAlignment: failure === "alignment" ? "review" : "consistent",
          voiceReliability:
            failure === "octave" ? "octaveMismatchCandidate" : "consistent",
          canUseFor: {
            pitch: failure === "pitchReview" ? "review" : "yes",
            diction: "yes",
            dynamics: "yes",
            rhythm: "yes",
          },
        },
        rawAndFiltered: {
          transposeSemitones: null,
          filtered: {
            pitchPairs: failure === "fewPitchPairs" ? 1 : 9,
            coverage: 0.9,
            pitchOffsetCents: 0,
            pitchMaeCents: 0,
            pitchRmseCents: 0,
          },
        },
      };
    };
    if (failure === "replay") {
      await assert.rejects(
        runLoop(config, call, f.options),
        /did not reproduce/,
      );
      assert.deepEqual(f.state.writes, [-1, -3, 0]);
      continue;
    }
    if (failure === "changed" || failure === "fx") {
      await assert.rejects(
        runLoop(config, call, f.options),
        failure === "fx" ? /effect bypass/ : /another file/,
      );
    } else {
      const result = await runLoop(config, call, f.options);
      assert.ok("trials" in result);
      assert.equal(
        result.reason,
        failure === "none" ? "converged" : "referenceReview",
        failure,
      );
      if (failure === "none") {
        assert.equal(calls, f.state.renders);
        assert.ok(result.confirmation);
        assert.equal(result.trials[0]!.metrics.hnrDeltaDb, 3);
      }
    }
    if (failure !== "none")
      assert.deepEqual(
        f.state.writes,
        failure === "lostEvidence" ? [-1, 0] : [],
        failure,
      );
  }
});

test("paired waveform statistics respect relative clocks, common frames and clipping", async (t) => {
  const root = await mkdtemp(
    path.join(await realpath(os.tmpdir()), "paired-voice-"),
  );
  t.after(() => rm(root, { recursive: true, force: true }));
  async function clip(
    name: string,
    start: number,
    active: (t: number) => boolean,
    clipped = false,
  ) {
    const filePath = path.join(root, name + ".wav");
    const wav = silence(1, 16000);
    for (let i = 0; i < 8000; i++) {
      const phase = (2 * Math.PI * 200 * i) / 8000;
      if (active(i / 8000))
        wav.writeInt16LE(
          Math.round(
            10000 * Math.sin(phase) +
              5000 * Math.sin(2 * phase) +
              2000 * Math.sin(3 * phase),
          ),
          44 + 2 * (i + start * 8000),
        );
    }
    if (clipped) wav.writeInt16LE(32767, 44 + 2 * (3200 + start * 8000));
    await writeFile(filePath, wav);
    return {
      filePath,
      kind: "solo",
      expectedFileFingerprint: createHash("sha256").update(wav).digest("hex"),
    };
  }
  const compare = async (source: object, reference: object) =>
    analyzeVocalAcoustics(
      acousticsRequest.parse({
        source,
        reference,
        startSeconds: 0.25,
        endSeconds: 1.25,
        rightsConfirmed: true,
        limit: 0,
        pairedFeedback: {
          referenceStartSeconds: 1,
          candidateKind: "drySolo",
          minPairs: 3,
          minVoicedCoverage: 0.25,
        },
      }),
    );
  const ref = await clip("ref", 1, () => true);
  const clean = await compare(await clip("clean", 0.25, () => true), ref);
  assert.equal(clean.requiresReview, false);
  assert.equal(clean.comparison?.paired?.deltas.hnrDeltaDb, 0);
  assert.ok(clean.comparison!.paired!.usablePairs > 70);
  assert.deepEqual(clean.source.frames, []);
  assert.deepEqual(clean.reference!.frames, []);
  const split = await compare(
    await clip("early", 0.25, (s) => s < 0.4),
    await clip("late", 1, (s) => s > 0.6),
  );
  assert.ok(
    split.source.reliableSummary.usableFrames >= 25 &&
      split.reference!.reliableSummary.usableFrames >= 25,
  );
  assert.equal(split.comparison!.paired!.usablePairs, 0);
  assert.equal(split.requiresReview, true);
  assert.equal(split.comparison!.paired!.deltas.cppDeltaDb, null);
  const clipped = await compare(
    await clip("rail", 0.25, () => true, true),
    ref,
  );
  assert.equal(clipped.requiresReview, true);
  assert.ok(clipped.comparison!.paired!.reasons.includes("possibleClipping"));
});
