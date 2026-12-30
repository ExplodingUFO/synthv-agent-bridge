import assert from "node:assert/strict";
import test from "node:test";
import { measureDiction, type DictionSyllable } from "../src/audio/diction.js";

const mandarin = { languageProfile: "mandarin" } as const;

function note(
  index: number,
  startMs: number,
  endMs: number,
  phones: string[],
  pitch?: number,
): DictionSyllable {
  return {
    noteIndex: index,
    startSeconds: startMs / 1000,
    endSeconds: endMs / 1000,
    phones,
    pitch,
  };
}

// All fixtures are synthesized in memory. Each call adds an independent
// component so overlap, gain and timbre can be varied separately.
function signal(durationMs = 600, rate = 16000) {
  const pcm = new Float64Array(Math.round((durationMs * rate) / 1000));
  let seed = 73;
  function add(start: number, end: number, value: (ms: number) => number) {
    for (
      let i = Math.round((start * rate) / 1000);
      i < Math.round((end * rate) / 1000);
      i++
    ) {
      pcm[i]! += value((i * 1000) / rate);
    }
  }
  function noise(start: number, end: number, amplitude = 0.15) {
    add(start, end, () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return amplitude * (seed / 2 ** 31 - 1);
    });
  }
  function tone(start: number, end: number, hz = 220, amplitude = 0.4) {
    add(
      start,
      end,
      (ms) => amplitude * Math.sin((2 * Math.PI * hz * ms) / 1000),
    );
  }
  return { pcm, rate, tone, noise, add };
}

function close(actual: number | null, expected: number, tolerance: number) {
  assert.ok(
    actual !== null && Math.abs(actual - expected) <= tolerance,
    `expected ${expected} +/- ${tolerance}, got ${actual}`,
  );
}

test("pre-note friction and vowel have independent clocks and supported ranges", () => {
  for (const [rate, hopMs] of [
    [8000, 2],
    [11025, 3],
    [44100, 4],
    [48000, 5],
    [192000, 4],
  ] as const) {
    const s = signal(530, rate);
    s.noise(72, 168);
    s.tone(168, 407);
    const result = measureDiction(
      [s.pcm],
      rate,
      [note(7, 140, 450, ["sh", "e"])],
      { hopMs },
    );
    const { measured: m, boundaries, evidence } = result.items[0]!;
    assert.equal(result.analysis.hopMs, hopMs);
    assert.equal(result.analysis.pitchHopMs, 10);
    assert.ok(result.analysis.pitchWindowMs > result.analysis.envelopeWindowMs);
    assert.equal(
      result.analysis.frameCount,
      Math.ceil((s.pcm.length * 1000) / rate / hopMs),
    );
    assert.equal(m.consonantStatus, "estimated");
    close(m.consonantOnsetMs, -68, 10);
    close(m.vowelOnsetMs, 28, 16);
    close(m.voicedEndMs, 267, 16);
    close(m.acousticEndMs, 267, 10);
    assert.ok(
      m.stableVowelStartMs !== null && m.stableVowelStartMs >= m.vowelOnsetMs!,
    );
    assert.ok(m.stablePitchCoverage! > 0.75);
    assert.ok(evidence.frictionFrames > 0 && evidence.frictionDbfs! < 0);
    const [low, high] = boundaries.consonantOnset!.rangeMs;
    assert.ok(low <= -68 && high >= -68 && high - low > hopMs);
    assert.equal(m.codaStatus, "notApplicable");
    assert.equal(m.nucleusEndMs, m.voicedEndMs);
    assert.equal(m.gapMs, null);
  }
});

test("unvoiced noise can supply an initial and release without any pitch", () => {
  const s = signal();
  s.noise(100, 310);
  const { items, diagnostics } = measureDiction([s.pcm], s.rate, [
    note(1, 120, 360, ["f", "u"]),
  ]);
  const { measured, evidence } = items[0]!;
  close(measured.consonantOnsetMs, -20, 9);
  close(measured.acousticEndMs, 190, 9);
  assert.equal(measured.voicedEndMs, null);
  assert.equal(measured.vowelOnsetMs, null);
  assert.equal(measured.stablePitchCoverage, null);
  assert.equal(evidence.reliablePitchFrames, 0);
  assert.ok(evidence.activeFrames > 0 && evidence.frictionFrames > 0);
  assert.deepEqual(diagnostics, []);
});

