import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ActionRegistry } from "../src/action-registry.js";
import { registerAcoustics } from "../src/actions/acoustics.js";
import type { analyzeVocalAcoustics } from "../src/audio/acoustics.js";

const registry = new ActionRegistry();
registerAcoustics({ actions: registry });
const action = registry.definitions.get("analyze_vocal_acoustics")!;
type Report = Awaited<ReturnType<typeof analyzeVocalAcoustics>>;
const invoke = (filePath: string, extra: Record<string, unknown> = {}) =>
  action.invoke({
    rightsConfirmed: true,
    source: { filePath },
    startSeconds: 0,
    endSeconds: 1,
    ...extra,
  }) as Promise<Report>;

async function wav(
  t: TestContext,
  sample: (s: number, ch: number) => number,
  rate = 16000,
  channels = 1,
) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "sv-acoustics-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "test.wav");
  const size = rate * channels * 2;
  const bytes = Buffer.alloc(size + 44);
  bytes.write("RIFF");
  bytes.writeUInt32LE(size + 36, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(channels, 22);
  bytes.writeUInt32LE(rate, 24);
  bytes.writeUInt32LE(size, 28);
  bytes.writeUInt16LE(channels * 2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(size, 40);
  for (let i = 0; i < rate; i++)
    for (let c = 0; c < channels; c++)
      bytes.writeInt16LE(
        Math.round(sample(i / rate, c) * 32767),
        44 + 2 * (channels * i + c),
      );
  await writeFile(path, bytes);
  return path;
}
function tone(t: number, f = 200) {
  const a = 2 * Math.PI * f * t;
  return (
    0.35 * Math.sin(a) +
    0.175 * Math.sin(2 * a) +
    0.07 * Math.sin(3 * a) +
    0.04 * Math.sin(4 * a)
  );
}
function noise() {
  let state = 131;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 31 - 1;
  };
}

test("native timeline, separate steady baselines and stable release comparison", async (t) => {
  const build = (gain: number, db: number) => (s: number) =>
    gain * tone(s) * (s < 0.5 ? 1 : 10 ** (db / 20));
  const filePath = await wav(t, build(0.4, -9.8), 44100);
  const other = await wav(t, build(0.9, -15.2));
  const result = await invoke(filePath, {
    startSeconds: 18,
    endSeconds: 19,
    source: { filePath, fileStartSeconds: 18, kind: "solo" },
    reference: { filePath: other, fileStartSeconds: 18 },
    segments: [
      { role: "steady", startSeconds: 18.1, endSeconds: 18.4 },
      { role: "release", startSeconds: 18.6, endSeconds: 18.8 },
      { role: "tail", startSeconds: 18.85, endSeconds: 19 },
    ],
  });
  const { source, reference, comparison } = result;
  assert.ok(Math.abs(source.segments[1]!.relativeDb! + 9.8) < 0.01);
  assert.ok(Math.abs(reference!.segments[1]!.relativeDb! + 15.2) < 0.01);
  assert.ok(Math.abs(comparison!.segments[1]!.relativeDb! - 5.4) < 0.01);
  assert.equal(source.frames[0]!.timeSeconds, 18);
  assert.ok(source.reliableSummary.frames > 65);
  assert.ok(source.reliableSummary.meanCppDb! > 0);
  assert.ok(source.reliableSummary.meanHnrDb! > 20);
  assert.ok(Math.abs(source.reliableSummary.meanH1MinusH2Db! - 6.02) < 1);
  assert.ok(source.reliableSummary.meanTiltDbPerOctave! < 0);
  assert.ok(source.reliableSummary.meanAperiodicity! < 0.01);
});

test("5 ms pages require pinned WAVs, preserve flux and full summaries", async (t) => {
  const path = await wav(t, (s) => tone(s));
  const args = { hopMs: 5, limit: 5 };
  const { source, page } = await invoke(path, args);
  assert.equal(page.total, 200);
  assert.equal(page.nextOffset, 5);
  assert.equal(source.frames.length, 5);
  assert.equal(source.settings.pitchHopMs, 10);
  const sourceArg = {
    filePath: path,
    expectedFileFingerprint: source.fileFingerprint,
  };
  await assert.rejects(invoke(path, { ...args, offset: 5 }), {
    code: "SOURCE_MISMATCH",
  });
  await assert.rejects(
    invoke(path, {
      ...args,
      offset: 5,
      source: sourceArg,
      reference: { filePath: path },
    }),
    { code: "SOURCE_MISMATCH" },
  );
  await assert.rejects(
    invoke(path, {
      source: { ...sourceArg, expectedFileFingerprint: "b".repeat(64) },
    }),
    { code: "AUDIO_FILE_CHANGED" },
  );
  const next = await invoke(path, { ...args, offset: 5, source: sourceArg });
  assert.equal(next.source.frames[0]!.timeSeconds, 0.025);
  assert.notEqual(next.source.frames[0]!.spectralFlux, null);
  assert.deepEqual(next.source.summary, source.summary);
  assert.deepEqual(next.source.reliableSummary, source.reliableSummary);
});

