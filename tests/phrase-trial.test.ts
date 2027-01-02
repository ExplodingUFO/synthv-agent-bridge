import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import {
  BridgeRemoteError,
  BridgeTimeoutError,
  UnverifiedRenderError,
} from "../src/errors.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerV3Facade } from "../src/v3-facade.js";
import { digest } from "../src/diction/phrase.js";
import { silence } from "./fixtures/pcm.js";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
  rmSync,
  linkSync,
  symlinkSync,
  unlinkSync,
  renameSync,
} from "node:fs";
import { tmpdir } from "node:os";
import test, { type TestContext } from "node:test";
import { projectQueryResult } from "../src/v3-query-projector.js";
import {
  runPhraseTrial,
  phraseTrialSchema,
  TrialFailure,
  checkedPayload,
} from "../src/loop/phrase-trial.js";
import type { Call } from "../src/loop/contract.js";
import { createActionDefinitions } from "../src/actions/index.js";
import { GuardTokenStore } from "../src/guard-token-store.js";
import { createV3Runtime } from "../src/v3-surface.js";
import { SessionAccess, type AccessPolicy } from "../src/access-policy.js";
import { commandPayload } from "../src/command-preview.js";
import { loadConfig } from "../src/config.js";
import { FileIpcClient } from "../src/ipc/file-ipc-client.js";
import { SidebarStatusMonitor } from "../src/sidebar-status-monitor.js";
import { EXECUTOR_BUILD_ID } from "../src/build-info.js";
import type { JsonRecord } from "../src/records.js";