test("quiet sibilants survive a continuous phrase floor and outrank earlier harmonic leakage", () => {
  for (const rate of [16000, 44100, 48000]) {
    const s = signal(810, rate);
    s.tone(0, 320, 200, 0.139);
    s.tone(0, 320, 4000, 0.023);
    s.noise(320, 388, 0.062);
    s.noise(388, 396, 0.092);
    s.tone(396, 810, 250, 0.28);
    const notes = [note(11, 0, 400, ["i"]), note(12, 400, 740, ["s", "u"])];
    const { items } = measureDiction([s.pcm], rate, notes, mandarin);
    const { measured, evidence } = items[1]!;
    close(measured.consonantOnsetMs, -80, 10);
    close(measured.vowelOnsetMs, -4, 18);
    assert.ok(evidence.frictionFrames >= 15);
    assert.ok(evidence.frictionDbfs! < evidence.gateDbfs!);
    assert.ok(evidence.frictionDbfs! > evidence.frictionGateDbfs!);
    assert.ok(evidence.frictionBandRatioDb! > -6);
  }
});

test("a later sustained hiss dominates a separate, weaker high-band burst over voicing", () => {
  const s = signal(870, 48000);
  s.tone(0, 376, 200, 0.14);
  s.noise(303, 349, 0.05);
  s.noise(376, 421, 0.074);
  s.tone(421, 870, 260, 0.25);
  const { items } = measureDiction(
    [s.pcm],
    s.rate,
    [note(5, 0, 400, ["e"]), note(6, 400, 780, ["s", "i"])],
    mandarin,
  );
  close(items[1]!.measured.consonantOnsetMs, -24, 10);
});

test("an existing weak high band cannot hide a new sustained high-band attack", () => {
  const s = signal(800, 48000);
  s.tone(0, 340, 220, 0.14);
  s.noise(0, 340, 0.043);
  s.noise(340, 412, 0.13);
  s.tone(412, 800, 240);
  const { items } = measureDiction([s.pcm], s.rate, [
    note(3, 400, 700, ["s", "e"]),
  ]);
  close(items[0]!.measured.consonantOnsetMs, -60, 10);
});

test("a constant noise bed exposed by a vowel release does not create an initial", () => {
  const s = signal(850, 48000);
  s.tone(0, 345, 200, 0.14);
  s.noise(0, 850, 0.028);
  s.tone(410, 850, 240);
  const { items } = measureDiction([s.pcm], s.rate, [
    note(3, 400, 710, ["s", "e"]),
  ]);
  assert.equal(items[0]!.measured.consonantOnsetMs, null);
  assert.equal(items[0]!.measured.consonantStatus, "uncertain");
});

test("silence, DC, sub-floor noise and isolated clicks supply no boundaries", () => {
  const s = signal();
  s.noise(10, 580, 0.00001);
  const clicks = new Float64Array(s.pcm.length);
  clicks[2300] = 1;
  clicks[3750] = -1;
  for (const data of [
    s.pcm,
    clicks,
    new Float64Array(s.pcm.length),
    s.pcm.map(() => 0.3),
  ]) {
    const { items, diagnostics } = measureDiction(
      [data],
      s.rate,
      [note(4, 110, 420, ["s", "e", "n"])],
      mandarin,
    );
    const { measured: m, reasons } = items[0]!;
    assert.equal(m.consonantStatus, "uncertain");
    assert.equal(m.codaStatus, "uncertain");
    assert.equal(m.codaCandidateRangeMs, null);
    assert.equal(m.acousticEndMs, null);
    assert.equal(m.vowelOnsetMs, null);
    assert.equal(m.voicedEndMs, null);
    assert.equal(m.attackRiseMs, null);
    assert.deepEqual(diagnostics, []);
    assert.ok(reasons.includes("noSustainedEnergy"));
    assert.ok(!JSON.stringify(items).includes("Infinity"));
  }
});

