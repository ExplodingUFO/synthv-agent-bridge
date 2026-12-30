import test from "node:test";
import assert from "node:assert/strict";
import { decodePhones, type PhoneToken } from "../src/alignment/decode.js";
import { resampleMono } from "../src/alignment/resample.js";
import { analysisRequest } from "../src/diction/contract.js";
import { acousticScores } from "../src/alignment/runtime.js";
import { boundaryConflict, projectPhones } from "../src/alignment/align.js";

test("acoustic release and exact silence veto a forced path even for a winning label", () => {
  const signal = Float64Array.of(0, 0.1, -0.1, 0, 0, 0);
  assert.equal(
    boundaryConflict(signal, 1, 3, 112, 105),
    "afterAcousticRelease",
  );
  assert.equal(boundaryConflict(signal, 1, 3, 104, 105), null);
  assert.equal(boundaryConflict(signal, 3, 6, 112, undefined), "silentRegion");
});

const token = (id: number, word = 0): PhoneToken => ({
  word,
  id,
  symbol: String(id),
  label: "model/" + id,
});
function scores(ids: number[], boundaries: number[] = []) {
  const T = ids.length,
    C = 4;
  const emission = new Float32Array(C * T).fill(-6);
  const edge = new Float32Array(T).fill(-8);
  for (let t = 0; t < T; t++) {
    emission[ids[t]! * T + t] = 6;
    if ((t && ids[t] !== ids[t - 1]) || boundaries.includes(t)) edge[t] = 8;
  }
  return { frames: T, classes: C, emission, edge };
}

test("a forced sequence separates repeated labels, allows word silence and stays on the frame grid", () => {
  const x = scores([0, 0, 1, 1, 1, 2, 2, 2, 2, 2, 2, 0, 0, 3, 3, 3, 0, 0], [8]);
  const result = decodePhones(x, [token(1), token(2), token(2), token(3, 1)]);
  assert.deepEqual(
    result.map((p) => [p.from, p.to]),
    [
      [2, 5],
      [5, 8],
      [8, 11],
      [13, 16],
    ],
  );
  for (const p of result) {
    assert.ok(p.range[0] <= p.from && p.range[1] >= p.from);
    assert.equal(p.winningFrames, p.to - p.from);
    assert.ok(p.meanProbability > 0.99);
  }
});
test("a forced transcript cannot fabricate acoustic support on silence or tied scores", () => {
  for (const tied of [false, true]) {
    const x = scores(Array(32).fill(0));
    if (tied) x.emission.fill(1);
    const y = decodePhones(x, [token(1), token(2)]);
    assert.ok(y.every((p) => p.winningFrames === 0));
  }
});
test("weak or missing edges give a broad support interval for repeated phones", () => {
  const x = scores(Array(31).fill(1));
  x.edge.fill(0);
  const y = decodePhones(x, [token(1), token(1)]);
  const [low, high] = y[1]!.range;
  assert.ok(high - low > 15);
});
test("malformed tensors and impossible sequences produce controlled alignment errors", () => {
  const s = scores([1, 2]);
  for (const path of [
    [],
    [token(0)],
    [token(4)],
    [token(1), token(1), token(2)],
  ])
    assert.throws(() => decodePhones(s, path), {
      code: "ALIGNMENT_UNRESOLVED",
    });
  s.emission[2] = NaN;
  assert.throws(() => decodePhones(s, [token(1)]), {
    code: "ALIGNMENT_UNRESOLVED",
  });
});
test("conversion from 96 kHz to the model clock rejects aliasing without a time offset", () => {
  const rate = 96000,
    desired = 44100;
  const tone = (hz: number) =>
    Float64Array.from({ length: rate / 10 }, (_, i) =>
      Math.sin((2 * Math.PI * hz * i) / rate),
    );
  const good = resampleMono(tone(500), rate, desired),
    bad = resampleMono(tone(34000), rate, desired);
  assert.equal(good.length, 4410);
  let error = 0,
    noise = 0;
  for (let i = 32; i < good.length - 32; i++) {
    error = Math.max(
      error,
      Math.abs(good[i]! - Math.sin((2 * Math.PI * 500 * i) / desired)),
    );
    noise = Math.max(noise, Math.abs(bad[i]!));
  }
  assert.ok(error < 0.002);
  assert.ok(noise < 0.01);
  assert.deepEqual(
    resampleMono(Float64Array.of(0, 1, -1), 48000, 48000),
    Float32Array.of(0, 1, -1),
  );
});
test("forced alignment is explicit and accepts no executable or model path in the tool input", async (t) => {
  const input = { lead: { filePath: "lead.wav" }, rightsConfirmed: true };
  assert.equal(analysisRequest.parse(input).forcedAlignment, undefined);
  const ok = { language: "zh", aliases: { a: ["a", "_i"] } };
  assert.ok(
    analysisRequest.safeParse({ ...input, forcedAlignment: ok }).success,
  );
  assert.equal(
    analysisRequest.safeParse({
      ...input,
      forcedAlignment: { ...ok, modelPath: "other" },
    }).success,
    false,
  );
  const old = process.env.SYNTHV_AGENT_ALIGNMENT_HOME;
  delete process.env.SYNTHV_AGENT_ALIGNMENT_HOME;
  t.after(() => {
    if (old !== undefined) process.env.SYNTHV_AGENT_ALIGNMENT_HOME = old;
  });
  await assert.rejects(acousticScores(new Float64Array(16000), 16000, "test"), {
    code: "ALIGNER_UNAVAILABLE",
  });
});