test("unreliable inputs never contribute to reliableSummary", async (t) => {
  const conflict = await wav(t, (s, ch) => tone(s, ch ? 320 : 200), 16000, 2);
  const high = await wav(t, (s) => tone(s, 640));
  const solo = await wav(t, (s) => tone(s));
  const silent = await wav(t, () => 0);
  for (const [filePath, kind, reason] of [
    [conflict, "solo", "stereoPitchConflict"],
    [high, "solo", "highF0"],
    [solo, "layered", "layeredVocals"],
    [solo, "separated", "possibleSeparationResidue"],
    [silent, "solo", "belowEnergyGate"],
  ] as const) {
    const { source } = await invoke(filePath, {
      source: { filePath, kind },
      limit: 0,
    });
    assert.ok(source.warnings.includes(reason));
    assert.equal(source.frames.length, 0);
    assert.equal(source.summary.frames, 100);
    assert.equal(source.reliableSummary.frames, 0);
    for (const k of [
      "meanHnrDb",
      "meanCppDb",
      "meanAperiodicity",
      "meanTiltDbPerOctave",
      "meanH1MinusH2Db",
    ] as const)
      assert.equal(source.reliableSummary[k], null);
    if (filePath === silent)
      assert.equal(source.events.stats.silence!.durationMs, 1000);
  }
});

test("release slope, breath candidate and diction boundaries stay distinct", async (t) => {
  const random = noise();
  const path = await wav(t, (s) =>
    s < 0.1 || s > 0.9
      ? 0
      : s < 0.65
        ? tone(s) * 10 ** (-Math.max(0, s - 0.4) * 2)
        : 0.025 * random(),
  );
  const { source } = await invoke(path, {
    syllables: [
      { noteIndex: 3, startSeconds: 0.1, endSeconds: 0.68, phones: ["a"] },
    ],
    segments: [
      { role: "steady", startSeconds: 0.15, endSeconds: 0.35 },
      { role: "release", startSeconds: 0.42, endSeconds: 0.6 },
      { role: "tail", startSeconds: 0.7, endSeconds: 0.88 },
      {
        role: "phoneme",
        noteIndex: 3,
        phonemeIndex: 1,
        startSeconds: 0.12,
        endSeconds: 0.35,
        uncertaintyMs: 5,
      },
    ],
  });
  assert.ok(Math.abs(source.segments[1]!.levelSlopeDbPerSecond! + 40) < 2);
  assert.ok(source.segments[2]!.meanAperiodicHighDbfs! < -20);
  assert.equal(source.events.stats.breath!.count, 1);
  const syllable = source.diction!.items[0]!;
  assert.equal(syllable.noteIndex, 3);
  assert.equal(syllable.boundaries.vowelOnset!.source, "pcmWithPhonePrior");
  assert.ok(
    syllable.boundaries.vowelOnset!.rangeMs[0] <
      syllable.boundaries.vowelOnset!.rangeMs[1],
  );
  assert.ok(syllable.nucleus!.voicedFrames > 10);
  assert.equal(source.segments[3]!.phonemeIndex, 1);
});

test("noise reduces periodicity, opposing channel polarity preserves energy", async (t) => {
  const random = noise();
  const path = await wav(
    t,
    (s, c) => tone(s) * (c ? -1 : 1) + (s > 0.5 ? 0.16 * random() : 0),
    16000,
    2,
  );
  const { source } = await invoke(path, {
    segments: [
      { role: "steady", startSeconds: 0.1, endSeconds: 0.4 },
      { role: "tail", startSeconds: 0.6, endSeconds: 0.9 },
    ],
  });
  const [a, b] = source.segments;
  assert.ok(a!.meanHnrDb! > b!.meanHnrDb! + 10);
  assert.ok(b!.meanAperiodicity! > a!.meanAperiodicity! + 0.02);
  assert.ok(a!.rmsDbfs! > -20);
  assert.ok(source.events.stats.vowelNoise!.count > 0);
});

