import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { EXECUTOR_BUILD_ID } from "../src/build-info.js";
import { loadConfig } from "../src/config.js";
import { createServer } from "../src/server.js";

import { createActionDefinitions } from "../src/actions/index.js";
import { GuardTokenStore } from "../src/guard-token-store.js";
import { FileIpcClient } from "../src/ipc/file-ipc-client.js";
import { SidebarStatusMonitor } from "../src/sidebar-status-monitor.js";
import { projectIdentity, phraseTrialSchema, runPhraseTrial } from "../src/loop/phrase-trial.js";
import type { Call } from "../src/loop/contract.js";

const lua = [process.env.SYNTHV_AGENT_LUA54, "lua54", "lua5.4", "lua"].find(
  (name) => name && spawnSync(name, ["-v"]).status === 0,
);
const options = { skip: !lua && "Lua interpreter unavailable" };

// Use actual file IPC and the public tools. Only the editor objects and timer
// come from the existing Lua smoke harness.
async function mockEditor(t: TestContext, setup: string) {
  const dir = await mkdtemp(join(tmpdir(), "sv-phrase-"));
  const config = loadConfig({ SYNTHV_AGENT_BRIDGE_TIMEOUT_MS: "5000" }, dir);
  const script = join(dir, "bridge.lua");
  const mock = join(dir, "mock.lua");
  const source = await readFile("synthv/SynthVAgentBridge.lua", "utf8");
  const harness = await readFile("scripts/mock-synthv-smoke.lua", "utf8");
  await writeFile(
    script,
    source.replaceAll("__SYNTHV_AGENT_EXECUTOR_BUILD_ID__", EXECUTOR_BUILD_ID),
  );
  await writeFile(
    mock,
    harness.slice(0, harness.indexOf("debug=nil")) +
      `
local ref = project.tracks[1].refs[1]
local group = ref.group
${setup}
debug=nil
dofile(assert(os.getenv("BRIDGE_SCRIPT")))
main()
io.write("ready\\n")
io.flush()
while scheduled and io.read("*l") do scheduled() end
`,
  );
  const proc = spawn(lua!, [mock], {
    env: {
      ...process.env,
      SYNTHV_AGENT_BRIDGE_DIR: dir,
      BRIDGE_SCRIPT: script,
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exited = once(proc, "exit");
  const server = createServer(config);
  const client = new Client({ name: "phrase-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const timer = setInterval(() => proc.stdin.write("\n"), 5);
  t.after(async () => {
    clearInterval(timer);
    proc.stdin.end();
    await exited;
    await client.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  await Promise.race([
    once(proc.stdout, "data"),
    exited.then(() => assert.fail("Lua exited before initialization")),
  ]);
  await server.connect(a);
  await client.connect(b);
  return async (
    name: string,
    input: Record<string, unknown>,
    expectError = false,
  ) => {
    const result = await client.callTool({ name, arguments: input });
    const response = (result.content as { text: string }[])[0]!.text;
    assert.equal(Boolean(result.isError), expectError, response);
    return JSON.parse(response);
  };
}

test("default phrase Context supplies exactly the guards for each tuning batch", options, async (t) => {
  const call = await mockEditor(t, `
local note = makeNote()
note:setAttributes({phonemes={{strength=0.6}}})
group:addNote(note)
`);
  const read = (args = {}) => call("sv_query", {
    action: "get_phrase_context", contextMode: "writeIntent", dense: "never", args,
  });
  const tune = (contextId: string, args: Record<string, unknown>, failure = false) =>
    call("sv_command", {
      action: "apply_group_tuning", contextId, args: { summary: "test", ...args },
    }, failure);
  const voice = { parameters: { tension: 0.25 } };
  const restricted = await read({ include: ["notes"] });
  await tune(restricted.contextId, { voice }, true);
  const single = { noteIndex: 1, changes: { detune: 3 } };
  const mixed = {
    noteIndex: 1, changes: { detune: 4 },
    phonemeChanges: { phonemeAttributes: [{ strength: 0.8 }] },
  };
  for (const args of [{ noteEdits: [single] }, { noteEdits: [mixed] }, { voice }]) {
    const receipt = await tune((await read()).contextId, args);
    assert.equal(receipt.undoRecords, 1);
    assert.equal(receipt.verified, true);
  }
  assert.equal((await read()).notes[0].detune, 4);
  const full = await read({ include: ["automation"], automationParameters: ["loudness"] });
  const invalid = await tune(full.contextId, {
    automations: [{ parameter: "loudness", clearMode: "all", interpolationMethod: "linear" }],
  }, true);
  assert.match(JSON.stringify(invalid), /interpolationMethod/u);
});

test(
  "phrase Context guards existing controls, notes and automation in a single tuning write",
  options,
  async (t) => {
    const call = await mockEditor(
      t,
      `
ref:setTimeOffset(SV.QUARTER)
ref:setPitchOffset(2)
timeAxis:addTempoMark(2 * SV.QUARTER, 60)
group:addNote(makeNote())
for _,position in ipairs({0, SV.QUARTER / 4, SV.QUARTER / 2, SV.QUARTER * 3 / 4}) do
    local c = makePitchControl("point")
    c:setPosition(position)
    group:addPitchControl(c)
end
function SV:getComputedPitchForGroup(_, start, _, frames)
    if frames == 4 then return {start / SV.QUARTER} end
    if frames == 3 then return {false, 0/0, math.huge} end
    if frames == 2 then return {} end
    error("pitch unavailable")
end
`,
    );
    const phrase = (args: Record<string, unknown>, contextMode = "readOnly") =>
      call("sv_query", {
        action: "get_phrase_context",
        args,
        contextMode,
        dense: "never",
      });
    const compact = await phrase({});
    assert.equal(compact.coordinates, undefined);
    assert.equal(compact.pitchControls, undefined);
    assert.equal(compact.computationState, undefined);
    assert.equal(compact.automationDefinitions, undefined);
    assert.equal(compact.notes[0].absoluteOnset, undefined);

    const clipped = await phrase(
      {
        startSeconds: 0.25,
        endSeconds: 1.25,
        include: ["coordinates", "computationState"],
        includeComputedPhonemes: false,
      },
      "writeIntent",
    );
    assert.equal(
      clipped.coordinates.requestedRange.beginGroupPosition,
      -352800000,
    );
    assert.equal(clipped.coordinates.sampledRange.startSeconds, 0.5);
    assert.equal(clipped.coordinates.sampledRange.endPosition, 1587600000);
    assert.equal(clipped.coordinates.tempoMarks[1].bpm, 60);
    assert.equal(clipped.computationState.phonemes.state, "notRequested");
    assert.equal(clipped.contextId, undefined);

    const args = {
      startSeconds: 0.625,
      endSeconds: 0.75,
      include: [
        "coordinates",
        "pitchControls",
        "notes",
        "automation",
        "automationDefinitions",
        "computationState",
        "pitchAnalysis",
        "analysis",
        "selection",
      ],
      automationParameters: ["loudness"],
      pitchAnalysisFrames: 4,
    };
    const data = await phrase(args, "writeIntent");
    assert.equal(typeof data.contextId, "string");
    assert.doesNotMatch(
      JSON.stringify(data),
      /fingerprint|groupUuid|guardToken/iu,
    );
    assert.equal(data.coordinates.timeOffset, 705600000);
    assert.equal(data.coordinates.pitchOffset, 2);
    assert.equal(data.coordinates.requestedRange.startSeconds, 0.625);
    assert.equal(data.coordinates.matchedNoteSpan.startSeconds, 0.5);
    assert.equal(data.coordinates.matchedNoteSpan.endSeconds, 1);
    assert.equal(data.coordinates.sampledRange.beginGroupPosition, 176400000);
    assert.equal(data.coordinates.tempoMarks[0].bpm, 120);
    assert.equal(data.notes[0].absoluteEnd, 1411200000);
    assert.equal(data.notes[0].absolutePitch, data.notes[0].pitch + 2);
    const controlIndex = (c: { pitchControlIndex: number }) =>
      c.pitchControlIndex;
    assert.deepEqual(data.pitchControls.map(controlIndex), [2, 3]);
    assert.deepEqual(data.automationDefinitions[0].definition.range, [-48, 12]);
    assert.equal(data.pitchAnalysis.meanPitch, 1.25);
    assert.equal(data.pitchAnalysis.pending, true);
    assert.deepEqual(data.computationState.pitch, {
      state: "partial",
      requestedCount: 4,
      receivedCount: 1,
      validCount: 1,
    });
    assert.equal(data.computationState.phonemes.state, "ready");
    assert.equal(data.computationState.attributes.state, "notRequested");

    const multi = await phrase({
      include: args.include,
      pitchAnalysisFrames: 4,
      automationParameters: ["loudness"],
      ranges: [
        { startSeconds: 0, endSeconds: 0.25 },
        { startSeconds: 0.625, endSeconds: 0.625 },
        { startSeconds: 0.875, endSeconds: 0.9 },
      ],
    });
    assert.equal(multi.coordinates.ranges[0].sampledRange, null);
    assert.equal(multi.automation[0].ranges[0].included, false);
    assert.equal(multi.pitchAnalysis.ranges[1].requestedFrames, 1);
    assert.equal(multi.computationState.pitch.ranges[1].state, "unavailable");
    assert.deepEqual(multi.pitchControls.map(controlIndex), [2, 4]);

    const tune = (contextId: string, detune: number, expectError = false) =>
      call(
        "sv_command",
        {
          action: "apply_group_tuning",
          contextId,
          args: {
            summary: "Mock mixed edit",
            noteEdits: [{ noteIndex: 1, changes: { detune } }],
            pitchControls: {
              edits: [{ pitchControlIndex: 2, changes: { pitch: 0.25 } }],
            },
            automations: [
              {
                parameter: "loudness",
                points: [{ position: 176400000, value: 1 }],
              },
            ],
          },
        },
        expectError,
      );
    await tune(multi.contextId, 10, true);
    const receipt = await tune(data.contextId, 5);
    assert.equal(receipt.undoRecords, 1);
    assert.equal(receipt.verified, true);
    await tune(data.contextId, 10, true);
    const refreshed = await phrase(args, "writeIntent");
    assert.equal(refreshed.notes[0].detune, 5);
    assert.equal(refreshed.pitchControls[0].pitch, 0.25);
    assert.equal(refreshed.automation[0].samples.start, 1);

    const pitchOnly = await phrase(
      { include: ["pitchControls"] },
      "writeIntent",
    );
    await call("sv_command", {
      action: "edit_pitch_controls",
      contextId: pitchOnly.contextId,
      args: { edits: [{ pitchControlIndex: 2, changes: { pitch: 0.5 } }] },
    });
    const stale = await tune(refreshed.contextId, 10, true);
    assert.equal(stale.error.code, "STALE_PITCH_CONTROL");
    assert.equal(stale.undoRequired, false);
    const unchanged = await phrase(args);
    assert.equal(unchanged.notes[0].detune, 5);
    assert.equal(unchanged.pitchControls[0].pitch, 0.5);

    for (const [frames, state, returned, valid] of [
      [4, "partial", 1, 1],
      [3, "ready", 3, 0],
      [2, "pending", 0, 0],
      [1, "unavailable", 0, 0],
    ] as const) {
      const { pitchSample } = await call("sv_query", {
        action: "get_computed_group_data",
        args: {
          trackIndex: 1,
          includeAttributes: false,
          pitchSample: { absoluteStart: 705600000, interval: 1, frames },
        },
      });
      assert.equal(pitchSample.state, state);
      assert.equal(pitchSample.returnedFrames, returned);
      assert.equal(pitchSample.values.length, returned);
      assert.equal(pitchSample.validFrames, valid);
      assert.equal(
        pitchSample.pending,
        state === "pending" || state === "partial",
      );
    }
  },
);

test(
  "selection summary and revision hints stay lightweight with 513 selected notes",
  options,
  async (t) => {
    const call = await mockEditor(
      t,
      `
for i=1,513 do
    local n=makeNote()
    n.onset=(i-1)*n.duration
    group:addNote(n)
    table.insert(selection.selectedNotes, 1, n)
end
selection.selectedPoints.loudness={0}
for _,s in ipairs({selection, arrangementSelection}) do
    function s:registerSelectionCallback(cb) cb("notes", false) end
    function s:registerClearCallback(cb) self.cleared=cb end
end
function arrangementSelection:hasUnfinishedEdits() error("unknown") end
playback:seek(2.25)
function SV:getPhonemesForGroup() return {"first"} end
`,
    );
    const summary = await call("sv_ui", {
      action: "get_selection",
      args: {
        summary: true,
        sinceRevision: 0,
        automationParameters: ["loudness"],
      },
    });
    assert.equal(summary.selectionChanged, true);
    assert.equal(summary.eventGap, true);
    assert.equal(summary.latestSelectionEvent.selected, false);
    assert.equal(summary.selectedNoteCount, 513);
    assert.equal(summary.selectedNotes, undefined);
    assert.equal(summary.selectedAutomationCounts.loudness, 1);
    assert.equal(summary.contextId, undefined);
    assert.equal(summary.playback.playheadSeconds, 2.25);
    assert.equal(summary.arrangementHasUnfinishedEdits, null);
    assert.equal(summary.pianoRollHasUnfinishedEdits, false);
    const hint = await call("sv_ui", {
      action: "get_selection",
      args: { sinceRevision: summary.selectionRevision },
    });
    assert.equal(hint.selectionChanged, false);
    assert.equal(hint.selectedNotes, undefined);
    assert.equal(hint.eventGap, false);
    assert.equal(hint.playback.playheadSeconds, 2.25);
    const page = (offset: number) =>
      call("sv_query", {
        action: "get_phrase_context",
        dense: "never",
        args: { offset, limit: 2, include: ["notes", "computationState"] },
      });
    const first = await page(0);
    assert.equal(first.page.totalCount, 513);
    assert.equal(first.page.nextOffset, 2);
    assert.equal(first.page.selectionRevision, summary.selectionRevision);
    assert.equal(first.computationState.phonemes.state, "partial");
    assert.equal(first.computationState.pitch.state, "notRequested");
    const last = await page(512);
    assert.equal(last.notes.length, 1);
    assert.equal(last.notes[0].noteIndex, 513);
    assert.equal(last.page.nextOffset, null);
    assert.deepEqual((await page(513)).notes, []);
  },
);

test(
  "failed observers force a fresh selection and missing values remain unknown",
  options,
  async (t) => {
    const call = await mockEditor(
      t,
      `
function selection:registerSelectionCallback() return false end
function selection:hasUnfinishedEdits() return true end
selection.selectedPoints.loudness={0}
function group:getParameter() error("unavailable") end
`,
    );
    const selection = await call("sv_ui", {
      action: "get_selection",
      args: { sinceRevision: 0, automationParameters: ["loudness"] },
    });
    assert.equal(selection.selectionObserversActive, false);
    assert.equal(selection.eventGap, true);
    assert.equal(selection.selectionChanged, null);
    assert.equal(selection.pianoRollHasUnfinishedEdits, true);
    assert.deepEqual(selection.selectedNotes, []);
    assert.equal(selection.selectedAutomation.loudness[0].value, null);
  },
);

test(
  "empty host phonemes are terminal but do not count as valid speech data",
  options,
  async (t) => {
    const call = await mockEditor(
      t,
      `
for _=1,3 do group:addNote(makeNote()) end
function SV:getPhonemesForGroup() return {"", "  ", "a"} end
function SV:getComputedAttributesForGroup() return {{accent="",phonemes={}}, {phonemes={}}, {phonemes={{symbol="a"}}}} end
`,
    );
    const args = { trackIndex: 1, limit: 1 };
    const phrase = await call("sv_query", {
      action: "get_phrase_context",
      args: { ...args, preferSelectedNotes: false },
      include: ["computationState"],
    });
    const empty = {
      state: "empty",
      requestedCount: 1,
      receivedCount: 1,
      validCount: 0,
    };
    assert.deepEqual(phrase.computationState.phonemes, empty);
    const data = await call("sv_query", {
      action: "get_computed_group_data",
      args,
    });
    assert.deepEqual(data.computationState.phonemes, empty);
    assert.equal(data.phonemesPending, false);
    assert.equal(data.page.nextOffset, 1);
    assert.deepEqual(data.computedAttributes[0].phonemes, []);
    const notes = await call("sv_query", {
      action: "get_note_phoneme_data",
      args: {
        ...args,
        offset: 1,
        responseMode: "full",
      },
    });
    assert.deepEqual(notes.phonemeCoverage, empty);
    assert.equal(notes.notes[0].fingerprint, undefined);
    assert.deepEqual(notes.notes[0].computedAttributes.phonemes, []);
  },
);

test(
  "arrangement phrase follows one vocal reference without changing piano-roll focus",
  options,
  async (t) => {
    const call = await mockEditor(
      t,
      `
group:addNote(makeNote())
local target=makeGroup()
target:addNote(makeNote())
local second=makeReference(target,false)
project.tracks[1]:addGroupReference(second)
arrangementSelection:selectGroup(second)
`,
    );
    const phrase = {
      action: "get_phrase_context",
      args: { useArrangementSelection: true },
      contextMode: "writeIntent",
    };
    const selected = await call("sv_query", phrase);
    assert.equal(selected.groupIndex, 2);
    assert.equal(selected.scope.locatorSource, "arrangement_selection");
    const { context } = await call("sv_describe", {
      contextId: selected.contextId,
    });
    assert.equal(context.groupIndex, 2);
    const summary = await call("sv_ui", {
      action: "get_selection",
      args: { summary: true },
    });
    assert.equal(summary.current.groupIndex, 1);
    const conflict = await call(
      "sv_query",
      { ...phrase, args: { ...phrase.args, trackIndex: 1 } },
      true,
    );
    assert.equal(conflict.error.code, "INVALID_ARGUMENT");
    await call("sv_ui", {
      action: "set_selection",
      args: { scope: "arrangement", kind: "groups", operation: "clear" },
    });
    assert.equal(
      (await call("sv_query", phrase, true)).error.code,
      "SELECTION_UNAVAILABLE",
    );
  },
);

test("isolated Lua phrase trial restores both joint edits before explicit commit", options, async t => {
  const dir = await mkdtemp(join(tmpdir(), "sv-trial-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const projectFile = join(dir, "experiment.placeholder");
  const originalProjectFile = join(dir, "original.placeholder");
  for (const file of [originalProjectFile, projectFile]) {
    await writeFile(file, "", { flag: "wx" });
  }

  const call = await mockEditor(t, `
function project:getFileName() return ${JSON.stringify(projectFile)} end
for i=1,3 do
    local n=makeNote()
    n:setOnset((i-1)*SV.QUARTER)
    n:setPitch(59+i)
    n:setAttributes({phonemes={{strength=0.5,leftOffset=0},{strength=0.75}}})
    group:addNote(n)
end
local curve=group:getParameter("loudness")
-- Sample both anchors at +/- 1/3 and make the host quantize stored values.
automationQuantizeFloat32 = true
curve:add(0,-1)
curve:add(1.5*SV.QUARTER,0)
curve:add(3*SV.QUARTER,1)
`);
  const where = { trackIndex: 1, groupIndex: 1 };
  const quarter = 705600000;
  const candidate = (detune: number, strength: number, value: number) => ({
    noteEdits: [{
      noteIndex: 2, detune, phonemes: [{ phonemeIndex: 1, field: "strength", value: strength }],
    }],
    loudness: [{ position: 1.5 * quarter, value }],
  });
  const plan = phraseTrialSchema.parse({
    ...where, projectFile, originalProjectFile, isolatedProjectConfirmed: true,
    outputDirectory: dir, suffix: "solo", rightsConfirmed: true,
    firstNote: 2, lastNote: 2, startSeconds: 0, endSeconds: 1.5,
    allowed: ["detune", "strength", "loudness"],
    candidates: [candidate(5, 0.25, -2), candidate(-7, 1, 2)],
  });
  const expectedIdentity = await projectIdentity(plan);
  const review = await call("sv_review", { operation: "status" });
  assert.equal(review.sidebar.state, "absent");
  const ui = await call("sv_ui", { action: "get_selection", args: { summary: true } });
  assert.equal(ui.playback.status, "stopped");

  // Read the actual Lua state independently of the trial's projections and receipts.
  async function snapshot() {
    const track = await call("sv_query", {
      action: "get_track_notes", args: { ...where, offset: 0, limit: 3 }, dense: "never",
      noteFields: ["onset", "duration", "pitch", "lyrics", "detune", "attributes", "pitchAutoMode"],
    });
    const curve = await call("sv_query", {
      action: "get_automation", fields: ["points"],
      args: { ...where, parameter: "loudness", rangeBegin: 0, rangeEnd: 3 * quarter },
    });
    return { notes: track.groups[0].notes, points: curve.points };
  }
  const baseline = await snapshot();
  assert.equal(baseline.notes.length, 3);
  assert.equal(baseline.points.length, 3);
  function edited(detune: number, strength: number, value: number) {
    const state = structuredClone(baseline);
    state.notes[1].detune = detune;
    state.notes[1].attributes.phonemes[0].strength = strength;
    state.points = [
      baseline.points[0], { position: quarter, value: Math.fround(-1 / 3) },
      { position: 1.5 * quarter, value }, { position: 2 * quarter, value: Math.fround(1 / 3) },
      baseline.points[2],
    ];
    return state;
  }
  const first = edited(5, 0.25, -2);
  const second = edited(-7, 1, 2);
  const writes: (typeof baseline)[] = [];

  // Validate the three synthetic audio requests against the real action schemas.
  // Never invoke their native panel, audio readers or file exporters.
  const config = loadConfig({}, dir);
  const actions = createActionDefinitions({
    client: new FileIpcClient(config),
    sidebar: new SidebarStatusMonitor(config),
    guardTokens: new GuardTokenStore(),
  });
  const preview = { outcome: "preview", wrote: false, undoRecords: 0 };
  const panel = { bypassGain: false, bypassEffects: true };
  let renders = 0;
  const invoke: Call = async (name, input) => {
    if (name === "sv_command" && input.action === "render_audio") {
      actions.get(input.action)!.inputSchema.parse(input.args);
      assert.deepEqual(input.args, {
        projectFile, outputDirectory: dir, startSeconds: 0, endSeconds: 1.5,
        suffixes: ["solo"], timeoutMs: plan.timeoutMs, rightsConfirmed: true,
      });
      if (input.preview) return { ...preview, ...panel };
      assert.deepEqual(await snapshot(), [baseline, first, second][renders]);
      renders++;
      return { ...panel, verified: true, files: [{
        filePath: join(dir, `synthetic-${renders}.wav`), fileFingerprint: String(renders).repeat(64),
        channels: 1, sampleRate: 48000,
      }] };
    }
    if (name === "sv_query" && input.action === "compare_vocal_performance") {
      actions.get(input.action)!.inputSchema.parse(input.args);
      return {
        summary: {}, timbre: { reliable: false, baselineFingerprint: "1".repeat(64) },
        quality: { canUseFor: { pitch: "review", rhythm: "review", diction: "no", dynamics: "yes" } },
      };
    }
    if (name === "sv_command" && input.action === "export_listening_test") {
      actions.get(input.action)!.inputSchema.parse(input.args);
      assert.equal((input.args as { blind: boolean }).blind, true);
      assert.deepEqual(await snapshot(), baseline);
      return input.preview ? preview : {
        verified: true, blind: true, manifestFile: join(dir, "manifest"),
        revealFile: join(dir, "reveal"), loudnessSpreadLu: 0,
      };
    }
    // Fail closed if the loop ever introduces another external audio operation.
    if (name === "sv_query") {
      if (input.action === "get_phrase_context") {
        assert.deepEqual((input.args as { automationParameters: string[] }).automationParameters,
          ["loudness", "pitchDelta", "gender"]);
      }
      assert.ok([
        "get_project_info", "get_group_voice", "get_track_mixer", "get_phrase_context",
        "get_track_notes", "get_automation", "sample_automation", "get_note_retakes",
      ].includes(String(input.action)));
    }
    if (name === "sv_command") assert.equal(input.action, "apply_group_tuning");
    const result = await call(name, input);
    if (name === "sv_command" && !input.preview) {
      assert.equal(input.expectedEffect, "mustChange");
      assert.equal(result.undoRecords, 1);
      assert.equal(result.noteEditedCount, 1);
      assert.equal(result.automationChangedCount, 1);
      writes.push(await snapshot());
    }
    return result;
  };

  const options = { mode: "trial" as const, expectedIdentity };
  await assert.rejects(runPhraseTrial({ ...plan, rightsConfirmed: false }, invoke, options), /rightsConfirmed/);
  await assert.rejects(runPhraseTrial(plan, invoke, { ...options, expectedIdentity: "stale" }), /identity changed/);
  assert.equal(writes.length + renders, 0);
  const evaluations: unknown[] = [];
  const trial = await runPhraseTrial(plan, invoke, {
    ...options,
    emit: event => {
      if (event.event === "candidateEvaluated") {
        assert.equal(event.restored, true);
        assert.deepEqual(writes.at(-1), baseline);
        evaluations.push(event.label);
      }
    },
  });
  assert.deepEqual(evaluations, ["candidate-1", "candidate-2"]);
  assert.equal(trial.outcome, "restored");
  assert.deepEqual(trial.controls?.guardedParameters, ["loudness", "pitchDelta", "gender"]);
  assert.deepEqual(trial.undoRecords, { trial: 2, restore: 2, commit: 0 });
  assert.deepEqual(writes, [first, baseline, second, baseline]);
  assert.equal(renders, 3);
  assert.equal(trial.evidence?.length, 6);
  const choice = {
    mode: "commit" as const, expectedIdentity,
    baselineId: trial.baselineId!, candidateId: trial.candidates![1]!.candidateId,
  };
  await assert.rejects(runPhraseTrial(plan, invoke, { ...choice, candidateId: "unknown" }), /Confirm/);
  assert.equal(writes.length, 4);
  assert.deepEqual(await snapshot(), baseline);
  const committed = await runPhraseTrial(plan, invoke, choice);
  assert.equal(committed.outcome, "committed");
  assert.equal(committed.candidateId, choice.candidateId);
  assert.deepEqual(committed.undoRecords, { trial: 0, restore: 0, commit: 1 });
  assert.deepEqual(writes, [first, baseline, second, baseline, second]);
  assert.deepEqual(await snapshot(), second);
  assert.equal(renders, 3);
});