function fixture(t: TestContext) {
  const dir = mkdtempSync(resolve(realpathSync(tmpdir()), "phrase-fixture-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const projectFile = resolve(dir, "experiment");
  const originalProjectFile = resolve(dir, "original");
  for (const file of [projectFile, originalProjectFile])
    writeFileSync(file, "", { flag: "wx" });
  const config = {
    projectFile,
    originalProjectFile,
    outputDirectory: dir,
    suffix: "solo",
    isolatedProjectConfirmed: true,
    trackIndex: 1,
    groupIndex: 1,
    firstNote: 2,
    lastNote: 2,
    startSeconds: 0,
    endSeconds: 3,
    rightsConfirmed: true,
    allowed: ["detune", "strength", "loudness"],
    candidates: [1, 2].map((value) => ({
      noteEdits: [
        {
          noteIndex: 2,
          detune: value,
          phonemes: [
            { phonemeIndex: 1, field: "strength", value: value === 1 ? 1 : -1 },
          ],
        },
      ],
      loudness: [{ position: 150, value }],
    })),
  };
  const notes = [0, 1, 2].map((i) => ({
    noteIndex: i + 1,
    onset: i * 100,
    duration: 100,
    pitch: 60,
    lyrics: "x",
    detune: 0,
    absoluteOnsetSeconds: i,
    absoluteEndSeconds: i + 1,
    computedPhonemes: "a",
    phonemeAttributes: [{ strength: 0.5, leftOffset: 0 }],
  }));
  const host = {
    session: "first",
    playback: "stopped",
    remaining: 8,
    writesExpireAtMs: undefined as number | undefined,
    protectedLanes: new Map<string, { position: number; value: number }[]>([
      ["pitchDelta", []],
      ["gender", []],
    ]),
    renders: 0,
    writes: 0,
    contexts: 0,
    points: [{ position: 140, value: 0 }],
    notes,
    pitchAutoMode: false,
    vibrato: 1,
    round: false,
    takeCount: 0,
    trackedTakeIds: [] as number[],
    rawReads: 0,
    inverseChecks: 0,
    previews: [] as string[],
    onRender: () => {},
    onWrite: () => {},
    onPreview: () => {},
  };
  const call: Call = async (name, request) => {
    if (name === "sv_status")
      return {
        status: {
          projectFile: config.projectFile,
          sessionToken: host.session,
          executorBuildId: "build",
        },
        connected: true,
        fresh: true,
        coherence: { state: "matched", writesAllowed: true },
        access: {
          remainingWrites: host.remaining,
          writesExpireAtMs: host.writesExpireAtMs,
        },
      };
    const where = { trackIndex: 1, groupIndex: 1 };
    if (name === "sv_describe") {
      const raw = String(request.contextId).startsWith("raw");
      const take = request.contextId === "take";
      return {
        context: {
          targetId: "group",
          mode: "writeIntent",
          ...where,
          kind: "group",
          notes: take ? 1 : 3,
          pitchControls: 0,
          parameters: raw || take ? [] : ["loudness", "pitchDelta", "gender"],
          source: take
            ? "get_note_retakes"
            : raw
              ? "get_track_notes"
              : "get_phrase_context",
        },
      };
    }
    const args = request.args as Record<string, unknown>;
    const preview = { outcome: "preview", wrote: false, undoRecords: 0 };
    const project = (root: Record<string, unknown>) => {
      if (request.rawHost) return root;
      assert.equal(request.contextMode, "writeIntent");
      assert.equal(request.dense, "never");
      return projectQueryResult(String(request.action), root, {
        fields: request.fields as string[],
        ...(request.noteFields
          ? { noteFields: request.noteFields as string[] }
          : {}),
        ...(request.include ? { include: request.include as string[] } : {}),
        dense: "never",
        debug: false,
        explicitlyScoped: true,
      }).publicProjection;
    };
    switch (request.action) {
      case "get_note_retakes":
        return {
          ...where,
          noteIndex: args.noteIndex,
          takeCount: host.takeCount,
          trackedTakeIds: host.trackedTakeIds,
          defaultTakeId: 0,
          contextId: "take",
        };
      case "get_project_info":
        return {
          fileName: config.projectFile,
          playback: { status: host.playback },
        };
      case "get_group_voice":
        return project({ ...where, parameters: {}, vocalModes: {} });
      case "get_track_mixer":
        return project({
          trackIndex: 1,
          trackName: "test",
          gainDecibel: 0,
          pan: 0,
          muted: false,
          solo: false,
        });
      case "get_phrase_context":
        assert.equal(args.rangeMatch, "overlap");
        return project({
          contextId: String(++host.contexts),
          ...where,
          noteCount: 3,
          coverage: "complete_overlap",
          hasMore: false,
          pitchControls: [],
          notes: structuredClone(notes),
          coordinates: {
            sampledRange: { beginGroupPosition: 0, endGroupPosition: 300 },
          },
        });
      case "get_track_notes": {
        assert.deepEqual(args, { ...where, offset: 0, limit: 3 });
        host.rawReads++;
        return project({
          projectFile,
          trackIndex: 1,
          hasMore: false,
          track: { trackIndex: 1, name: "test", bounced: false },
          groups: [
            {
              ...where,
              contextId: "raw" + host.rawReads,
              noteCount: 3,
              returnedNoteOffset: 0,
              returnedNoteCount: 3,
              hasMore: false,
              instrumental: false,
              muted: false,
              timeOffset: 0,
              pitchOffset: 0,
              voice: {},
              notes: structuredClone(notes).map((n) => ({
                ...n,
                pitchAutoMode: host.pitchAutoMode,
                languageOverride: "",
                musicalType: "sing",
                phonemes: "",
                retakeCount: host.takeCount,
                attributes: {
                  phonemes: n.phonemeAttributes,
                  vibrato: host.vibrato,
                },
              })),
            },
          ],
        });
      }
      case "get_automation": {
        const points =
          args.parameter === "loudness"
            ? host.points
            : host.protectedLanes.get(String(args.parameter))!;
        return project({
          ...where,
          interpolation: "Linear",
          parameter: args.parameter,
          pointCount: points.length,
          totalPointCount: points.length,
          points,
          definition: { range: [-48, 12] },
          returnedRange: { beginPosition: 0, endPosition: 300 },
        });
      }
      case "sample_automation":
        return project({
          ...where,
          parameter: args.parameter,
          interpolation: "native",
          sampleCount: 2,
          samples: (args.positions as number[]).map((position) => ({
            position,
            value:
              args.parameter !== "loudness"
                ? 0
                : (host.points.find((p) => p.position === position)?.value ??
                  (host.round ? position / 300 : 0)),
          })),
        });
      case "apply_group_tuning": {
        assert.equal(args.expectedProjectFile, config.projectFile);
        assert.equal(
          request.contextId,
          String(host.contexts - (request.preview ? 0 : 1)),
        );
        assert.equal(args.voice, undefined);
        if (request.preview) {
          host.onPreview();
          host.previews.push(String(args.summary));
          // Simulate Lua preparePhonemeAttributes on the submitted array only.
          const edits = args.noteEdits as {
            phonemeChanges: {
              phonemeAttributes: {
                strength?: number;
                activity?: number;
                position?: number;
              }[];
            };
          }[];
          for (const edit of edits) {
            for (const a of edit.phonemeChanges.phonemeAttributes) {
              if (
                Math.abs(a.strength ?? 0) > 1 ||
                [a.activity, a.position].some(
                  (v) => v !== undefined && (v < 0 || v > 1),
                )
              ) {
                return {
                  outcome: "failed",
                  wrote: false,
                  undoRequired: false,
                  phase: "preflighted",
                  error: { code: "INVALID_ARGUMENT" },
                };
              }
            }
          }
          const change =
            args.summary !== "Restore phrase trial" || notes[1]!.detune !== 0;
          if (!change) host.inverseChecks++;
          return {
            ...preview,
            traceId: "tr_preview",
            action: request.action,
            target: where,
            plannedChanges: change ? 2 : 0,
            wouldChange: change,
            impact: {
              referenceCount: 1,
              voice: false,
              pitchControls: 0,
              notes: Number(change),
              automations: Number(change),
              requestedItems: 1,
            },
          };
        }
        assert.equal(request.expectedEffect, "mustChange");
        const [e] = args.noteEdits as [
          {
            noteIndex: number;
            changes: { detune: number };
            phonemeChanges: {
              phonemeAttributes: (typeof notes)[number]["phonemeAttributes"];
            };
          },
        ];
        assert.equal(e.noteIndex, 2);
        assert.deepEqual(Object.keys(e.changes), ["detune"]);
        assert.ok(
          Math.abs(e.phonemeChanges.phonemeAttributes[0]!.strength) <= 1,
        );
        Object.assign(notes[1]!, e.changes, structuredClone(e.phonemeChanges));
        const [curve] = args.automations as [
          { points: typeof host.points; rangeBegin: number; rangeEnd: number },
        ];
        assert.deepEqual([curve.rangeBegin, curve.rangeEnd], [100, 200]);
        host.points = [
          ...host.points.filter((p) => p.position < 100 || p.position > 200),
          ...curve.points.map((p) => ({
            ...p,
            value: host.round ? Math.fround(p.value) : p.value,
          })),
        ].sort((a, b) => a.position - b.position);
        host.writes++;
        host.onWrite();
        return {
          ...where,
          traceId: "tr_test",
          action: request.action,
          verified: true,
          undoRecords: 1,
          outcome: "changed",
          changedCount: 2,
          voiceChanged: false,
          pitchControlChangedCount: 0,
          noteEditedCount: 1,
          automationChangedCount: 1,
        };
      }
      case "render_audio": {
        const panel = { bypassGain: false, bypassEffects: true };
        if (request.preview) return { ...preview, ...panel };
        host.renders++;
        assert.equal(notes[1]!.detune, host.renders - 1);
        host.onRender();
        return {
          ...panel,
          verified: true,
          files: [
            {
              filePath: resolve(dir, "fake-" + host.renders),
              fileFingerprint: String(host.renders).repeat(64),
              channels: 1,
              sampleRate: 48000,
            },
          ],
        };
      }
      case "compare_vocal_performance":
        return {
          summary: {},
          quality: {
            canUseFor: {
              pitch: "review",
              rhythm: "review",
              dynamics: "yes",
              diction: "no",
            },
          },
          timbre: { reliable: false, baselineFingerprint: "1".repeat(64) },
        };
      case "export_listening_test":
        assert.equal(args.blind, true);
        assert.deepEqual([args.startSeconds, args.endSeconds], [0, 3]);
        assert.equal((args.sources as unknown[]).length, 3);
        return request.preview
          ? preview
          : {
              verified: true,
              blind: true,
              manifestFile: "manifest",
              revealFile: "reveal",
              loudnessSpreadLu: 0,
            };
      default:
        assert.fail("Unexpected action");
    }
  };
  return { config, host, call };
}

// Exercise the actual registry, Context projection, guarded writes and access
// accounting. Substitute the host and the filesystem audio effects only.
async function mcpFixture(
  t: TestContext,
  maxWrites = 9,
  policy: AccessPolicy = {},
  useAudio = false,
) {
  const { config: plan, host, call } = fixture(t);
  const home = process.env.HOME;
  process.env.HOME = plan.outputDirectory;
  t.after(() => {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
  });
  const config = loadConfig({}, plan.outputDirectory);
  const client = new FileIpcClient(config);
  const guardTokens = new GuardTokenStore();
  const definitions = new Map(
    createActionDefinitions({
      client,
      guardTokens,
      sidebar: new SidebarStatusMonitor(config),
    }),
  );
  const access = new SessionAccess(definitions, { maxWrites, ...policy });
  const runtime = createV3Runtime(
    definitions,
    guardTokens,
    access,
    async () => host.session,
  );
  const where = { trackIndex: 1, groupIndex: 1 };
  const lanes = ["loudness", "pitchDelta", "gender"];
  const whereRead = {
    ...where,
    startSeconds: 0,
    endSeconds: 3,
    rangeMatch: "overlap",
    automationParameters: lanes,
  };
  const guarded = (rows: JsonRecord[]) =>
    rows.map((n) => ({ ...n, fingerprint: digest(n) }));
  Object.assign(client, {
    getStatus: async () => ({
      connected: true,
      fresh: true,
      status: {
        executorBuildId: EXECUTOR_BUILD_ID,
        sessionToken: host.session,
        projectFile: plan.projectFile,
      },
    }),
    send: async (action: string, args: JsonRecord) => {
      if (action === "apply_group_tuning") {
        const preview = !!commandPayload(args)._preview;
        const result = (await call("sv_command", {
          action,
          args,
          preview,
          expectedEffect: "mustChange",
          contextId: String(host.contexts - (preview ? 0 : 1)),
        })) as JsonRecord;
        return {
          ...result,
          preview,
          undoRecordCount: result.undoRecords,
          groupUuid: "group-private",
          postNoteGuards: [{ fingerprint: "guard-private" }],
          ...(!preview && {
            curveReports: [{ parameter: "loudness", maxOutsideDelta: 0 }],
          }),
        };
      }
      const row = (await call("sv_query", {
        action,
        rawHost: true,
        args:
          action === "get_track_notes"
            ? { ...where, offset: 0, limit: 3 }
            : args,
      })) as JsonRecord;
      if (action === "get_phrase_context")
        return {
          ...row,
          groupUuid: "group-private",
          scope: { beginPosition: 0, endPosition: 300 },
          notes: guarded(row.notes as JsonRecord[]),
          automation: lanes.map((parameter) => ({
            parameter,
            fingerprint: digest([parameter, host.points]),
          })),
        };
      if (action === "get_track_notes") {
        const group = (row.groups as JsonRecord[])[0]!;
        group.groupUuid = "group-private";
        group.notes = guarded(group.notes as JsonRecord[]);
      }
      if (action === "get_automation" || action === "sample_automation")
        return { ...row, groupUuid: "group-private", fingerprint: digest(row) };
      return row;
    },
  });
  for (const action of useAudio
    ? []
    : ["render_audio", "export_listening_test", "compare_vocal_performance"]) {
    definitions.set(action, {
      ...definitions.get(action)!,
      invoke: (args, options) =>
        call(options ? "sv_command" : "sv_query", {
          action,
          args,
          preview: options?.preview,
        }),
    });
  }
  const read = async (
    contextMode: "writeIntent" | "readOnly" = "writeIntent",
    automationParameters = lanes,
  ) =>
    (
      await runtime.query({
        action: "get_phrase_context",
        args: { ...whereRead, automationParameters },
        contextMode,
        include: ["notes", "pitchControls", "automation"],
        debug: false,
        dense: "never",
      })
    ).contextId as string;
  const controller = new AbortController();
  const id = await read();
  const run = (preview: boolean, args: JsonRecord = {}, contextId = id) =>
    runtime.trial(
      { action: "run_phrase_trial", args: { plan, ...args }, contextId },
      preview,
      controller.signal,
    );
  return {
    plan,
    host,
    access,
    run,
    read,
    controller,
    client,
    definitions,
    guardTokens,
    whereRead,
  };
}

test(
  "MCP phrase trial drives Lua preflight, write and inverse on the same isolated Group",
  { timeout: 15000 },
  async (t) => {
    const lua = [process.env.SYNTHV_AGENT_LUA54, "lua54", "lua5.4", "lua"].find(
      (name) => name && spawnSync(name, ["-v"]).status === 0,
    );
    if (!lua) return t.skip("Lua interpreter unavailable");
    const {
      plan,
      read,
      run,
      client,
      definitions,
      guardTokens,
      access,
      host,
      whereRead,
    } = await mcpFixture(t, 8, {}, true);
    const harness = readFileSync("scripts/mock-synthv-smoke.lua", "utf8");
    const end = harness.indexOf("do\n    for legacyVersion=1,2 do");
    assert.ok(end > 0);
    const script = resolve(plan.outputDirectory, "trial.lua");
    writeFileSync(
      script,
      harness.slice(0, end) +
        `
function project:getFileName() return os.getenv("TRIAL_COPY") end
local group = project.tracks[1].refs[1].group
for i=1,3 do
    local n = makeNote()
    n.onset = (i-1)*n.duration
    group:addNote(n)
end
for line in io.lines() do
    local name, payload = line:match("^(%w[%w_]+) (.+)$")
    local response = callRaw(name,payload)
    print((response:gsub("%s+$", "")))
    io.flush()
end
`,
    );
    const child = spawn(lua, [script], {
      env: {
        ...process.env,
        SYNTHV_AGENT_BRIDGE_DIR: plan.outputDirectory,
        BRIDGE_SCRIPT: resolve("synthv/SynthVAgentBridge.lua"),
        TRIAL_COPY: plan.projectFile,
      },
    });
    const lines = createInterface({ input: child.stdout })[
      Symbol.asyncIterator
    ]();
    let diagnostics = "";
    child.stderr.on("data", (chunk) => (diagnostics += chunk));
    const exited = new Promise<void>((done) =>
      child.once("close", () => done()),
    );
    t.after(async () => {
      child.stdin.end();
      await exited;
    });
    const writes: JsonRecord[] = [];
    Object.assign(client, {
      send: async (action: string, args: JsonRecord) => {
        const payload = commandPayload(args ?? {});
        if (action === "apply_group_tuning" && !payload._preview)
          writes.push(payload);
        child.stdin.write(action + " " + JSON.stringify(payload) + "\n");
        const next = await lines.next();
        assert.ok(!next.done, diagnostics);
        const { e, r } = JSON.parse(next.value);
        if (e) throw new BridgeRemoteError(e.code, e.message, e.details);
        return r;
      },
    });
    let renders = 0;
    // Only the native Render panel is simulated. Analyze the WAVs and export
    // and verify the blind listening bundle through the production handlers.
    function renderTone() {
      const filePath = resolve(plan.outputDirectory, `take-${++renders}.wav`);
      const bytes = silence(1, 24000);
      for (let i = 0; i < 24000; i++)
        bytes.writeInt16LE(
          Math.round(
            (5000 + renders * 200) * Math.sin((2 * Math.PI * 220 * i) / 8000),
          ),
          44 + i * 2,
        );
      writeFileSync(filePath, bytes);
      return {
        filePath,
        fileFingerprint: createHash("sha256").update(bytes).digest("hex"),
        channels: 1,
        sampleRate: 8000,
      };
    }
    definitions.set("render_audio", {
      ...definitions.get("render_audio")!,
      invoke: async (_, options) => ({
        bypassGain: false,
        bypassEffects: true,
        ...(options?.preview
          ? { outcome: "preview", wrote: false, undoRecords: 0 }
          : {
              verified: true,
              files: [renderTone()],
            }),
      }),
    });
    const input = {
      ...plan,
      allowed: ["detune", "vibratoEnv"],
      candidates: [1, 2].map((detune) => ({
        noteEdits: [{ noteIndex: 2, detune }],
        automations: [
          {
            parameter: "vibratoEnv",
            points: [{ position: 1058400000, value: detune / 4 }],
          },
        ],
      })),
    };
    await assert.rejects(run(true, { plan: input }, await read()), {
      code: "CONTEXT_SCOPE_MISMATCH",
    });
    const server = new McpServer({ name: "trial", version: "1" });
    registerV3Facade(
      server.registerTool.bind(server),
      definitions,
      guardTokens,
      access,
      async () => host.session,
    );
    const sdk = new Client({ name: "trial-test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    t.after(async () => {
      await sdk.close();
      await server.close();
    });
    await Promise.all([sdk.connect(a), server.connect(b)]);
    const invoke = async (name: string, args: JsonRecord) => {
      const r = await sdk.callTool({ name, arguments: args });
      const text = (r.content as { text: string }[])[0]!.text;
      assert.ok(!r.isError, text);
      assert.doesNotMatch(
        text,
        /"(?:groupUuid|fingerprint|guardToken|postNoteGuards|sessionToken)":/u,
      );
      return JSON.parse(text);
    };
    const { contextId } = await invoke("sv_query", {
      action: "get_phrase_context",
      contextMode: "writeIntent",
      include: ["notes", "automation", "pitchControls", "voice"],
      args: {
        ...whereRead,
        automationParameters: [...whereRead.automationParameters, "vibratoEnv"],
      },
    });
    const target = { action: "run_phrase_trial", contextId };
    const { previewId } = await invoke("sv_command", {
      ...target,
      preview: true,
      args: { plan: input },
    });
    assert.equal(writes.length, 0);
    const result = await invoke("sv_command", {
      ...target,
      args: { plan: input, previewId },
    });
    assert.equal(result.restored, true);
    assert.ok(
      statSync(
        resolve(result.outputDirectory, result.blindTests[0].manifestFile),
      ).size > 0,
    );
    assert.ok(
      statSync(resolve(result.outputDirectory, result.blindTests[0].revealFile))
        .size > 0,
    );
    assert.ok(result.blindTests[0].loudnessSpreadLu <= 0.3);
    assert.equal(access.describe().remainingWrites, 0);
    const { receipt } = await invoke("sv_status", {
      operation: "receipt",
      traceId: result.traceId,
    });
    assert.equal(receipt.restored, true);
    assert.equal(receipt.undoRecords, 4);
    assert.equal(writes.length, 4);
    assert.equal(renders, 3);
  },
);

test("MCP phrase audition reserves the complete budget, restores and commits only once", async (t) => {
  const { run, read, host, access } = await mcpFixture(t);
  const before = structuredClone(host.notes);
  const { previewId } = await run(true);
  assert.equal(host.writes + host.renders, 0);
  assert.equal(access.describe().remainingWrites, 9);
  const result = await run(false, { previewId });
  assert.equal(result.restored, true);
  assert.equal(result.undoRecords, 4);
  assert.equal(host.renders, 3);
  assert.deepEqual(host.notes, before);
  assert.equal(access.describe().remainingWrites, 1);
  await assert.rejects(run(false, { previewId }), {
    code: "PHRASE_PREVIEW_REQUIRED",
  });
  assert.doesNotMatch(
    JSON.stringify(result),
    /group-private|guard-private|postNoteGuards/,
  );
  const commit = {
    baselineId: result.baselineId,
    candidateId: (result.candidates as JsonRecord[])[1]!.candidateId,
  };
  assert.equal((await run(true, { commit }, await read())).undoRecords, 0);
  assert.equal(
    (await run(false, { commit }, await read())).outcome,
    "committed",
  );
  assert.equal(host.notes[1]!.detune, 2);
  assert.equal(access.describe().remainingWrites, 0);
  assert.equal(host.renders, 3);
  Object.assign(host.notes[1]!, before[1]);
  host.points = [{ position: 140, value: 0 }];
  await assert.rejects(run(true, { commit }, await read()), {
    code: "PHRASE_COMMIT_UNAVAILABLE",
  });
});

test("MCP phrase respects caller cancellation after a settled render and refunds unused writes", async (t) => {
  const { run, controller, host, access } = await mcpFixture(t);
  const { previewId } = await run(true);
  const before = structuredClone(host.notes);
  host.onRender = () => {
    if (host.renders === 2) controller.abort();
  };
  await assert.rejects(run(false, { previewId }), {
    code: "PHRASE_TRIAL_FAILED",
    details: {
      restored: true,
      undoRequired: false,
      residual: "none",
      stage: "restored",
      cause: "BRIDGE_CANCELLED",
      outcomeUnknown: false,
      partialWritePossible: true,
    },
  });
  assert.deepEqual(host.notes, before);
  assert.equal(host.writes, 2);
  assert.equal(access.describe().remainingWrites, 5);
});

test("MCP phrase rejects a policy missing a nested operation before audition", async (t) => {
  const { run, host } = await mcpFixture(t, 9, {
    actions: ["get_phrase_context", "run_phrase_trial", "apply_group_tuning"],
  });
  await assert.rejects(run(true), { code: "ACCESS_DENIED" });
  assert.equal(host.renders + host.writes, 0);
});

for (const fault of ["pending render", "pending write", "stopWrites"])
  test(`MCP phrase stops after ${fault} without a second write`, async (t) => {
    const { run, host, access } = await mcpFixture(t);
    const { previewId } = await run(true);
    host.onRender = () => {
      if (host.renders !== 2) return;
      if (fault === "stopWrites") access.stopWrites();
      if (fault === "pending render")
        throw new UnverifiedRenderError(new Error(), "svabc");
    };
    if (fault === "pending write")
      host.onWrite = () => {
        throw new BridgeTimeoutError("pending", {
          outcomeUnknown: true,
          delivery: "claimed",
        });
      };
    await assert.rejects(
      run(false, { previewId }),
      (error: { code: string; details: JsonRecord }) => {
        assert.equal(error.code, "PHRASE_TRIAL_FAILED");
        assert.equal(error.details.restored, false);
        assert.equal(error.details.outcomeUnknown, fault !== "stopWrites");
        assert.equal(
          error.details.residual,
          fault === "stopWrites" ? "probeNotRestored" : "unknown",
        );
        if (fault === "stopWrites")
          assert.equal(error.details.undoRequired, true);
        return true;
      },
    );
    assert.equal(host.writes, 1);
    assert.equal(host.renders, fault === "pending write" ? 1 : 2);
    assert.equal(access.describe().stopped, fault === "stopWrites");
  });

test("MCP phrase refuses recovery across a session change", async (t) => {
  const { run, host } = await mcpFixture(t);
  const { previewId } = await run(true);
  host.onRender = () => {
    if (host.renders === 2) host.session = "new";
  };
  await assert.rejects(run(false, { previewId }), {
    code: "SYNTHV_SESSION_CHANGED",
    details: {
      restored: false,
      undoRequired: true,
      residual: "probeNotRestored",
      stage: "probeConfirmed",
      cause: "SYNTHV_SESSION_CHANGED",
      outcomeUnknown: false,
      partialWritePossible: true,
    },
  });
  assert.equal(host.writes, 1);
  assert.equal(host.renders, 2);
});

test("phrase trials change only existing, authorized activity and position values and restore them", async (t) => {
  const { config, call, host } = fixture(t);
  Object.assign(host.notes[1]!.phonemeAttributes[0]!, {
    activity: 0.3,
    position: 0.2,
  });
  const before = structuredClone(host.notes);
  config.allowed.push("activity", "position");
  for (const v of config.candidates)
    v.noteEdits[0]!.phonemes.push(
      { phonemeIndex: 1, field: "position", value: 0.4 },
      { phonemeIndex: 1, field: "activity", value: 0.8 },
    );
  host.onRender = () => {
    if (host.renders > 1)
      assert.deepEqual(host.notes[1]!.phonemeAttributes[0], {
        strength: host.renders === 2 ? 1 : -1,
        leftOffset: 0,
        position: 0.4,
        activity: 0.8,
      });
  };
  await runPhraseTrial(config, call, { mode: "trial" });
  assert.deepEqual(host.notes, before);
});

test("MCP phrase trial rejects stale, unpreviewed, changed or read-only requests without effects", async (t) => {
  const { run, read, host, plan, access } = await mcpFixture(t);
  await assert.rejects(run(true, {}, await read("readOnly")), {
    code: "CONTEXT_NOT_WRITE_CAPABLE",
  });
  await assert.rejects(run(false), { code: "PHRASE_PREVIEW_REQUIRED" });
  const { previewId } = await run(true);
  await assert.rejects(
    run(false, { previewId, plan: { ...plan, suffix: "other" } }),
    { code: "PHRASE_PREVIEW_REQUIRED" },
  );
  host.notes[1]!.detune = 5;
  await assert.rejects(run(false, { previewId }), {
    code: "CONTEXT_SCOPE_MISMATCH",
  });
  assert.equal(host.writes + host.renders, 0);
  assert.equal(access.describe().remainingWrites, 9);
});

test("MCP phrase trial refuses a budget that cannot cover restore and blind export", async (t) => {
  const { run, host } = await mcpFixture(t, 7);
  const { previewId } = await run(true);
  await assert.rejects(run(false, { previewId }), { code: "ACCESS_DENIED" });
  assert.equal(host.writes + host.renders, 0);
});

test("preview, reversible joint trials, blind comparison and one confirmed commit", async (t) => {
  const { config, host, call } = fixture(t);
  await runPhraseTrial(config, call, { mode: "preview" });
  assert.equal(host.writes + host.renders, 0);
  assert.equal(host.inverseChecks, 2);
  const before = structuredClone(host.notes);
  const result = await runPhraseTrial(config, call, { mode: "trial" });
  assert.deepEqual(result.undoRecords, { trial: 2, restore: 2, commit: 0 });
  assert.deepEqual(host.notes, before);
  assert.deepEqual(host.points, [{ position: 140, value: 0 }]);
  assert.equal(result.evidence?.length, 6);
  assert.equal(host.renders, 3);
  const choice = {
    mode: "commit" as const,
    baselineId: result.baselineId!,
    candidateId: result.candidates![1]!.candidateId,
  };
  await assert.rejects(
    runPhraseTrial(config, call, { ...choice, baselineId: "wrong" }),
  );
  await assert.rejects(
    runPhraseTrial(config, call, { ...choice, candidateId: "wrong" }),
  );
  await runPhraseTrial(config, call, { mode: "original" });
  assert.equal(host.writes, 4);
  await runPhraseTrial(config, call, choice);
  assert.equal(host.writes, 5);
  assert.equal(host.notes[1]!.detune, 2);
  assert.equal(host.renders, 3);
});

for (const parameter of ["pitchDelta", "gender"]) {
  for (const mode of ["phonemes", "loudness"]) {
    test(
      mode + " alone rejects changed " + parameter + " before preview",
      async (t) => {
        const { config, call, host } = fixture(t);
        const edit = config.candidates[0]!;
        const candidate =
          mode === "loudness"
            ? { loudness: edit.loudness }
            : {
                noteEdits: [
                  { noteIndex: 2, phonemes: edit.noteEdits[0]!.phonemes },
                ],
              };
        const invoke: Call = async (name, request) => {
          if (request.action === "get_phrase_context" && host.contexts === 1)
            host.protectedLanes
              .get(parameter)!
              .push({ position: 150, value: 1 });
          return call(name, request);
        };
        await assert.rejects(
          runPhraseTrial({ ...config, candidates: [candidate] }, invoke, {
            mode: "trial",
          }),
          /external changes/,
        );
        assert.equal(host.writes + host.renders + host.previews.length, 0);
      },
    );
  }
}

test("short authorization blocks trials and a shortened deadline allows only recovery", async (t) => {
  const { config, call, host } = fixture(t);
  const run = () => runPhraseTrial(config, call, { mode: "trial" });
  host.writesExpireAtMs = Date.now() + 10_000;
  await assert.rejects(run(), /expires too soon/);
  assert.equal(host.writes + host.renders, 0);
  host.writesExpireAtMs = Date.now() + 600_000;
  host.onWrite = () => {
    if (host.writes === 1) host.writesExpireAtMs = Date.now() + 20_000;
  };
  await assert.rejects(run(), /expires too soon/);
  assert.equal(host.renders, 1);
  assert.equal(host.writes, 2);
  assert.equal(host.notes[1]!.detune, 0);
});

test("expiry during export reports an unrestored trial without replaying the write", async (t) => {
  const { config, call, host } = fixture(t);
  host.writesExpireAtMs = Date.now() + 600_000;
  host.onRender = () => {
    if (host.renders === 2) host.writesExpireAtMs = Date.now() - 1;
  };
  const events: unknown[] = [];
  await assert.rejects(
    runPhraseTrial(config, call, {
      mode: "trial",
      emit: (event) => events.push(event.event),
    }),
    (e) =>
      e instanceof TrialFailure &&
      e.report.stage === "restore" &&
      e.report.restored === false,
  );
  assert.deepEqual(events, ["trialStarting"]);
  assert.equal(host.writes, 1);
  assert.equal(host.renders, 2);
});

test("target-only dry clip and completed evidence survive a later analysis failure", async (t) => {
  const { config, call, host } = fixture(t);
  const dryBaseline = {
    filePath: resolve(config.outputDirectory, "target.wav"),
    fileStartSeconds: 1,
    expectedFileFingerprint: "d".repeat(64),
  };
  const events: Record<string, unknown>[] = [];
  const invoke: Call = async (name, request) => {
    const result = await call(name, request);
    if (request.action !== "compare_vocal_performance") return result;
    if (host.renders === 3) throw Error("second analysis failed");
    const { timbreBaseline: clip } = request.args as {
      timbreBaseline: typeof dryBaseline & {
        startSeconds: number;
        endSeconds: number;
      };
    };
    const target = clip.startSeconds === 1 && clip.endSeconds === 2;
    assert.equal(
      clip.expectedFileFingerprint,
      target ? "d".repeat(64) : "1".repeat(64),
    );
    return {
      ...(result as object),
      summary: { rmsDeltaDb: 0 },
      timbre: {
        reliable: true,
        distanceDb: 0,
        p90Db: 0,
        coverage: 1,
        baselineFingerprint: clip.expectedFileFingerprint,
      },
    };
  };
  await assert.rejects(
    runPhraseTrial(
      {
        ...config,
        dryBaseline,
        timbreGuard: { maxDistanceDb: 1, maxP90Db: 2, minCoverage: 0.5 },
        holdouts: [{ startSeconds: 0, endSeconds: 0.5, maxRmsDeltaDb: 1 }],
      },
      invoke,
      { mode: "trial", emit: (event) => events.push(event) },
    ),
    /second analysis failed/,
  );
  const completed = events.filter((e) => e.event === "candidateEvaluated");
  assert.equal(completed.length, 1);
  assert.equal(completed[0]!.label, "candidate-1");
  assert.equal(completed[0]!.restored, true);
  assert.equal((completed[0]!.evidence as unknown[]).length, 4);
  assert.equal(
    JSON.stringify(completed).includes(config.outputDirectory),
    false,
  );
  assert.equal(host.writes, 4);
});

for (const fault of [
  "cancel",
  "render",
  "neighbor",
  "session",
  "playback",
  "unknown",
  "budget",
]) {
  test("fail closed on " + fault, async (t) => {
    const { config, host, call } = fixture(t);
    const stop = new AbortController();
    if (fault === "budget") host.remaining = 7;
    host.onWrite = () => {
      if (fault === "unknown") throw new Error("lost receipt");
    };
    host.onRender = () => {
      if (host.renders !== 2) return;
      if (fault === "neighbor") host.notes[0]!.pitch++;
      if (fault === "session") host.session = "other";
      if (fault === "playback") host.playback = "playing";
      if (fault === "cancel") stop.abort();
      if (fault === "render")
        checkedPayload({
          outcome: "failed",
          wrote: false,
          undoRequired: false,
        });
    };
    await assert.rejects(
      runPhraseTrial(config, call, { mode: "trial", signal: stop.signal }),
    );
    const recover = fault === "cancel" || fault === "render";
    assert.equal(host.writes, recover ? 2 : fault === "budget" ? 0 : 1);
    if (recover) assert.equal(host.notes[1]!.detune, 0);
  });
}

test("reject unsafe input, missing original attributes and unapproved changes", async (t) => {
  const { config, host, call } = fixture(t);
  assert.equal(
    phraseTrialSchema.safeParse({
      ...config,
      projectFile: config.originalProjectFile,
    }).success,
    false,
  );
  assert.equal(
    phraseTrialSchema.safeParse({ ...config, voice: {} }).success,
    false,
  );
  await assert.rejects(
    runPhraseTrial({ ...config, allowed: ["strength"] }, call, {
      mode: "trial",
    }),
  );
  await assert.rejects(
    runPhraseTrial({ ...config, firstNote: 3, lastNote: 3 }, call, {
      mode: "trial",
    }),
  );
  host.notes[1]!.phonemeAttributes = [];
  await assert.rejects(runPhraseTrial(config, call, { mode: "trial" }));
  assert.equal(host.writes + host.renders, 0);
});

test("a protected edit between restoration preview and execution stops recovery", async (t) => {
  const { config, host, call } = fixture(t);
  host.onPreview = () => {
    if (host.writes === 1) host.notes[2]!.pitch++;
  };
  await assert.rejects(
    runPhraseTrial(config, call, { mode: "trial" }),
    /Unsafe/,
  );
  assert.equal(host.writes, 1);
  assert.equal(host.renders, 2);
});

for (const kind of ["hardlink", "symlink", "absent", "directory"]) {
  test("reject " + kind + " before any host call", async (t) => {
    const { config } = fixture(t);
    unlinkSync(config.projectFile);
    if (kind === "hardlink")
      linkSync(config.originalProjectFile, config.projectFile);
    if (kind === "symlink")
      symlinkSync(config.originalProjectFile, config.projectFile);
    if (kind === "directory") config.projectFile = config.outputDirectory;
    let calls = 0;
    await assert.rejects(
      runPhraseTrial(
        config,
        async () => {
          calls++;
        },
        { mode: "preview" },
      ),
    );
    assert.equal(calls, 0);
  });
}

test("file replacement during preflight invalidates even a matching host path", async (t) => {
  const { config, host, call } = fixture(t);
  host.onPreview = () => {
    renameSync(config.projectFile, config.projectFile + "-previous");
    writeFileSync(config.projectFile, "", { flag: "wx" });
  };
  await assert.rejects(
    runPhraseTrial(config, call, { mode: "trial" }),
    /identity changed/,
  );
  assert.equal(host.writes + host.renders, 0);
});

for (const field of [
  "pitchAutoMode",
  "attributes",
  "retakeCount",
  "unknown",
  "mismatch",
]) {
  test(
    "protected page contract rejects " + field + " faults before mutation",
    async (t) => {
      const { config, host, call } = fixture(t);
      const corrupt: Call = async (name, input) => {
        const reply = await call(name, input);
        if (input.action === "get_track_notes") {
          const row = (
            reply as { groups: [{ notes: Record<string, unknown>[] }] }
          ).groups[0].notes[1]!;
          if (field === "unknown") row.unrequested = true;
          else if (field === "mismatch") row.detune = 1;
          else delete row[field];
        }
        return reply;
      };
      await assert.rejects(runPhraseTrial(config, corrupt, { mode: "trial" }));
      assert.equal(host.rawReads, 1);
      assert.equal(host.writes + host.renders, 0);
    },
  );
}

for (const field of ["pitchAutoMode", "vibrato", "takeCount"] as const) {
  test(
    "changed " + field + " prevents restoration and stale commit",
    async (t) => {
      const { config, host, call } = fixture(t);
      const trial = await runPhraseTrial(config, call, { mode: "trial" });
      const change = () => {
        if (field === "pitchAutoMode") host.pitchAutoMode = !host.pitchAutoMode;
        else host[field]++;
      };
      change();
      await assert.rejects(
        runPhraseTrial(config, call, {
          mode: "commit",
          baselineId: trial.baselineId!,
          candidateId: trial.candidates![0]!.candidateId,
        }),
        /Confirm/,
      );
      assert.equal(host.writes, 4);
      host.renders = 0;
      host.onRender = () => {
        if (host.renders === 2) change();
      };
      await assert.rejects(
        runPhraseTrial(config, call, { mode: "trial" }),
        /Unsafe/,
      );
      assert.equal(host.writes, 5);
      assert.equal(host.renders, 2);
    },
  );
}

test("Lua accepts the forward edit but rejects the original strength on inverse preview", async (t) => {
  const { config, host, call } = fixture(t);
  host.notes[1]!.phonemeAttributes[0]!.strength = 1.1;
  await assert.rejects(runPhraseTrial(config, call, { mode: "trial" }), (e) => {
    assert.ok(e instanceof TrialFailure);
    assert.equal(e.report.phase, "preflighted");
    assert.deepEqual(e.report.error, { code: "INVALID_ARGUMENT" });
    return true;
  });
  assert.deepEqual(host.previews, [
    "Apply phrase trial",
    "Restore phrase trial",
  ]);
  assert.equal(host.writes + host.renders, 0);
});

test("reject invalid candidate ranges on forward preview and unknown fields before preview", async (t) => {
  const { config, host, call } = fixture(t);
  const attr = host.notes[1]!.phonemeAttributes[0]!;
  Object.assign(attr, { other: 0 });
  await assert.rejects(runPhraseTrial(config, call, { mode: "trial" }));
  Reflect.deleteProperty(attr, "other");
  host.points[0]!.value = 13;
  await assert.rejects(
    runPhraseTrial(config, call, { mode: "trial" }),
    /Unrestorable/,
  );
  host.points[0]!.value = 0;
  assert.equal(host.previews.length, 0);
  config.candidates[0]!.noteEdits[0]!.phonemes[0]!.value = 2;
  assert.equal(phraseTrialSchema.safeParse(config).success, true);
  await assert.rejects(
    runPhraseTrial(config, call, { mode: "trial" }),
    TrialFailure,
  );
  assert.deepEqual(host.previews, ["Apply phrase trial"]);
  assert.equal(host.writes + host.renders, 0);
});

test("host must accept both exact inverse previews as no-ops before rendering", async (t) => {
  const { config, host, call } = fixture(t);
  const suspect: Call = async (name, input) => {
    const result = await call(name, input);
    return host.inverseChecks === 2
      ? { ...(result as object), wouldChange: true }
      : result;
  };
  await assert.rejects(
    runPhraseTrial(config, suspect, { mode: "trial" }),
    /preview scope/,
  );
  assert.equal(host.writes + host.renders, 0);
});

test("float32 anchors verify and restore without tolerating unrelated drift", async (t) => {
  const { config, host, call } = fixture(t);
  host.round = true;
  host.points = [
    { position: 0, value: 0 },
    { position: 300, value: 1 },
  ];
  const before = structuredClone(host.points);
  assert.equal(
    (await runPhraseTrial(config, call, { mode: "trial" })).outcome,
    "restored",
  );
  assert.deepEqual(host.points, before);
  host.renders = 0;
  host.onWrite = () => {
    host.points.find((p) => p.position === 100)!.value += 1e-8;
  };
  await assert.rejects(
    runPhraseTrial(config, call, { mode: "trial" }),
    /Unverified/,
  );
  assert.equal(host.writes, 5);
});

const lost = {
  outcome: "failed",
  traceId: "tr_lost",
  phase: "mutated",
  wrote: null,
  undoRequired: null,
  retry: "check_receipt_then_query",
  recovery: {
    tool: "sv_status",
    arguments: { operation: "receipt", traceId: "tr_lost" },
  },
  error: {
    code: "BRIDGE_TIMEOUT",
    message: "secret lyrics",
    details: { outcomeUnknown: true },
  },
};
for (const stage of ["trial", "restore", "render", "commit"]) {
  test(
    "preserve uncertain " + stage + " receipt without further changes",
    async (t) => {
      const { config, host, call } = fixture(t);
      const choice =
        stage === "commit"
          ? await runPhraseTrial(config, call, { mode: "trial" })
          : undefined;
      const failing: Call = async (name, input) => {
        const result = await call(name, input);
        if (input.preview) return result;
        if (stage === "render") {
          if (input.action === "render_audio" && host.renders === 2)
            return {
              ...lost,
              phase: "renderReadback",
              retry: "inspect_render_outputs",
            };
        } else if (
          input.action === "apply_group_tuning" &&
          host.writes === (stage === "restore" ? 2 : stage === "commit" ? 5 : 1)
        )
          return lost;
        return result;
      };
      await assert.rejects(
        runPhraseTrial(
          config,
          failing,
          choice
            ? {
                mode: "commit",
                baselineId: choice.baselineId!,
                candidateId: choice.candidates![0]!.candidateId,
              }
            : { mode: "trial" },
        ),
        (e) => {
          assert.ok(e instanceof TrialFailure);
          assert.equal(e.report.stage, stage);
          assert.equal(e.report.traceId, lost.traceId);
          assert.equal(e.report.wrote, null);
          assert.equal(e.report.undoRequired, null);
          assert.deepEqual(e.report.recovery, lost.recovery);
          assert.equal(
            JSON.stringify(e.report).includes("secret lyrics"),
            false,
          );
          return true;
        },
      );
      assert.equal(
        host.writes,
        stage === "restore" ? 2 : stage === "commit" ? 5 : 1,
      );
    },
  );
}

test("a derived ID without a completed trial never permits a commit", async (t) => {
  const { config, host, call } = fixture(t);
  const { baselineId } = await runPhraseTrial(config, call, {
    mode: "preview",
  });
  const candidateId = digest({
    plan: phraseTrialSchema.parse(config),
    baselineId,
    index: 1,
  });
  await assert.rejects(
    runPhraseTrial(config, call, {
      mode: "commit",
      baselineId: baselineId!,
      candidateId,
    }),
    /eligible/,
  );
  assert.equal(host.writes, 0);
});

test("a persistent confirmation is scoped, authenticated and single use", async (t) => {
  const { config, host, call } = fixture(t);
  const confirmationDirectory = resolve(config.outputDirectory, "private");
  const result = await runPhraseTrial(config, call, {
    mode: "trial",
    confirmationDirectory,
  });
  const choice = {
    mode: "commit" as const,
    confirmationDirectory,
    baselineId: result.baselineId!,
    candidateId: result.candidates![0]!.candidateId,
  };
  const proof = resolve(
    confirmationDirectory,
    readdirSync(confirmationDirectory).find((p) => p.endsWith(".proof"))!,
  );
  if (process.getuid) {
    assert.equal(statSync(proof).mode & 0o077, 0);
    assert.equal(statSync(confirmationDirectory).mode & 0o077, 0);
  }
  const record = readFileSync(proof);
  assert.equal(record.includes(config.projectFile), false);
  const modified = Buffer.from(record);
  modified[0] = modified[0]! ^ 1;
  writeFileSync(proof, modified);
  await assert.rejects(runPhraseTrial(config, call, choice), /eligible/);
  writeFileSync(proof, record);
  const changed = { ...config, suffix: "other" };
  await assert.rejects(
    runPhraseTrial(changed, call, {
      ...choice,
      candidateId: digest({
        plan: phraseTrialSchema.parse(changed),
        baselineId: choice.baselineId,
        index: 1,
      }),
    }),
    /eligible/,
  );
  assert.equal(host.writes, 4);
  const notes = structuredClone(host.notes);
  const points = structuredClone(host.points);
  await runPhraseTrial(config, call, choice);
  host.notes.splice(0, host.notes.length, ...notes);
  host.points = points;
  writeFileSync(proof, record, { flag: "wx", mode: 0o600 });
  await assert.rejects(runPhraseTrial(config, call, choice), /eligible/);
  assert.equal(host.writes, 5);
});

test("a linked confirmation directory fails before any export or edit", async (t) => {
  const { config, call, host } = fixture(t);
  const confirmationDirectory = resolve(config.outputDirectory, "linked");
  symlinkSync(config.outputDirectory, confirmationDirectory, "junction");
  await assert.rejects(
    runPhraseTrial(config, call, { mode: "trial", confirmationDirectory }),
    /Unsafe phrase confirmation/,
  );
  assert.equal(host.renders + host.writes, 0);
});

test("incomplete measurement invalidates the previous confirmation", async (t) => {
  const { config, host, call } = fixture(t);
  const first = await runPhraseTrial(config, call, { mode: "trial" });
  host.renders = 0;
  const fail: Call = async (tool, input) => {
    if (input.action === "compare_vocal_performance") throw Error("unmeasured");
    return call(tool, input);
  };
  await assert.rejects(
    runPhraseTrial(config, fail, { mode: "trial" }),
    /unmeasured/,
  );
  await assert.rejects(
    runPhraseTrial(config, call, {
      mode: "commit",
      baselineId: first.baselineId!,
      candidateId: first.candidates![0]!.candidateId,
    }),
    /eligible/,
  );
  assert.equal(host.writes, 6);
});

for (const rejected of ["earlyStop", "timbre", "holdout", "conflict"]) {
  test("no commit proof for " + rejected, async (t) => {
    const { plan, host, state, invoke } = dynamicFixture(t);
    plan.feedback.stopOnTarget = true;
    if (rejected === "timbre") state.drift = 3;
    if (rejected === "holdout") state.leak = 3;
    if (rejected === "conflict") state.conflict = true;
    const trial = await runPhraseTrial(plan, invoke, { mode: "trial" });
    const baselineId = trial.baselineId!;
    const skipped = rejected === "earlyStop";
    assert.equal(trial.candidates![0]!.commitEligible, skipped);
    const candidateId = skipped
      ? digest({ plan: phraseTrialSchema.parse(plan), baselineId, index: 2 })
      : trial.candidates![0]!.candidateId;
    const before = host.writes;
    await assert.rejects(
      runPhraseTrial(plan, invoke, { mode: "commit", baselineId, candidateId }),
      /eligible/,
    );
    assert.equal(host.writes, before);
    if (skipped) {
      await runPhraseTrial(plan, invoke, {
        mode: "commit",
        baselineId,
        candidateId: trial.candidates![0]!.candidateId,
      });
      assert.equal(host.writes, before + 1);
    }
  });
}

function dynamicFixture(t: TestContext) {
  const { config, host, call } = fixture(t);
  host.remaining = 12;
  const where = { trackIndex: 1, groupIndex: 1 };
  const parameters = [
    "loudness",
    "pitchDelta",
    "gender",
    "tension",
    "vocalMode_Airy",
    "breathiness",
  ];
  const lanes = new Map(parameters.map((p) => [p, [] as typeof host.points]));
  lanes.set("tension", [
    { position: 50, value: 0 },
    { position: 120, value: 0.25 },
    { position: 260, value: 0 },
  ]);
  const original = structuredClone(lanes);
  const plan = {
    ...config,
    allowed: parameters.slice(3),
    renderBudget: 4,
    expectedRetakes: [
      { noteIndex: 2, takeCount: 0, trackedTakeIds: [] as number[] },
    ],
    candidates: [1, 2, 3].map((i) => ({
      automations: parameters.slice(3).map((parameter) => ({
        parameter,
        points: [{ position: 150, value: i / 4 }],
      })),
    })),
    feedback: {
      reference: {
        filePath: resolve(config.outputDirectory, "ref.wav"),
        expectedFileFingerprint: "a".repeat(64),
      },
      referenceStartSeconds: 5,
      referenceKind: "solo",
      metric: "rmsDeltaDb",
      target: 0,
      tolerance: 0.25,
      stopOnTarget: false,
    },
    holdouts: [{ startSeconds: 0, endSeconds: 0.5, maxRmsDeltaDb: 0.2 }],
    timbreGuard: { maxDistanceDb: 1, maxP90Db: 2, minCoverage: 0.5 },
  };
  const state = {
    tracked: [] as number[],
    batches: [] as number[],
    conflict: false,
    drift: 0,
    leak: 0,
  };
  const preview = { outcome: "preview", wrote: false, undoRecords: 0 };
  const invoke: Call = async (name, request) => {
    if (name === "sv_describe") {
      const { context } = (await call(name, request)) as {
        context: Record<string, unknown>;
      };
      if (context.source === "get_phrase_context")
        context.parameters = parameters;
      return { context };
    }
    const args = request.args as Record<string, unknown>;
    const parameter = String(args?.parameter);
    const points = lanes.get(parameter)!;
    switch (request.action) {
      case "get_phrase_context":
        assert.deepEqual(args.automationParameters, parameters);
        break;
      case "get_note_retakes":
        return {
          ...where,
          noteIndex: 2,
          takeCount: 0,
          trackedTakeIds: state.tracked,
          defaultTakeId: 0,
          contextId: "take",
        };
      case "get_automation":
        return {
          ...where,
          parameter,
          interpolation: parameter.startsWith("vocalMode_")
            ? "cubic"
            : "linear",
          pointCount: points.length,
          totalPointCount: points.length,
          points,
          definition: { range: [-2, 2], defaultValue: 0 },
          returnedRange: { beginPosition: 0, endPosition: 300 },
        };
      case "sample_automation":
        return {
          ...where,
          parameter,
          interpolation: "native",
          sampleCount: 2,
          samples: (args.positions as number[]).map((position) => ({
            position,
            value: 0,
          })),
        };
      case "apply_group_tuning": {
        assert.equal(args.noteEdits, undefined);
        const items = args.automations as {
          parameter: string;
          points: typeof host.points;
          clearMode: string;
          rangeBegin: number;
          rangeEnd: number;
        }[];
        assert.deepEqual(
          items.map((a) => a.parameter),
          parameters.slice(3),
        );
        const restore = args.summary === "Restore phrase trial";
        const changed = !restore || host.writes % 2 !== 0;
        if (request.preview)
          return {
            ...preview,
            traceId: "preview",
            action: request.action,
            target: where,
            plannedChanges: changed ? 3 : 0,
            wouldChange: changed,
            impact: {
              referenceCount: 1,
              voice: false,
              pitchControls: 0,
              notes: 0,
              automations: changed ? 3 : 0,
            },
          };
        assert.equal(restore, host.writes % 2 !== 0);
        if (!restore) assert.deepEqual(lanes, original);
        for (const a of items) {
          assert.deepEqual(
            [a.rangeBegin, a.rangeEnd, a.clearMode],
            [100, 200, "range"],
          );
          if (!restore)
            assert.deepEqual(
              a.points.map((p) => p.position),
              [100, 150, 200],
            );
          const outside = lanes
            .get(a.parameter)!
            .filter((p) => p.position < 100 || p.position > 200);
          lanes.set(
            a.parameter,
            [...outside, ...a.points].sort((a, b) => a.position - b.position),
          );
        }
        host.writes++;
        host.onWrite();
        return {
          ...where,
          traceId: "write",
          action: request.action,
          verified: true,
          undoRecords: 1,
          outcome: "changed",
          changedCount: 3,
          voiceChanged: false,
          pitchControlChangedCount: 0,
          noteEditedCount: 0,
          automationChangedCount: 3,
        };
      }
      case "render_audio": {
        const panel = { bypassGain: false, bypassEffects: true };
        if (request.preview) return { ...preview, ...panel };
        host.renders++;
        host.onRender();
        return {
          ...panel,
          verified: true,
          renderStrategy: "fullThenCrop",
          verifiedWindow: { startSeconds: 0, endSeconds: 3 },
          files: [
            {
              filePath: resolve(
                config.outputDirectory,
                "audio-" + host.renders + ".wav",
              ),
              fileFingerprint: String(host.renders).repeat(64),
              channels: 1,
              sampleRate: 48000,
            },
          ],
        };
      }
      case "compare_vocal_performance": {
        assert.deepEqual(lanes, original);
        const ref = args.reference as { startSeconds: number };
        const external = ref.startSeconds === 5;
        // Synthetic unit-sine RMS, with a fixed gain offset on the baseline.
        const rms = (gain: number) =>
          Math.sqrt(
            Array.from(
              { length: 128 },
              (_, i) => Math.sin((2 * Math.PI * i) / 32) * gain,
            ).reduce((sum, x) => sum + x * x, 0) / 128,
          );
        const delta =
          20 * Math.log10(rms(host.renders === 1 ? 0.5 : 1) / rms(1));
        return {
          summary: { rmsDeltaDb: external ? delta : state.leak },
          quality: {
            canUseFor: {
              pitch: "review",
              rhythm: "yes",
              dynamics: "yes",
              diction: "yes",
            },
            voiceReliability: state.conflict
              ? "stereoPitchConflict"
              : "consistent",
          },
          timbre: {
            baselineFingerprint: (
              args.timbreBaseline as { expectedFileFingerprint: string }
            ).expectedFileFingerprint,
            reliable: true,
            distanceDb: state.drift,
            p90Db: 1,
            coverage: 1,
          },
        };
      }
      case "export_listening_test": {
        const count = (args.sources as unknown[]).length;
        assert.equal(args.blind, true);
        if (request.preview) return preview;
        state.batches.push(count);
        return {
          verified: true,
          blind: true,
          manifestFile: "m",
          revealFile: "r",
          loudnessSpreadLu: 0.1,
        };
      }
    }
    return call(name, request);
  };
  return { plan, host, invoke, lanes, state, original };
}

test("three joint absolute candidates restore empty cubic modes and populated linear lanes before analysis", async (t) => {
  const { plan, host, invoke, lanes, original, state } = dynamicFixture(t);
  const result = await runPhraseTrial(plan, invoke, { mode: "trial" });
  assert.equal(result.renders, 4);
  assert.equal(host.writes, 6);
  assert.equal(result.controls?.seed, "unverified");
  assert.equal(result.controls?.activeTake, "unverified");
  assert.deepEqual(state.batches, [3, 2]);
  assert.deepEqual(lanes, original);
  assert.ok(result.candidates?.every((c) => c.evaluation.improvement! > 0));
  assert.equal(result.evidence?.length, 12);
});
for (const fault of ["none", "conflict", "drift", "leak"]) {
  test(
    "feedback early stop requires clean target and holdout: " + fault,
    async (t) => {
      const { plan, invoke, state } = dynamicFixture(t);
      plan.feedback.stopOnTarget = true;
      if (fault === "conflict") state.conflict = true;
      if (fault === "drift") state.drift = 3;
      if (fault === "leak") state.leak = 2;
      const result = await runPhraseTrial(plan, invoke, { mode: "trial" });
      assert.equal(result.renders, fault === "none" ? 2 : 4);
      assert.equal(
        result.stopReason,
        fault === "none" ? "targetReached" : "completed",
      );
      if (fault !== "none")
        assert.equal(result.candidates![0]!.evaluation.improvement, null);
    },
  );
}
test("reject budget, alias, unauthorized or non-restorable edits before rendering", async (t) => {
  const { plan, invoke, host, lanes } = dynamicFixture(t);
  for (const bad of [
    { renderBudget: 3 },
    { allowed: ["Airy"] },
    { allowed: ["pitchDelta"] },
    { holdouts: [{ startSeconds: 0.5, endSeconds: 1.1, maxRmsDeltaDb: 1 }] },
    {
      candidates: [plan.candidates[0], plan.candidates[1], plan.candidates[0]],
    },
  ]) {
    await assert.rejects(
      runPhraseTrial({ ...plan, ...bad }, invoke, { mode: "trial" }),
    );
  }
  host.remaining = 11;
  await assert.rejects(
    runPhraseTrial(plan, invoke, { mode: "trial" }),
    /budget/,
  );
  host.remaining = 12;
  lanes.get("vocalMode_Airy")!.push({ position: 40, value: 0 });
  await assert.rejects(
    runPhraseTrial(plan, invoke, { mode: "trial" }),
    /empty cubic/,
  );
  assert.equal(host.renders + host.writes, 0);
});
for (const fault of ["PIT", "take", "restore"]) {
  test("stop on " + fault + " drift and never replay a write", async (t) => {
    const { plan, invoke, host, lanes, state } = dynamicFixture(t);
    host.onRender = () => {
      if (host.renders !== 2) return;
      if (fault === "PIT")
        lanes.get("pitchDelta")!.push({ position: 180, value: 1 });
      if (fault === "take") state.tracked = [1];
    };
    host.onWrite = () => {
      if (fault === "restore" && host.writes === 2)
        lanes.get("breathiness")!.push({ position: 170, value: 1 });
    };
    await assert.rejects(
      runPhraseTrial(plan, invoke, { mode: "trial" }),
      /Unsafe/,
    );
    assert.equal(host.renders, 2);
    assert.equal(host.writes, fault === "restore" ? 2 : 1);
  });
}

test("legacy trial detects a tracked ID substitution even at identical take counts", async (t) => {
  const { host, call, config } = fixture(t);
  host.takeCount = 1;
  host.trackedTakeIds = [4];
  host.onRender = () => {
    if (host.renders === 2) host.trackedTakeIds = [5];
  };
  await assert.rejects(
    runPhraseTrial(config, call, { mode: "trial" }),
    /Unsafe/,
  );
  assert.equal(host.writes, 1);
});

test("a settled export with invalid window allows one restore, no subsequent candidate", async (t) => {
  const { host, call, config } = fixture(t);
  const invalid: Call = async (name, args) => {
    const result = await call(name, args);
    return args.action === "render_audio" && host.renders === 2
      ? {
          ...(result as object),
          verifiedWindow: { startSeconds: 0, endSeconds: 10 },
        }
      : result;
  };
  await assert.rejects(runPhraseTrial(config, invalid, { mode: "trial" }));
  assert.equal(host.writes, 2);
  assert.equal(host.renders, 2);
  assert.equal(host.notes[1]!.detune, 0);
});

test("sub-note automation bounds cannot escape the note lock or touch endpoints", async (t) => {
  const { config, call, host } = fixture(t);
  const run = (rangeBegin: number, rangeEnd: number) =>
    runPhraseTrial(
      { ...config, automationRange: { rangeBegin, rangeEnd } },
      call,
      { mode: "preview" },
    );
  await assert.rejects(run(90, 190), /within/);
  await assert.rejects(run(110, 150), /interior/);
  const result = await run(110, 180);
  assert.deepEqual(result.impacts![0]!.loudness, {
    rangeBegin: 110,
    rangeEnd: 180,
  });
  assert.equal(host.writes + host.renders, 0);
});

test("an external dry baseline must reproduce before the first candidate write", async (t) => {
  const { host, invoke, state, plan } = dynamicFixture(t);
  state.drift = 3;
  const dryBaseline = {
    filePath: resolve(plan.outputDirectory, "dry.wav"),
    expectedFileFingerprint: "c".repeat(64),
  };
  await assert.rejects(
    runPhraseTrial({ ...plan, dryBaseline }, invoke, { mode: "trial" }),
    /dry timbre guard/,
  );
  assert.equal(host.renders, 1);
  assert.equal(host.writes, 0);
});

test("preserve confirmed non-delivery and readiness hints without retrying", () => {
  const recovery = {
    tool: "sv_status",
    arguments: { operation: "bridge", waitForReadyMs: 3000 },
    nextAction: "verify_readiness_then_refresh_target",
  };
  assert.throws(
    () =>
      checkedPayload({
        outcome: "failed",
        wrote: false,
        undoRequired: false,
        recovery,
        error: { code: "BRIDGE_TIMEOUT" },
      }),
    (e) => {
      assert.ok(e instanceof TrialFailure);
      assert.deepEqual(e.report.recovery, recovery);
      assert.equal(e.report.outcomeUnknown, false);
      return true;
    },
  );
});

for (const fault of [
  "none",
  "changedAudio",
  "pending",
  "differentBaseline",
  "differentEvidence",
]) {
  test(
    "same-session resume rechecks baseline and accepts only verified restores: " +
      fault,
    async (t) => {
      const { config, call, host } = fixture(t);
      const checkpoint = { evidence: "fixture-bank-take-1", resume: false };
      let change = false;
      let renders = 0;
      let baseHash = "";
      let cached = "";
      const invoke: Call = async (name, request) => {
        if (request.action === "render_audio" && !request.preview) {
          const n = host.notes[1]!.detune;
          if (n === 1 && fault === "pending") throw Error("unknown render");
          const filePath = resolve(
            config.outputDirectory,
            "render" + ++renders + ".wav",
          );
          const buffer = silence(1, 24000);
          buffer.writeInt16LE(256 + n + (change ? 30 : 0), 100);
          writeFileSync(filePath, buffer);
          const fileFingerprint = createHash("sha256")
            .update(buffer)
            .digest("hex");
          if (!n) baseHash = fileFingerprint;
          if (n === 1) cached = filePath;
          return {
            verified: true,
            bypassGain: false,
            bypassEffects: true,
            files: [
              { filePath, fileFingerprint, channels: 1, sampleRate: 8000 },
            ],
          };
        }
        const result = await call(name, request);
        if (request.action === "compare_vocal_performance")
          (
            result as { timbre: { baselineFingerprint: string } }
          ).timbre.baselineFingerprint = baseHash;
        return result;
      };
      const original = structuredClone(host.notes);
      const originalPoints = structuredClone(host.points);
      await assert.rejects(
        runPhraseTrial(config, invoke, {
          mode: "trial",
          checkpoint,
          emit: (row) => {
            if (row.event === "restored")
              throw Error("process interrupted at a verified checkpoint");
          },
        }),
        fault === "pending" ? /unknown/i : /interrupted/,
      );
      if (fault === "pending") {
        // Simulate a manual reset. It still cannot convert an unknown render into a receipt.
        host.notes.splice(0, host.notes.length, ...original);
        host.points = originalPoints;
      }
      if (fault === "changedAudio") writeFileSync(cached, silence(1, 24000));
      if (fault === "differentBaseline") change = true;
      if (fault === "differentEvidence") checkpoint.evidence = "another-take";
      const start = host.writes;
      const resume = runPhraseTrial(config, invoke, {
        mode: "trial",
        checkpoint: { ...checkpoint, resume: true },
      });
      if (fault !== "none") {
        await assert.rejects(resume);
        assert.equal(host.writes, start);
      } else {
        const r = await resume;
        assert.equal(r.reused, 1);
        assert.equal(r.renders, 2);
        assert.equal(r.candidates?.length, 2);
        assert.deepEqual(r.undoRecords, { trial: 1, restore: 1, commit: 0 });
        assert.deepEqual(host.notes, original);
      }
    },
  );
}

test("phrase feedback ranks usable acoustic improvement without committing it", async (t) => {
  const { plan, invoke, lanes, original } = dynamicFixture(t);
  const config = {
    ...plan,
    feedback: {
      ...plan.feedback,
      metric: "cppDeltaDb",
      candidateKind: "drySolo",
      matchScope: "sameLyrics",
      minUsableFrames: 3,
      minUsableCoverage: 0.5,
    },
  };
  const call: Call = async (tool, input) => {
    if (input.action === "compare_vocal_performance") {
      const result = (await invoke(tool, input)) as {
        quality: { timeAlignment: string; canUseFor: { pitch: string } };
      };
      result.quality.canUseFor.pitch = "yes";
      result.quality.timeAlignment = "consistent";
      return {
        ...result,
        rawAndFiltered: { filtered: { pitchPairs: 18, coverage: 0.9 } },
      };
    }
    if (input.action !== "analyze_vocal_acoustics") return invoke(tool, input);
    assert.deepEqual(lanes, original);
    const {
      source: { expectedFileFingerprint: hash },
    } = input.args as { source: { expectedFileFingerprint: string } };
    const { startSeconds, endSeconds } = input.args as {
      startSeconds: number;
      endSeconds: number;
    };
    const value = hash.startsWith("a")
      ? 10
      : [0, 7, 9, 10, 11][Number(hash[0])];
    return {
      startSeconds,
      endSeconds,
      requiresReview: false,
      source: {
        kind: "solo",
        fileFingerprint: hash,
        warnings: [],
        frameCount: 20,
      },
      reference: {
        kind: "solo",
        fileFingerprint: "a".repeat(64),
        warnings: [],
        frameCount: 20,
      },
      comparison: {
        direction: "sourceMinusReference",
        paired: {
          referenceStartSeconds: 5,
          canUseForFeedback: true,
          usablePairs: 18,
          coverage: 0.9,
          deltas: { cppDeltaDb: value! - 10 },
        },
      },
    };
  };
  assert.equal(
    phraseTrialSchema.safeParse({ ...config, timbreGuard: undefined }).success,
    false,
  );
  const r = await runPhraseTrial(config, call, { mode: "trial" });
  assert.equal(r.recommendation?.label, "candidate-2");
  assert.deepEqual(lanes, original);
  assert.equal(r.undoRecords.commit, 0);
});