test("strict local-only validation fails before analysis", async () => {
  assert.equal(action.annotations.readOnlyHint, true);
  for (const args of [
    { rightsConfirmed: false },
    { hopMs: 1 },
    { limit: 65 },
    { trackIndex: 1 },
    { segments: [{ role: "phoneme", startSeconds: 0, endSeconds: 0.1 }] },
    { segments: [{ role: "steady", startSeconds: 0, endSeconds: 1.1 }] },
    {
      syllables: [{ noteIndex: 0, phones: [], startSeconds: 0, endSeconds: 1 }],
    },
  ])
    await assert.rejects(invoke("relative.wav", args), {
      code: "INVALID_ARGUMENT",
    });
  await assert.rejects(invoke("relative.wav"), { code: "LOCAL_FILE_REQUIRED" });
});

test("reliableSummary uses exactly usable centers even for mixed quality", async (t) => {
  const path = await wav(t, (s) => tone(s, s < 0.25 ? 200 : 600));
  const { source } = await invoke(path, { limit: 64, endSeconds: 0.5 });
  const usable = source.frames.filter((f) => f.reliability === "usable");
  assert.ok(usable.length > 5 && usable.length < 25);
  assert.equal(source.reliableSummary.frames, usable.length);
  assert.equal(source.reliableSummary.usableFrames, usable.length);
  for (const [metric, key] of [
    ["meanHnrDb", "hnrDb"],
    ["meanCppDb", "cppDb"],
    ["meanAperiodicity", "aperiodicity"],
    ["meanTiltDbPerOctave", "spectralTiltDbPerOctave"],
    ["meanH1MinusH2Db", "h1MinusH2Db"],
  ] as const) {
    const average = usable.reduce((s, f) => s + f[key]!, 0) / usable.length;
    assert.ok(Math.abs(source.reliableSummary[metric]! - average) < 0.0001);
  }
});

test("sustained broadband noise without boundaries remains unresolved", async (t) => {
  const random = noise();
  const path = await wav(t, () => random() * 0.18, 8000);
  const { source } = await invoke(path);
  assert.equal(source.events.stats.breath!.count, 0);
  assert.equal(source.events.stats.unresolvedNoise!.count, 1);
  assert.equal(source.reliableSummary.frames, 0);
  assert.equal(source.frames[4]!.cppDb, null);
  assert.equal(source.frames[4]!.hnrDb, null);
  assert.equal(source.frames[4]!.formantCandidatesHz, null);
});

test("harmonic-envelope peaks stay candidates and cancellation reaches the WAV reader", async (t) => {
  const path = await wav(t, (s) => {
    const x = s * 2 * Math.PI * 180;
    return (
      0.2 * Math.sin(x) +
      0.1 * Math.sin(2 * x) +
      0.3 * Math.sin(3 * x) +
      0.1 * Math.sin(4 * x) +
      0.04 * Math.sin(5 * x)
    );
  });
  const { source } = await invoke(path);
  assert.ok(
    source.frames[5]!.formantCandidatesHz!.some((v) => Math.abs(v - 540) < 10),
  );
  await assert.rejects(
    action.invoke(
      {
        source: { filePath: path },
        startSeconds: 0,
        endSeconds: 1,
        rightsConfirmed: true,
      },
      { preview: false, signal: AbortSignal.abort() },
    ),
    { code: "BRIDGE_CANCELLED" },
  );
});

test("offline diction exposes fallback and uncertainty without accessing any live client", async (t) => {
  const { registerDiction } = await import("../src/actions/diction.js");
  const actions = new ActionRegistry();
  const client = new Proxy(
    {},
    {
      get() {
        throw new Error("Unexpected client access");
      },
    },
  ) as Parameters<typeof registerDiction>[0]["client"];
  registerDiction({ actions, client });
  const filePath = await wav(t, (s) => (s < 0.1 || s > 0.7 ? 0 : tone(s)));
  const result = (await actions.definitions
    .get("analyze_sung_diction")!
    .invoke({
      rightsConfirmed: true,
      lead: { filePath },
      responseMode: "full",
      score: {
        blicksPerQuarter: 1000,
        tempos: [{ position: 0, bpm: 60 }],
        notes: [{ noteIndex: 1, onset: 100, duration: 600, phones: ["a"] }],
      },
    })) as {
    alignmentStatus: { hfa: string; fallbackProfiles: string[] };
    items: { boundaries: { vowelOnset: { source: string } } }[];
  };
  assert.ok(
    ["unconfigured", "configuredUnverified"].includes(
      result.alignmentStatus.hfa,
    ),
  );
  assert.deepEqual(result.alignmentStatus.fallbackProfiles, [
    "generic",
    "mandarin",
  ]);
  assert.equal(
    result.items[0]!.boundaries.vowelOnset.source,
    "pcmWithPhonePrior",
  );
});