test("opposite stereo polarity preserves periodic energy and rejects harmonic false initials", () => {
  const s = signal(540, 48000);
  s.tone(85, 420, 240);
  s.tone(85, 420, 3600, 0.11);
  const before = s.pcm.slice();
  const { items } = measureDiction([s.pcm, s.pcm.map((x) => -x)], s.rate, [
    note(2, 110, 410, ["s", "u"]),
  ]);
  const { measured: m, evidence } = items[0]!;
  assert.equal(m.consonantStatus, "uncertain");
  assert.equal(m.consonantOnsetMs, null);
  close(m.vowelOnsetMs, -25, 12);
  close(evidence.rmsDbfs, 10 * Math.log10((0.4 ** 2 + 0.11 ** 2) / 2), 0.2);
  assert.deepEqual(s.pcm, before);
});

test("only sustained harmonic change with a nasal final produces a low-confidence listening range", () => {
  const s = signal();
  s.tone(80, 500, 200, 0.35);
  s.tone(80, 340, 600, 0.32);
  s.tone(340, 500, 600, 0.02);
  for (const final of ["n", "ng", "-n", "-ng"]) {
    const { items, diagnostics, analysis } = measureDiction(
      [s.pcm],
      s.rate,
      [note(2, 80, 510, ["e", final])],
      mandarin,
    );
    const { measured: m, boundaries, evidence } = items[0]!;
    assert.equal(m.codaStatus, "uncertain");
    assert.equal(m.codaOnsetMs, null);
    assert.equal(m.nucleusEndMs, null);
    assert.ok(m.codaCandidateRangeMs);
    const [low, high] = m.codaCandidateRangeMs;
    assert.ok(low < 260 && high > 260);
    assert.equal(boundaries.codaCandidate!.confidence, "low");
    assert.equal(boundaries.codaCandidate!.reason, "sustainedHarmonicChange");
    assert.ok(evidence.harmonicDistance! > 0);
    assert.equal(diagnostics[0]?.code, "nasalCodaReview");
    assert.equal(analysis.nasalCodas.abstained, 1);
    assert.equal(analysis.nasalCodas.candidateRanges, 1);
  }
  for (const phones of [["n", "e"], ["m", "u"], ["e"], [], ["-"]]) {
    const { items, diagnostics } = measureDiction(
      [s.pcm],
      s.rate,
      [note(2, 80, 510, phones)],
      mandarin,
    );
    assert.equal(items[0]!.measured.codaCandidateRangeMs, null);
    assert.deepEqual(diagnostics, []);
  }
});

test("nasal prior cannot turn a fade, steady tone, transient or short vowel into a coda", () => {
  for (const mode of ["fade", "steady", "transient", "short"]) {
    const s = signal();
    s.tone(80, mode === "short" ? 170 : 340);
    if (mode !== "short") s.tone(340, 500, 220, mode === "fade" ? 0.04 : 0.4);
    if (mode === "transient") s.tone(355, 366, 660);
    const { items, diagnostics } = measureDiction(
      [s.pcm],
      s.rate,
      [note(6, 80, 520, ["u", "-ng"])],
      mandarin,
    );
    assert.equal(items[0]!.measured.codaOnsetMs, null);
    assert.equal(items[0]!.measured.codaCandidateRangeMs, null);
    assert.deepEqual(diagnostics, []);
  }
});

test("simultaneous voiced and noisy energy produces a signed gap in chronological order", () => {
  const s = signal(780);
  s.tone(70, 365);
  s.noise(296, 416);
  s.tone(416, 645, 260);
  const notes = [note(31, 350, 650, ["s", "u"]), note(15, 70, 350, ["e"])];
  const { items, diagnostics } = measureDiction(
    [s.pcm],
    s.rate,
    notes,
    mandarin,
  );
  assert.deepEqual(
    items.map((item) => item.noteIndex),
    [31, 15],
  );
  const m = items[1]!.measured;
  assert.equal(m.acousticEndMs, null);
  close(m.nextConsonantOnsetMs, 226, 10);
  close(items[0]!.measured.consonantOnsetMs, -54, 10);
  close(items[0]!.measured.vowelOnsetMs, 66, 15);
  assert.equal(m.gapFrom, "voicedEnd");
  close(m.gapMs, -69, 15);
  assert.ok(m.gapRangeMs![1] < 0);
  const finding = diagnostics[0]!;
  assert.equal(finding.code, "voicingFrictionOverlap");
  assert.equal(finding.noteIndex, 15);
  assert.equal(finding.evidence.nextNoteIndex, 31);
  assert.ok(Number(finding.evidence.concurrentFrames) > 0);
  assert.ok(finding.listenRangeMs[0] < 226 && finding.listenRangeMs[1] > 295);
  assert.ok(
    finding.alternatives.length &&
      finding.minimalCandidate &&
      finding.verifyWith.length,
  );
  assert.ok(finding.protectedFields.includes("pitch"));
});

