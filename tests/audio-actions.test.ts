import assert from "node:assert/strict";
import {
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../src/config.js";
import { createServer } from "../src/server.js";

async function session(t: TestContext, policy?: object) {
  const root = await mkdtemp(
    path.join(await realpath(tmpdir()), "bridge audio "),
  );
  const config = loadConfig(
    policy ? { SYNTHV_AGENT_BRIDGE_POLICY: JSON.stringify(policy) } : {},
    root,
  );
  const server = createServer(config);
  const client = new Client({ name: "window-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  await Promise.all([client.connect(a), server.connect(b)]);
  const filePath = path.join(root, "sample.wav");
  // Mono impulses, 8kHz and exactly one second.
  const wav = Buffer.alloc(16044);
  wav.write("RIFF");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(16000, 40);
  wav.writeInt16LE(8192, 4044);
  await writeFile(filePath, wav);
  const call = async (
    name: string,
    args: object,
    preview = false,
    code?: string,
    action = name === "sv_query"
      ? "analyze_audio_window"
      : "export_audio_window",
  ) => {
    const r = await client.callTool({
      name,
      arguments: { action, args, ...(preview ? { preview } : {}) },
    });
    const value = JSON.parse((r.content as { text: string }[])[0]!.text);
    assert.equal(!!r.isError, !!code);
    assert.equal(value.error?.code, code, JSON.stringify(value).slice(0, 240));
    return value;
  };
  const settings = {
    rightsConfirmed: true,
    startSeconds: 0.25,
    endSeconds: 0.75,
  };
  const dirs = async () =>
    (await readdir(root)).filter((n) => n.startsWith("sv-clips-"));
  const stopWrites = async () => {
    const result = await client.callTool({
      name: "sv_status",
      arguments: { operation: "stopWrites" },
    });
    assert.ok(!result.isError);
  };
  const query = (action: string, args: object, code?: string) =>
    call("sv_query", args, false, code, action);
  return {
    filePath,
    root,
    wav,
    call,
    settings,
    dirs,
    stopWrites,
    query,
    client,
  };
}

test("stopWrites blocks local exports and leaves analysis and preview available", async (t) => {
  const { filePath, call, settings, dirs, stopWrites } = await session(t);
  await stopWrites();
  const source = await call("sv_query", { ...settings, filePath });
  const args = {
    ...settings,
    sources: [{ filePath, expectedFileFingerprint: source.fileFingerprint }],
  };
  assert.equal((await call("sv_command", args, true)).outcome, "preview");
  await call("sv_command", args, false, "ACCESS_DENIED");
  assert.deepEqual(await dirs(), []);
});

test("MCP aligns stems with different origins, validates all guards before exporting and preserves source bytes offline", async (t) => {
  const { filePath, root, wav, call, settings, dirs } = await session(t);
  const source = await call("sv_query", { ...settings, filePath });
  assert.equal(source.frames, 4000);
  assert.equal(source.fft.size, 4096);
  assert.equal(source.peakDbfs, -12.041);
  assert.equal(JSON.stringify(source).includes(root), false);
  const second = path.join(root, "second.wav");
  await writeFile(second, wav);
  const first = { filePath, expectedFileFingerprint: source.fileFingerprint };
  const sources = [
    first,
    { ...first, filePath: second, fileStartSeconds: 0.125 },
  ];
  const args = { ...settings, sources };
  const preview = await call("sv_command", args, true);
  assert.equal(preview.wrote, false);
  assert.deepEqual(await dirs(), []);
  const changed = Buffer.from(wav);
  changed[100] = 1;
  await writeFile(second, changed);
  await call("sv_command", args, false, "AUDIO_FILE_CHANGED");
  assert.deepEqual(await dirs(), []);
  await writeFile(second, wav);
  const result = await call("sv_command", args);
  assert.equal(result.verified, true);
  assert.equal(result.undoRecords, 0);
  assert.equal(result.projectChanged, false);
  assert.equal(result.files.length, 2);
  for (let i = 0; i < 2; i++) {
    const clip = await readFile(
      path.join(root, result.outputFolder, result.files[i].name),
    );
    const start = 4044 - 2000 * i;
    assert.deepEqual(clip.subarray(44), wav.subarray(start, start + 8000));
  }
  assert.notEqual(
    (await call("sv_command", args)).outputFolder,
    result.outputFolder,
  );
  assert.deepEqual(await readFile(filePath), wav);
});

test("spectrum pages cover DC through Nyquist and can be pinned to one file", async (t) => {
  const { filePath, call, settings } = await session(t);
  const args = { ...settings, filePath };
  const summary = await call("sv_query", args);
  assert.equal(summary.spectrum, undefined);
  const pinned = { ...args, expectedFileFingerprint: summary.fileFingerprint };
  const { spectrum } = await call("sv_query", {
    ...pinned,
    spectrum: { limit: 256 },
  });
  assert.equal(spectrum.totalBins, 2049);
  assert.equal(spectrum.firstHz, 0);
  assert.equal(spectrum.stepHz, 8000 / 4096);
  assert.equal(spectrum.dbfs.length, 256);
  assert.equal(spectrum.nextOffset, 256);
  const last = await call("sv_query", {
    ...pinned,
    spectrum: { offset: spectrum.totalBins - 1 },
  });
  assert.equal(last.spectrum.dbfs.length, 1);
  assert.equal(last.spectrum.firstHz, 4000);
  assert.equal(last.spectrum.nextOffset, null);
  for (const page of [{ offset: spectrum.totalBins }, { limit: 257 }]) {
    await call(
      "sv_query",
      { ...pinned, spectrum: page },
      false,
      "INVALID_ARGUMENT",
    );
  }
});

test("WAV operations require rights, explicit paths and launch permission", async (t) => {
  const { filePath, call, settings, dirs } = await session(t, { maxWrites: 0 });
  await call(
    "sv_query",
    { ...settings, filePath, rightsConfirmed: false },
    false,
    "INVALID_ARGUMENT",
  );
  const x = await call("sv_query", { ...settings, filePath });
  const args = {
    ...settings,
    sources: [{ filePath, expectedFileFingerprint: x.fileFingerprint }],
  };
  await call(
    "sv_command",
    { ...args, rightsConfirmed: false },
    true,
    "INVALID_ARGUMENT",
  );
  await call(
    "sv_command",
    { ...args, outputFolder: "untrusted" },
    true,
    "INVALID_ARGUMENT",
  );
  assert.equal((await call("sv_command", args, true)).outcome, "preview");
  await call("sv_command", args, false, "ACCESS_DENIED");
  assert.deepEqual(await dirs(), []);
});

function tone(header: Buffer, hz: number, amplitude: number, harmonic = 0) {
  const wav = Buffer.from(header);
  for (let i = 0; i < 8000; i++) {
    const phase = (2 * Math.PI * i * hz) / 8000;
    wav.writeInt16LE(
      Math.round(
        amplitude * (Math.sin(phase) + harmonic * Math.sin(phase * 2)),
      ),
      44 + 2 * i,
    );
  }
  return wav;
}

test("vocal analysis is offline, paginated, rights-confirmed and fingerprinted", async (t) => {
  const { query, filePath, settings, root, wav, dirs } = await session(t);
  const track = "detect_vocal_pitch";
  await writeFile(filePath, tone(wav, 220, 6000));
  const clip = { ...settings, filePath };
  const r = await query(track, { ...clip, page: { limit: 2 } });
  assert.ok(Math.abs(r.medianF0Hz - 220) < 0.2);
  assert.equal(r.frames.total, 25);
  assert.equal(r.frames.nextOffset, 2);
  assert.deepEqual(
    r.frames.items.map((p: { timeSeconds: number }) => p.timeSeconds),
    [0, 0.02],
  );
  assert.equal(r.clipStartSeconds, 0.25);
  assert.equal(JSON.stringify(r).includes(root), false);
  const pin = { ...clip, expectedFileFingerprint: r.fileFingerprint };
  const tail = await query(track, { ...pin, page: { offset: 24 } });
  assert.equal(tail.frames.items.length, 1);
  assert.equal(tail.frames.nextOffset, null);
  assert.equal(
    (await query(track, { ...pin, pitch: { gateDbfs: -6 } })).voicedFrames,
    0,
  );
  for (const fields of [
    { rightsConfirmed: false },
    { pitch: { minHz: 300, maxHz: 200 } },
    { page: { offset: 25 } },
  ]) {
    await query(track, { ...pin, ...fields }, "INVALID_ARGUMENT");
  }
  await writeFile(filePath, tone(wav, 220, 5500));
  await query(track, pin, "AUDIO_FILE_CHANGED");
  assert.deepEqual(await dirs(), []);
});

test("different harmonics and a one-octave shift preserve relative pitch shape", async (t) => {
  const { query, root, filePath, wav } = await session(t);
  const other = path.join(root, "other.wav");
  await writeFile(filePath, tone(wav, 220, 5000));
  await writeFile(other, tone(wav, 440, 3000, 1.5));
  const reference = { filePath, startSeconds: 0, endSeconds: 1 };
  const candidate = { ...reference, filePath: other };
  const args = { reference, candidate, rightsConfirmed: true };
  const action = "compare_vocal_performance";
  const r = await query(action, { ...args, page: { limit: 5 } });
  assert.ok(Math.abs(r.summary.pitchOffsetCents - 1200) < 1);
  assert.ok(r.summary.centeredPitchMaeCents < 1);
  assert.equal(r.matches.items.length, 5);
  assert.ok(r.matches.items[0].referenceTimeSeconds === 0);
  assert.equal(r.matches.nextOffset, 5);
  assert.equal(JSON.stringify(r).includes(root), false);
  await query(action, { ...args, rightsConfirmed: false }, "INVALID_ARGUMENT");
  await query(
    action,
    {
      ...args,
      candidate: {
        ...candidate,
        expectedFileFingerprint: r.reference.fileFingerprint,
      },
    },
    "AUDIO_FILE_CHANGED",
  );
});

test("MCP curve analysis reports pairwise lag and rejects unaligned or duplicate input", async (t) => {
  const { query } = await session(t);
  const action = "analyze_correlations";
  const x = { name: "a", values: [3, 9, 1, null, 5, 7, 8] };
  const y = { name: "b", values: [null, 3, 9, 1, null, 5, 7] };
  const r = await query(action, {
    series: [x, y],
    method: "spearman",
    maxLag: 2,
  });
  assert.equal(r.pairs[0].best.lag, 1);
  assert.ok(Math.abs(r.pairs[0].best.coefficient - 1) < 1e-9);
  for (const series of [
    [x, x],
    [x, { ...y, values: [1, 2, 3] }],
  ])
    await query(action, { series }, "INVALID_ARGUMENT");
});

test("a controlled parameter sweep measures render changes or accepts explicit data", async (t) => {
  const { query, root, filePath, wav } = await session(t);
  const other = path.join(root, "other.wav");
  await writeFile(filePath, tone(wav, 220, 6000));
  await writeFile(other, tone(wav, 220, 3000));
  const clip = { filePath, startSeconds: 0, endSeconds: 1 };
  const action = "analyze_parameter_sensitivity";
  const parameter = "mixer.gainDecibel";
  const experiment = {
    kind: "renders",
    rightsConfirmed: true,
    baseline: { value: 0, clip },
    variants: [{ value: -6.0206, clip: { ...clip, filePath: other } }],
  };
  const r = await query(action, { parameter, experiment });
  const rms = r.metrics.find((v: { metric: string }) => v.metric === "rmsDbfs");
  assert.ok(Math.abs(rms.localSlope - 1) < 0.001);
  assert.equal(r.observations.length, 2);
  assert.equal(JSON.stringify(r).includes(root), false);
  await query(
    action,
    { parameter, experiment: { ...experiment, rightsConfirmed: false } },
    "INVALID_ARGUMENT",
  );
  const readings = {
    kind: "measurements",
    baseline: { value: 1, metrics: { level: 2 } },
    variants: [{ value: 2, metrics: { level: 4 } }],
  };
  const measured = await query(action, { parameter, experiment: readings });
  assert.equal(measured.metrics[0].localSlope, 2);
  for (const trial of [readings.baseline, { value: 2, metrics: { wrong: 3 } }])
    await query(
      action,
      { parameter, experiment: { ...readings, variants: [trial] } },
      "INVALID_ARGUMENT",
    );
});

test("cached pitch features are bounded to one reference and require a fresh file hash", async (t) => {
  const { filePath, wav } = await session(t);
  const { analyzeVocalClip } = await import("../src/audio/vocal-analysis.js");
  const { pitchDefaults } = await import("../src/audio/voice-types.js");
  const pitch = { ...pitchDefaults, modulation: { minHz: 3, maxHz: 9 } };
  const cache = {};
  const clip = {
    filePath,
    fileStartSeconds: 0,
    startSeconds: 0,
    endSeconds: 0.5,
  };
  const first = await analyzeVocalClip(clip, pitch, cache);
  const pinned = {
    ...clip,
    expectedFileFingerprint: first.descriptor.fileFingerprint,
  };
  assert.equal(
    (await analyzeVocalClip(pinned, pitch, cache)).frames,
    first.frames,
  );
  const moved = await analyzeVocalClip(
    { ...pinned, fileStartSeconds: 1, startSeconds: 1, endSeconds: 1.5 },
    pitch,
    cache,
  );
  assert.equal(moved.descriptor.clipStartSeconds, 1);
  const refreshed = await analyzeVocalClip(clip, pitch, cache);
  assert.notEqual(refreshed.frames, first.frames);
  assert.notEqual(
    (await analyzeVocalClip(clip, { ...pitch, hopMs: 10 }, cache)).frames,
    refreshed.frames,
  );
  // Even a change outside the selected window must invalidate the pinned read.
  wav.writeInt16LE(1, wav.length - 2);
  await writeFile(filePath, wav);
  await assert.rejects(
    analyzeVocalClip(pinned, { ...pitch, hopMs: 10 }, cache),
    { code: "AUDIO_FILE_CHANGED" },
  );
});

test("local exports have per-server receipts without input paths or duplicate file writes", async (t) => {
  const { client, filePath, call, query, settings, dirs } = await session(t);
  const source = await query("analyze_audio_window", { filePath, ...settings });
  const result = await call("sv_command", {
    ...settings,
    sources: [{ filePath, expectedFileFingerprint: source.fileFingerprint }],
  });
  const r = await client.callTool({
    name: "sv_status",
    arguments: { operation: "receipt", traceId: result.traceId },
  });
  const receipt = JSON.parse(
    (r.content as { text: string }[])[0]!.text,
  ).receipt;
  assert.equal(receipt.state, "completed");
  assert.equal(receipt.outputFolder, result.outputFolder);
  assert.equal(
    receipt.files[0].fileFingerprint,
    result.files[0].fileFingerprint,
  );
  assert.ok(!JSON.stringify(receipt).includes(filePath));
  assert.deepEqual(await dirs(), [result.outputFolder]);
});

test("offline articulation follows integer trim, rejects double origins and protects identity across pages", async (t) => {
  const { filePath, query, settings, wav } = await session(t);
  const notes = [1, 2, 3].map((i) => ({
    noteIndex: i,
    lyrics: "a",
    phones: ["a"],
    onset: 200 * i,
    duration: 200,
    phonemeAttributes: [{ strength: 0 }],
  }));
  const score = {
    notes,
    blicksPerQuarter: 1000,
    tempos: [{ position: 0, bpm: 60 }],
  };
  const args = {
    score,
    noteIndices: [2],
    pvZeroProjectSeconds: 0.5,
    rightsConfirmed: true,
  };
  const source = { filePath, trimFrames: 800 };
  const timeline = await query("resolve_vocal_timeline", { ...args, source });
  assert.equal(timeline.items[1].start.fileFrame, 2400);
  assert.ok(timeline.items[1].start.pvSeconds < 0);
  await query(
    "resolve_vocal_timeline",
    { ...args, source: { ...source, fileStartSeconds: 0.1 } },
    "TIMELINE_UNRESOLVED",
  );
  const input = { ...args, lead: source, measure: ["release"], limit: 1 };
  const a = await query("analyze_sung_diction", input);
  assert.equal(a.page.nextOffset, 1);
  assert.equal(a.items[0].inSelection, false);
  assert.ok(!("vowelOnsetMs" in a.items[0].measured));
  const plan = await query("plan_diction_trial", {
    analysisId: a.analysisId,
    goal: "test",
    writeScope: [2],
    variables: [
      {
        noteIndex: 2,
        phonemeIndex: 1,
        symbol: "a",
        field: "strength",
        delta: 0.1,
      },
    ],
  });
  assert.equal(plan.mode, "offline");
  assert.equal(plan.autoCommit, false);
  await query(
    "analyze_sung_diction",
    { ...input, offset: 1 },
    "SOURCE_MISMATCH",
  );
  const page = {
    ...input,
    offset: 1,
    lead: { ...source, expectedFileFingerprint: a.source.sourceFingerprint },
  };
  const b = await query("analyze_sung_diction", page);
  assert.equal(b.revision, a.revision);
  assert.equal(b.items[0].inSelection, true);
  wav[48] = 1;
  await writeFile(filePath, wav);
  await query("analyze_sung_diction", page, "AUDIO_FILE_CHANGED");
  await query(
    "analyze_sung_diction",
    { ...input, rightsConfirmed: !settings.rightsConfirmed },
    "INVALID_ARGUMENT",
  );
});