test("short and extended noise before periodic onset yield distinct candidate types", async (t) => {
  const random = noise();
  const filePath = await wav(t, (s) => {
    if (s < 0.12 || (s >= 0.5 && s < 0.55)) return 0.15 * random();
    if (s >= 0.4 && s < 0.5) return 0;
    return tone(s);
  });
  const { source } = await invoke(filePath);
  assert.equal(source.events.stats.aspiratedBurst!.count, 1);
  assert.equal(source.events.stats.sibilance!.count, 1);
  assert.equal(source.events.stats.breath!.count, 0);
});

// An impulse train through a glottal low-pass and four second-order
// resonators. Pole angles are the independent ground truth in Hz.
function tract(rate: number, centers: number[], f0: number) {
  const data = new Float64Array(rate);
  let prev = 0;
  for (let i = 0; i < data.length; i++) {
    const pulse = i % Math.round(rate / f0) === 0 ? 1 : 0;
    prev = 0.96 * prev + pulse;
    data[i] = prev;
  }
  centers.forEach((hz, index) => {
    const r = Math.exp((-Math.PI * [75, 100, 130, 160][index]!) / rate);
    const c = 2 * r * Math.cos((2 * Math.PI * hz) / rate);
    for (let i = 2; i < data.length; i++)
      data[i] = data[i]! + c * data[i - 1]! - r * r * data[i - 2]!;
  });
  let peak = 0;
  for (const x of data) peak = Math.max(peak, Math.abs(x));
  return data.map((x) => (x * 0.85) / peak);
}

test("LPC recovers known F1–F4 across native rates without stereo cancellation", async (t) => {
  for (const [rate, centers, f0, channels] of [
    [16000, [320, 2280, 2900, 3770], 120, 1],
    [44100, [500, 1500, 2500, 3500], 150, 1],
    [48000, [460, 1250, 2530, 3640], 120, 2],
    [16000, [730, 1090, 2440, 3500], 120, 1],
  ] as const) {
    const signal = tract(rate, [...centers], f0);
    const filePath = await wav(
      t,
      (s, c) => signal[Math.round(s * rate)]! * (c ? -1 : 1),
      rate,
      channels,
    );
    const { source } = await invoke(filePath, { limit: 64 });
    const estimates = source.frames.filter((f) => f.formantsHz !== null);
    const errors = estimates.map((f) =>
      Object.values(f.formantsHz!).map((v, i) => Math.abs(v - centers[i]!)),
    );
    const mae = centers.map(
      (_, i) => errors.reduce((s, e) => s + e[i]!, 0) / errors.length,
    );
    assert.ok(source.formantSummary.validFrames > 75);
    assert.ok(source.formantSummary.medianHz);
    assert.ok(
      Object.values(source.formantSummary.medianHz).every(
        (v, i) => Math.abs(v - centers[i]!) < 65,
      ),
    );
    assert.ok(estimates.length >= 45);
    assert.ok(mae.every((v) => v < 65));
    assert.ok(errors.every((e) => e.every((v) => v < 100)));
    assert.ok(
      estimates.every(
        (f) => f.reliability === "usable" && f.formantConfidence !== null,
      ),
    );
    assert.equal(source.frames[0]!.formantsHz, null);
    assert.equal(source.frames[0]!.formantInvalidReason, "unreliableFrame");
    assert.match(source.settings.spectrum.formants.method, /LPC/);
  }
});

test("LPC masks unsupported estimates independently from tuning metrics", async (t) => {
  const narrow = await wav(t, (s) => tone(s), 8000);
  const weak = await wav(t, (s) => tone(s));
  const silent = await wav(t, () => 0);
  const signal = tract(16000, [500, 1500, 2500, 3500], 120);
  const filePath = await wav(t, (s) => signal[Math.round(s * 16000)]!);
  for (const [path, kind, reason] of [
    [narrow, "solo", "insufficientBandwidth"],
    [weak, "solo", "unresolvedOrAmbiguousResonances"],
    [silent, "solo", "unreliableFrame"],
    [filePath, "layered", "unreliableFrame"],
    [filePath, "separated", "unreliableFrame"],
  ] as const) {
    const { source } = await invoke(path, { source: { filePath: path, kind } });
    assert.equal(source.formantSummary.medianHz, null);
    assert.equal(source.frames[5]!.formantInvalidReason, reason);
    assert.ok(
      source.frames.every(
        (f) => f.formantsHz === null && f.formantConfidence === null,
      ),
    );
    if (path === weak || path === narrow)
      assert.ok(source.reliableSummary.usableFrames > 80);
  }
});