test("isolated tail energy is distinct from silence and the following attack", () => {
  const s = signal(820);
  s.tone(85, 267);
  s.noise(267, 370, 0.07);
  s.noise(480, 552);
  s.tone(552, 710);
  const notes = [note(1, 90, 310, ["a"]), note(2, 520, 750, ["f", "e"])];
  const { items, diagnostics } = measureDiction([s.pcm], s.rate, notes);
  const m = items[0]!.measured;
  close(m.voicedEndMs, 177, 12);
  close(m.acousticEndMs, 280, 10);
  close(m.gapMs, 110, 15);
  assert.equal(m.gapFrom, "acousticEnd");
  assert.equal(diagnostics[0]?.code, "postVoicingEnergy");
  assert.ok(
    Number(diagnostics[0]!.evidence.rmsDbfs) >
      Number(diagnostics[0]!.evidence.gateDbfs),
  );
});

test("continuous singing and clipped edges cannot acquire note-grid boundaries", () => {
  const s = signal();
  s.tone(0, 600);
  const notes = [
    note(1, 0, 220, ["o"], 57),
    note(2, 220, 420, ["o"], 57),
    note(3, 420, 600, ["+"], 57),
  ];
  const { items, diagnostics } = measureDiction(
    [s.pcm],
    s.rate,
    notes,
    mandarin,
  );
  for (const { measured: m, reasons } of items) {
    assert.equal(m.consonantStatus, "notApplicable");
    assert.equal(m.vowelOnsetMs, null);
    assert.equal(m.stableVowelStartMs, null);
    assert.equal(m.voicedEndMs, null);
    assert.equal(m.acousticEndMs, null);
    assert.equal(m.gapMs, null);
    assert.ok(reasons.includes("continuousOrClipped"));
  }
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0]!.code, "continuousVoicing");
  assert.deepEqual(measureDiction([s.pcm], s.rate, notes).diagnostics, []);
});

test("an adjacent vowel cannot supply a release to an empty or out-of-window syllable", () => {
  const s = signal();
  s.tone(260, 456);
  const { items } = measureDiction([s.pcm], s.rate, [
    note(2, -170, -10, ["e"]),
    note(3, 70, 260, ["a"]),
    note(4, 260, 456, ["o"]),
    note(5, 456, 570, ["i"]),
  ]);
  for (const i of [0, 1, 3]) {
    const { measured: m, evidence } = items[i]!;
    assert.equal(m.voicedEndMs, null);
    assert.equal(m.acousticEndMs, null);
    assert.equal(m.vowelOnsetMs, null);
    assert.equal(m.stablePitchCoverage, null);
    assert.equal(evidence.reliablePitchFrames, 0);
  }
  close(items[2]!.measured.acousticEndMs, 196, 10);
});

test("an observable early steady vowel retains its negative offset", () => {
  const s = signal();
  s.tone(65, 465);
  const { items } = measureDiction([s.pcm], s.rate, [note(2, 160, 430, ["a"])]);
  const m = items[0]!.measured;
  assert.equal(m.consonantStatus, "notApplicable");
  close(m.vowelOnsetMs, -95, 12);
  assert.ok(m.stableVowelStartMs !== null && m.stableVowelStartMs < -55);
});

