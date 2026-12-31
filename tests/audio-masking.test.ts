import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { ActionRegistry } from "../src/action-registry.js";
import type { ActionDependencies } from "../src/actions/index.js";
import { registerListening } from "../src/actions/listening.js";
import type { compareVocalLayers } from "../src/audio/layers.js";
import { silence } from "./fixtures/pcm.js";

const signal = (t: number, hz: number) => Math.sin(2 * Math.PI * hz * t);
const selection = { startSeconds: 2, endSeconds: 3 };
const windows = [
  { label: "A", phoneme: "s", startSeconds: 2, endSeconds: 2.5 },
  { label: "B", phoneme: "s", startSeconds: 2.5, endSeconds: 3 },
];
async function setup(t: TestContext) {
  const root = await mkdtemp(path.join(process.cwd(), ".masking-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let next = 0;
  const source = async (
    fn: (seconds: number, channel: number) => number,
    rate = 24000,
    channels = 1,
    fileStartSeconds = 2,
    duration = 1,
  ) => {
    const offset = Math.round((2 - fileStartSeconds) * rate);
    const wav = silence(channels, offset + rate * duration);
    wav.writeUInt32LE(rate, 24);
    wav.writeUInt32LE(rate * 2 * channels, 28);
    for (let i = 0; i < rate * duration; i++)
      for (let c = 0; c < channels; c++)
        wav.writeInt16LE(
          Math.round(fn(i / rate, c) * 15000),
          44 + 2 * ((offset + i) * channels + c),
        );
    const filePath = path.join(root, `${next++}.wav`);
    await writeFile(filePath, wav);
    return { filePath, fileStartSeconds };
  };
  const actions = new ActionRegistry();
  registerListening({ actions } as ActionDependencies);
  const action = actions.definitions.get("compare_vocal_layers")!;
  const query = (
    layers: Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ) =>
    action.invoke({
      ...selection,
      rightsConfirmed: true,
      layers,
      windows,
      ...extra,
    }) as ReturnType<typeof compareVocalLayers>;
  return { source, query, root };
}

test("opposite band changes remain local to caller-labeled phonemes and distinct from masking", async (t) => {
  const { source, query, root } = await setup(t);
  const synth = await source(
    (t) => 0.4 * signal(t, 6000) + 0.5 * signal(t, 440),
  );
  const dry = await source(
    (t) => (t < 0.5 ? 0.8 : 0.2) * signal(t, 6000) + 0.5 * signal(t, 440),
  );
  const accompaniment = await source((t) =>
    t < 0.5 ? signal(t, 6000) : signal(t, 250),
  );
  const result = await query({ synth, dry, accompaniment, mix: dry });
  assert.equal(JSON.stringify(result).includes(root), false);
  assert.deepEqual(
    result.windowMeasurement!.bandEdgesHz.slice(5, 7),
    [4000, 8000],
  );
  for (const [i, w] of result.windows!.entries()) {
    assert.equal(w.label, windows[i]!.label);
    assert.equal(w.phoneme, "s");
    const dryPair = w.comparisons.find((c) => c.layer === "dry")!;
    assert.ok(Math.abs(dryPair.bandDeltaDb[5]! - (i ? -6.02 : 6.02)) < 0.1);
    assert.ok(
      Math.abs(dryPair.onsetBandDeltaDb[5]! - (i ? -6.02 : 6.02)) < 0.1,
    );
    assert.ok(
      i
        ? dryPair.bandToFullDeltaDb[5]! < -3
        : dryPair.bandToFullDeltaDb[5]! > 2,
    );
    assert.equal(dryPair.maskingFraction, null);
    assert.equal(
      w.comparisons.find((c) => c.layer === "mix")!.maskingFraction,
      null,
    );
    assert.equal(
      w.comparisons.find((c) => c.layer === "accompaniment")!
        .maskingFraction![5],
      i ? 0 : 1,
    );
    assert.ok(Number.isFinite(w.layers.dry!.loudnessLufs));
  }
});

test("simultaneous masking ignores disjoint bursts, incomplete bands and missing leads", async (t) => {
  const { source, query } = await setup(t);
  const dry = await source((t) => (t < 0.25 ? signal(t, 3000) : 0), 8000);
  const effects = await source((t) => (t >= 0.25 ? signal(t, 3000) : 0), 44100);
  const result = await query({ dry, effects });
  const w = result.windows![0]!;
  assert.equal(w.layers.dry!.bandDbfs[5], null);
  assert.equal(w.comparisons[0]!.bandDeltaDb[5], null);
  assert.equal(w.comparisons[0]!.maskingFraction![4], 0);
  assert.equal(result.windows![1]!.layers.dry!.rmsDbfs, null);
  assert.equal(result.windows![1]!.comparisons[0]!.maskingFraction![4], null);
  const noLead = await query({ effects, mix: dry });
  assert.equal(noLead.windows![0]!.comparisons[0]!.maskingFraction, null);
});

test("mid/side, polarity cancellation, mono, silence and conflicting stereo pitch", async (t) => {
  const { source, query } = await setup(t);
  const dry = await source((t) => signal(t, 220));
  const doubleLeft = await source((t) => signal(t, 220), 16000, 2);
  const doubleRight = await source(
    (t, c) => (c ? -1 : 1) * signal(t, 220),
    16000,
    2,
  );
  const mix = await source((t, c) => signal(t, c ? 440 : 220), 16000, 2);
  const effects = await source(() => 0, 16000, 2);
  const result = await query({ dry, doubleLeft, doubleRight, mix, effects });
  const w = result.windows![0]!;
  assert.equal(w.layers.dry!.stereo, null);
  const same = w.layers.doubleLeft!.stereo!,
    anti = w.layers.doubleRight!.stereo!;
  assert.equal(same.phaseCorrelation, 1);
  assert.equal(same.foldLossDb, 0);
  assert.equal(same.sideDbfs, null);
  assert.equal(anti.phaseCorrelation, -1);
  assert.equal(anti.completeCancellation, true);
  assert.equal(anti.midDbfs, null);
  assert.equal(anti.foldLossDb, null);
  assert.equal(anti.sideDbfs, same.midDbfs);
  assert.equal(w.layers.effects!.stereo!.completeCancellation, false);
  assert.equal(w.layers.mix!.stereoPitchConflict, true);
  assert.equal(
    w.comparisons.find((c) => c.layer === "mix")!.pitchOffsetCents,
    null,
  );
});

test("declared trim, residual onset and octave offsets stay separate on mixed sample clocks", async (t) => {
  const { source, query } = await setup(t);
  const dry = await source(
    (t) => (t >= 0.1 && t < 0.4 ? signal(t, 440) : 0),
    44100,
    1,
    1,
  );
  const lowOctave = await source(
    (t) => (t >= 0.14 && t < 0.44 ? signal(t, 220) : 0),
    16000,
  );
  const result = await query({ dry, lowOctave });
  const w = result.windows![0]!,
    pair = w.comparisons[0]!;
  assert.equal(result.layers.dry!.sampleRate, 44100);
  assert.equal(w.layers.dry!.startFrame, 44100);
  assert.equal(w.layers.lowOctave!.startFrame, 0);
  assert.equal(pair.fileStartDeltaMs, 1000);
  assert.equal(pair.firstActiveDeltaMs, 40);
  assert.equal(pair.estimatedLagMs, 40);
  assert.ok(Math.abs(Number(pair.pitchOffsetCents) + 1200) < 5);
  assert.equal(result.commonOriginVerified, false);
});

test("reject invalid intervals, work amplification, authorization and stale sources", async (t) => {
  const { source, query } = await setup(t);
  const dry = await source(() => 0);
  for (const invalid of [
    [],
    Array(13).fill(selection),
    [{ ...selection, label: " " }],
    [{ ...selection, unknown: 0 }],
  ])
    await assert.rejects(query({ dry }, { windows: invalid }), {
      code: "INVALID_ARGUMENT",
    });
  for (const invalid of [
    [{ ...selection, startSeconds: 1.99 }],
    [{ ...selection, endSeconds: 3.01 }],
    [{ ...selection, endSeconds: 2.009 }],
    Array(2).fill({ ...selection, endSeconds: 32 }),
  ])
    await assert.rejects(
      query(
        { dry },
        {
          windows: invalid,
          ...(invalid.length === 2 ? { endSeconds: 32 } : {}),
        },
      ),
      { code: "INVALID_AUDIO_WINDOW" },
    );
  await assert.rejects(query({ dry }, { rightsConfirmed: false }), {
    code: "INVALID_ARGUMENT",
  });
  await assert.rejects(
    query({ dry: { ...dry, expectedFileFingerprint: "0".repeat(64) } }),
    { code: "AUDIO_FILE_CHANGED" },
  );
});

test("trailing three-second LUFS needs context and mono doubles only pair on matching clocks", async (t) => {
  const { source, query } = await setup(t);
  const doubleLeft = await source((t) => signal(t, 440), 16000, 1, 2, 4);
  const doubleRight = await source((t) => -signal(t, 440), 16000, 1, 1, 4);
  const extra = {
    endSeconds: 6,
    windows: [
      { startSeconds: 5.9, endSeconds: 6 },
      selection,
      { startSeconds: 4.9, endSeconds: 5 },
    ],
  };
  const result = await query({ doubleLeft, doubleRight }, extra);
  const w = result.windows![0]!;
  assert.equal(w.pairedDoubles!.completeCancellation, true);
  assert.equal(w.layers.doubleLeft!.loudnessLufs, null);
  assert.equal(result.windows![1]!.layers.doubleLeft!.shortTermLufs, null);
  for (const i of [0, 2]) {
    const level = result.windows![i]!.layers.doubleLeft!.shortTermLufs;
    assert.ok(
      level !== null &&
        Math.abs(level - result.layers.doubleLeft!.loudnessLufs!) < 0.01,
    );
  }
  const other = await source((t) => signal(t, 440), 8000);
  assert.equal(
    (await query({ doubleLeft, doubleRight: other })).windows![0]!
      .pairedDoubles,
    null,
  );
});

test("nine layers and twelve windows stay bounded without leaking PCM, frames or paths", async (t) => {
  const { source, query, root } = await setup(t);
  const roles = [
    "synth",
    "dry",
    "doubles",
    "doubleLeft",
    "doubleRight",
    "lowOctave",
    "effects",
    "accompaniment",
    "mix",
  ];
  const layers: Record<string, unknown> = {};
  for (const [i, role] of roles.entries())
    layers[role] = await source(
      (t, c) => signal(t, 220 + i * 10) * (c ? 0.5 : 1),
      48000,
      2,
    );
  const intervals = Array.from({ length: 12 }, (_, i) => ({
    startSeconds: 2 + i / 12,
    endSeconds: 2 + (i + 1) / 12,
  }));
  const before = performance.now();
  const result = await query(layers, { windows: intervals });
  const elapsed = performance.now() - before;
  const json = JSON.stringify(result);
  assert.equal(result.windows!.length, 12);
  assert.deepEqual(result.missingLayers, []);
  for (const w of result.windows!) {
    assert.equal(w.comparisons.length, 8);
    assert.equal(Object.keys(w.layers).length, 9);
    assert.ok(Math.abs(w.layers.mix!.stereo!.foldLossDb! - 0.458) < 0.01);
  }
  assert.ok(!json.includes(root));
  assert.doesNotMatch(json, /"(samples|tiles|pitch|pcm|matches)":\[/u);
  assert.ok(Buffer.byteLength(json) < 128 * 1024);
  t.diagnostic(
    `9 × 48 kHz stereo, 1 s, 12 windows: ${elapsed.toFixed(1)} ms, ${Buffer.byteLength(json)} bytes`,
  );
});

test("10 ms clips preserve float headroom, silence and fractional frame boundaries", async (t) => {
  const { source, query, root } = await setup(t);
  const rate = 11025;
  const pcm = silence(1, rate * 2);
  pcm.writeUInt16LE(3, 20);
  pcm.writeUInt32LE(rate, 24);
  pcm.writeUInt32LE(rate * 4, 28);
  pcm.writeUInt16LE(4, 32);
  pcm.writeUInt16LE(32, 34);
  for (let i = 0; i < rate; i++)
    pcm.writeFloatLE(2 * signal(i / rate, 1500), 44 + 4 * i);
  const filePath = path.join(root, "float.wav");
  await writeFile(filePath, pcm);
  const dry = { filePath, fileStartSeconds: 2 };
  const effects = await source(() => 0, 8000);
  const result = await query(
    { dry, effects },
    { windows: [{ startSeconds: 2.01, endSeconds: 2.02 }] },
  );
  const w = result.windows![0]!;
  assert.equal(w.layers.dry!.startFrame, 110);
  assert.equal(w.layers.dry!.endFrameExclusive, 221);
  assert.ok(w.layers.dry!.peakDbfs! > 6);
  assert.ok(w.layers.dry!.bandDbfs[3]! > 0);
  assert.equal(w.layers.dry!.bandDbfs[5], null);
  assert.equal(w.comparisons[0]!.maskingFraction![3], 0);
  assert.equal(w.comparisons[0]!.estimatedLagMs, null);
  assert.equal(w.comparisons[0]!.pitchOffsetCents, null);
});