function project(
  path: ReturnType<typeof decodePhones>,
  start: number,
  end: number,
) {
  const forced = analysisRequest.parse({
    lead: { filePath: "lead.wav" },
    rightsConfirmed: true,
    forcedAlignment: { language: "zh", maxAnchorShiftMs: 0 },
  }).forcedAlignment!;
  return projectPhones(
    path,
    path.map((_, i) => i + 1),
    [
      {
        noteIndex: 1,
        phones: path.map((t) => t.symbol),
        startSeconds: start,
        endSeconds: end,
      },
    ],
    new Float64Array(24000).fill(0.1),
    16000,
    0,
    0.01,
    { frames: 150, classes: 4 },
    forced,
    [undefined],
  )[0]!.phones;
}
test("a long phone extending into a syllable cannot bypass the anchor limit", () => {
  const s = scores(
    Array.from({ length: 150 }, (_, i) => (i >= 30 && i < 130 ? 1 : 0)),
  );
  const [phone] = project(decodePhones(s, [token(1)]), 1.2, 1.4);
  assert.equal(phone!.reason, "outsideAnchor");
  assert.equal(phone!.onsetMs, null);
});
test("an ambiguous repeated boundary is withheld on both sides", () => {
  for (const perturbation of [22, 29, 70]) {
    const s = scores(
      Array.from({ length: 150 }, (_, i) => (i >= 20 && i < 120 ? 1 : 0)),
    );
    s.edge.fill(-8);
    s.edge[perturbation] = -7.999;
    const phones = project(decodePhones(s, [token(1), token(1)]), 0, 1.5);
    assert.equal(phones[1]!.reason, "ambiguousBoundary");
    assert.equal(phones[1]!.onsetMs, null);
    assert.equal(phones[0]!.endMs, null);
  }
});
test("cropped syllables use the original onset and do not expose an end beyond the anchor", () => {
  const s = scores(
    Array.from({ length: 150 }, (_, i) => (i >= 10 && i < 70 ? 1 : 0)),
  );
  const [phone] = project(decodePhones(s, [token(1)]), -0.5, 0.6);
  assert.equal(phone!.onsetFileFrame, 1600);
  assert.equal(phone!.onsetMs, 600);
  assert.equal(phone!.endMs, null);
});