test("Mandarin duration contrasts use only matching, nearby-register peers", () => {
  const s = signal(2400);
  const notes: DictionSyllable[] = [];
  for (let i = 0; i < 5; i++) {
    const start = 60 + i * 460;
    const duration = i === 0 ? 175 : 50;
    s.noise(start, start + duration);
    s.tone(start + duration, start + 290);
    notes.push(note(i + 1, start, start + 330, [i === 4 ? "j" : "q", "i"], 57));
  }
  const report = measureDiction([s.pcm], s.rate, notes, mandarin);
  assert.equal(report.diagnostics.length, 1);
  const contrast = report.diagnostics[0]!;
  assert.equal(contrast.code, "initialDurationContrast");
  assert.equal(contrast.noteIndex, 1);
  assert.equal(contrast.evidence.peerCount, 3);
  const changed = notes.map((n, i) => (i === 1 ? { ...n, pitch: 69 } : n));
  assert.deepEqual(
    measureDiction([s.pcm], s.rate, changed, mandarin).diagnostics,
    [],
  );
  assert.deepEqual(measureDiction([s.pcm], s.rate, notes).diagnostics, []);
});

test("attack and release track the local dynamic range at different gains", () => {
  const s = signal();
  s.add(
    80,
    520,
    (ms) =>
      0.45 *
      Math.min(1, (ms - 80) / 100, (520 - ms) / 150) *
      Math.sin((2 * Math.PI * 250 * ms) / 1000),
  );
  for (const gain of [1, 0.05]) {
    const { items } = measureDiction(
      [s.pcm.map((x) => x * gain + 0.07)],
      s.rate,
      [note(1, 80, 500, ["i"])],
    );
    const { measured, evidence } = items[0]!;
    close(measured.attackRiseMs, 80, 12);
    close(measured.releaseFallMs, 120, 12);
    assert.ok(evidence.riseFallDbfs![0]! < evidence.riseFallDbfs![1]!);
  }
});

test("glides require sustained pitch evidence and a MIDI target", () => {
  const s = signal(760);
  let phase = 0;
  s.add(70, 670, (ms) => {
    const cents = Math.min(0, (ms - 210) * 2, (530 - ms) * 2);
    phase += (2 * Math.PI * 220 * 2 ** (cents / 1200)) / s.rate;
    return 0.35 * Math.sin(phase);
  });
  const run = (pitch?: number) =>
    measureDiction([s.pcm], s.rate, [note(1, 70, 670, ["a"], pitch)]).items[0]!
      .measured;
  const measured = run(57);
  close(measured.glideInMs, 115, 25);
  close(measured.glideOutMs, 115, 25);
  assert.ok(
    measured.stablePitchCoverage! < 1 && measured.stablePitchCoverage! > 0.5,
  );
  assert.equal(run().glideInMs, null);
  assert.equal(run(69).glideOutMs, null);
});

test("findings are capped and optional without removing any items", () => {
  const s = signal(3000);
  const notes = [];
  for (let i = 0; i < 7; i++) {
    const start = 80 + 410 * i;
    s.tone(start, start + 170);
    s.noise(start + 170, start + 260);
    notes.push(note(8 + i, start, start + 270, ["e"]));
  }
  for (const maxFindings of [0, 2, 5, 19]) {
    const result = measureDiction([s.pcm], s.rate, notes, { maxFindings });
    assert.equal(result.items.length, notes.length);
    assert.equal(result.diagnostics.length, Math.min(5, maxFindings));
  }
});

test("invalid parameters and out-of-bounds PCM fail early", () => {
  const x = new Float64Array(100);
  const n = note(1, 0, 5, []);
  for (const options of [
    { hopMs: 1 },
    { hopMs: 6 },
    { hopMs: NaN },
    { maxFindings: -1 },
  ]) {
    assert.throws(() => measureDiction([x], 8000, [n], options), RangeError);
  }
  for (const bad of [
    { noteIndex: 0 },
    { startSeconds: NaN },
    { endSeconds: 0 },
    { pitch: 128 },
  ]) {
    assert.throws(
      () => measureDiction([x], 8000, [{ ...n, ...bad }]),
      RangeError,
    );
  }
  for (const pcm of [
    [],
    [x, x.subarray(1)],
    [Float64Array.of(NaN)],
    [new Float64Array(240001)],
  ]) {
    assert.throws(() => measureDiction(pcm, 8000, [n]), RangeError);
  }
  assert.throws(() => measureDiction([x], 7999, [n]), RangeError);
  assert.deepEqual(measureDiction([x], 8000, []).items, []);
});
