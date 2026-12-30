import assert from "node:assert/strict";
import test from "node:test";

import {
  resolveVocalTimeline,
  type VocalTimelineInput,
} from "../src/audio/timeline.js";
import { BridgeError } from "../src/errors.js";

const input: VocalTimelineInput = {
  notes: [{ noteIndex: 7, onset: 240, duration: 960 }],
  groupOffsetBlick: 240,
  blicksPerQuarter: 960,
  tempos: [{ position: 0, bpm: 120 }],
  source: { sampleRate: 44_100 },
  pvZeroProjectSeconds: 0.5,
};

test("a video lead-in does not trim the original file", () => {
  const { items, outOfRangeNoteIndices } = resolveVocalTimeline(input);
  assert.deepEqual(items, [
    {
      noteIndex: 7,
      start: {
        groupBlick: 240,
        projectBlick: 480,
        projectSeconds: 0.25,
        pvSeconds: -0.25,
        fileFrame: 11_025,
      },
      end: {
        groupBlick: 1_200,
        projectBlick: 1_440,
        projectSeconds: 0.75,
        pvSeconds: 0.25,
        fileFrame: 33_075,
      },
    },
  ]);
  assert.deepEqual(outOfRangeNoteIndices, []);
});

test("a known trim and an aligned origin locate the same event", () => {
  const trimmed = resolveVocalTimeline({
    ...input,
    source: { ...input.source, trimFrames: 22_050 },
  });
  const aligned = resolveVocalTimeline({
    ...input,
    source: { ...input.source, sourceStartSeconds: 0.5 },
  });
  assert.equal(trimmed.clock.fileZeroProjectSeconds, 0.5);
  assert.deepEqual(trimmed.items, aligned.items);
  assert.equal(trimmed.items[0]!.start.fileFrame, -11_025);
  assert.equal(trimmed.items[0]!.end.fileFrame, 11_025);
  assert.deepEqual(trimmed.outOfRangeNoteIndices, [7]);
});

test("a local slice includes frame zero and may end at EOF", () => {
  const source = {
    sampleRate: 32_000,
    sourceStartSeconds: 0.125,
    trimFrames: 4_000,
    totalFrames: 16_000,
  };
  const local = resolveVocalTimeline({ ...input, source });
  assert.equal(local.items[0]!.start.fileFrame, 0);
  assert.equal(local.items[0]!.end.fileFrame, source.totalFrames);
  assert.deepEqual(local.outOfRangeNoteIndices, []);
  const short = resolveVocalTimeline({
    ...input,
    source: { ...source, totalFrames: source.totalFrames - 1 },
  });
  assert.deepEqual(short.items, local.items);
  assert.deepEqual(short.outOfRangeNoteIndices, [7]);
});

test("integrates absolute tempo changes and keeps selection order", () => {
  const tempos = Object.freeze([
    { position: 1_920, bpm: 240 },
    { position: 0, bpm: 120 },
    { position: 960, bpm: 60 },
  ]);
  const { items } = resolveVocalTimeline({
    ...input,
    tempos,
    groupOffsetBlick: 480,
    notes: [
      { noteIndex: 9, onset: 1_920, duration: 480 },
      { noteIndex: 8, onset: 480, duration: 1_440 },
      { noteIndex: 7, onset: 0, duration: 480 },
    ],
  });
  assert.deepEqual(
    items.map(({ noteIndex, start, end }) => [
      noteIndex,
      start.projectSeconds,
      end.projectSeconds,
    ]),
    [
      [9, 1.625, 1.75],
      [8, 0.5, 1.625],
      [7, 0.25, 0.5],
    ],
  );
  assert.deepEqual(items[2]!.end, items[1]!.start);
  assert.deepEqual(items[1]!.end, items[0]!.start);
});

