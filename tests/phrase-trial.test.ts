import assert from "node:assert/strict";
import { resolve } from "node:path";
import {
  mkdtempSync,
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

function fixture(t: TestContext) {
  const dir = mkdtempSync(resolve(tmpdir(), "phrase-fixture-"));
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
    renders: 0,
    writes: 0,
    contexts: 0,
    points: [{ position: 140, value: 0 }],
    notes,
    pitchAutoMode: false,
    vibrato: 1,
    round: false,
    takeCount: 0,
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
        access: { remainingWrites: host.remaining },
      };
    const where = { trackIndex: 1, groupIndex: 1 };
    if (name === "sv_describe") {
      const raw = String(request.contextId).startsWith("raw");
      return {
        context: {
          targetId: "group",
          mode: "writeIntent",
          ...where,
          kind: "group",
          notes: 3,
          pitchControls: 0,
          parameters: raw ? [] : ["loudness"],
          source: raw ? "get_track_notes" : "get_phrase_context",
        },
      };
    }
    const args = request.args as Record<string, unknown>;
    const preview = { outcome: "preview", wrote: false, undoRecords: 0 };
    const project = (root: Record<string, unknown>) => {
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
      case "get_automation":
        return project({
          ...where,
          interpolation: "Linear",
          parameter: "loudness",
          pointCount: host.points.length,
          totalPointCount: host.points.length,
          points: host.points,
          definition: { range: [-48, 12] },
          returnedRange: { beginPosition: 0, endPosition: 300 },
        });
      case "sample_automation":
        return project({
          ...where,
          parameter: "loudness",
          interpolation: "native",
          sampleCount: 2,
          samples: [100, 200].map((position) => ({
            position,
            value:
              host.points.find((p) => p.position === position)?.value ??
              (host.round ? position / 300 : 0),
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