test("resampling rounds each boundary without accumulating drift", () => {
  const beat = 60 / 137;
  const passage = {
    ...input,
    groupOffsetBlick: 960,
    tempos: [{ position: 0, bpm: 137 }],
    pvZeroProjectSeconds: beat,
    notes: Array.from({ length: 1_024 }, (_, i) => ({
      noteIndex: i + 1,
      onset: i * 120,
      duration: 120,
    })),
  };
  for (const sampleRate of [32_000, 44_100]) {
    const trimFrames = Math.round(beat * sampleRate);
    const original = resolveVocalTimeline({
      ...passage,
      source: { sampleRate },
    });
    const trimmed = resolveVocalTimeline({
      ...passage,
      source: { sampleRate, trimFrames },
    });
    const local = resolveVocalTimeline({
      ...passage,
      source: { sampleRate, sourceStartSeconds: beat },
    });
    assert.equal(local.items.length, passage.notes.length);
    for (const [i, item] of local.items.entries()) {
      for (const edge of ["start", "end"] as const) {
        const raw = original.items[i]![edge].fileFrame;
        const cut = trimmed.items[i]![edge].fileFrame;
        const eighths = edge === "start" ? i : i + 1;
        const expected = Math.round((eighths / 8) * beat * sampleRate);
        assert.equal(cut, raw - trimFrames);
        assert.ok(Math.abs(cut - item[edge].fileFrame) <= 1);
        assert.equal(item[edge].fileFrame, expected);
      }
    }
  }
});

test("fingerprints bind all tempo marks, notes and clock inputs", () => {
  const fingerprint = (changes: Partial<VocalTimelineInput>) =>
    resolveVocalTimeline({ ...input, ...changes }).timelineFingerprint;
  const original = fingerprint({});
  assert.match(original, /^[a-f0-9]{64}$/u);
  assert.equal(
    fingerprint({
      source: { ...input.source, trimFrames: 0, sourceStartSeconds: 0 },
      notes: [{ duration: 960, onset: 240, noteIndex: 7 }],
    }),
    original,
  );
  const note = input.notes[0]!;
  const changes: Partial<VocalTimelineInput>[] = [
    { notes: [{ ...note, noteIndex: 8 }] },
    { notes: [{ ...note, onset: 241 }] },
    { notes: [{ ...note, duration: 961 }] },
    { groupOffsetBlick: 241 },
    { blicksPerQuarter: 480 },
    { tempos: [{ position: 0, bpm: 120.5 }] },
    { tempos: [...input.tempos, { position: 9_600, bpm: 100 }] },
    { pvZeroProjectSeconds: 0 },
    { source: { sampleRate: 32_000 } },
    { source: { ...input.source, sourceStartSeconds: 0.1 } },
    { source: { ...input.source, trimFrames: 1 } },
    { source: { ...input.source, totalFrames: 44_100 } },
  ];
  for (const change of changes) assert.notEqual(fingerprint(change), original);
});

test("invalid clocks, notes and numeric overflow raise BridgeError", () => {
  const note = input.notes[0]!;
  const changes: Partial<VocalTimelineInput>[] = [
    { tempos: [] },
    { tempos: [{ position: 1, bpm: 120 }] },
    { tempos: [...input.tempos, { position: 0, bpm: 90 }] },
    { tempos: [{ position: 0, bpm: 0 }] },
    { tempos: [{ position: 0, bpm: NaN }] },
    { tempos: [{ position: 0, bpm: Number.MIN_VALUE }] },
    { tempos: [...input.tempos, { position: 1.5, bpm: 120 }] },
    { groupOffsetBlick: Number.MAX_SAFE_INTEGER },
    { blicksPerQuarter: 0 },
    { pvZeroProjectSeconds: Infinity },
    { notes: [note, note] },
    { notes: [{ ...note, noteIndex: 0 }] },
    { notes: [{ ...note, onset: 0.5 }] },
    { notes: [{ ...note, duration: 0 }] },
    { notes: [{ ...note, duration: Number.MAX_SAFE_INTEGER }] },
    { source: { sampleRate: 0 } },
    { source: { ...input.source, trimFrames: -1 } },
    { source: { ...input.source, trimFrames: 0.25 } },
    { source: { ...input.source, totalFrames: -1 } },
    { source: { ...input.source, sourceStartSeconds: Infinity } },
    { source: { ...input.source, sourceStartSeconds: 1e20 } },
  ];
  for (const change of changes) {
    assert.throws(
      () => resolveVocalTimeline({ ...input, ...change }),
      (error) =>
        error instanceof BridgeError && error.code === "INVALID_ARGUMENT",
    );
  }
});
