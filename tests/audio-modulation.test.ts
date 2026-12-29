import assert from "node:assert/strict";
import test from "node:test";
import { measureModulation } from "../src/audio/modulation.js";
import type { VocalFrame } from "../src/audio/voice-types.js";

const band = { minHz: 3, maxHz: 9 };
const wave = (t: number, rate = 5.37) =>
  34 * Math.sin(2 * Math.PI * rate * t + 0.74);

function frames(
  count: number,
  cents: (t: number) => number | null,
  hopMs = 10,
): VocalFrame[] {
  return Array.from({ length: count }, (_, i) => {
    const timeSeconds = (i * hopMs) / 1000;
    const value = cents(timeSeconds);
    return {
      timeSeconds,
      f0Hz: value === null ? null : 253 * 2 ** (value / 1200),
      confidence: value === null ? 0 : 1,
      rmsDbfs: null,
    };
  });
}

function expectNull(
  result: ReturnType<typeof measureModulation>,
  reason?: string,
) {
  assert.equal(result.rateHz, null);
  assert.equal(result.depthCents, null);
  assert.ok(result.reason);
  if (reason) assert.equal(result.reason, reason);
}

test("recovers off-grid frequency and peak depth on a curved slide", () => {
  const input = frames(113, (t) => wave(t) + 280 * t - 90 * t * t);
  const result = measureModulation(input, 10, band);
  assert.ok(Math.abs(result.rateHz! - 5.37) < 0.01);
  assert.ok(Math.abs(result.depthCents! - 34) < 0.1);
  assert.ok(result.periodicStrength! > 0.99);
  assert.equal(result.reason, null);
  assert.equal(result.startSeconds, 0);
  assert.equal(result.endSeconds, 1.12);
});

test("reports insufficient evidence for missing, flat, sliding and short pitch", () => {
  expectNull(measureModulation([], 10, band), "unvoiced");
  expectNull(
    measureModulation(
      frames(90, () => null),
      10,
      band,
    ),
    "unvoiced",
  );
  expectNull(
    measureModulation(
      frames(90, () => 25),
      10,
      band,
    ),
    "flat",
  );
  expectNull(
    measureModulation(
      frames(120, (t) => 350 * t),
      10,
      band,
    ),
    "flat",
  );
  expectNull(measureModulation(frames(20, wave), 10, band), "tooShort");
  expectNull(measureModulation(frames(44, wave), 10, band), "tooShort");
});

test("rejects isolated pitch steps and incoherent fluctuations", () => {
  for (const edge of [0.01, 0.21, 0.5, 0.97]) {
    expectNull(
      measureModulation(
        frames(100, (t) => (t < edge ? 0 : 320)),
        10,
        band,
      ),
    );
  }
  let seed = 42;
  const noise = frames(200, () => (seed = (seed * 16807) % 2147483647) / 1e7);
  expectNull(measureModulation(noise, 10, band), "incoherent");
});

test("rejects chance matches across many coarse windows", () => {
  let seed = 6;
  const noise = frames(
    3000,
    () => (seed = (seed * 16807) % 2147483647) / 1e7,
    100,
  );
  expectNull(measureModulation(noise, 100, band), "incoherent");
});

test("tolerates small irregular pitch errors", () => {
  let seed = 33;
  const input = frames(
    142,
    (t) => wave(t) + 100 * t + (seed = (seed * 16807) % 2147483647) / 1e8,
  );
  const result = measureModulation(input, 10, band);
  assert.ok(Math.abs(result.rateHz! - 5.37) < 0.05);
  assert.ok(Math.abs(result.depthCents! - 34) < 3);
  assert.ok(result.periodicStrength! > 0.85 && result.periodicStrength! < 1);
});

test("does not join short runs across null or omitted frames", () => {
  const split = frames(61, (t) => (t === 0.3 ? null : wave(t)));
  expectNull(measureModulation(split, 10, band), "tooShort");
  expectNull(
    measureModulation(
      split.filter((f) => f.f0Hz !== null),
      10,
      band,
    ),
    "tooShort",
  );
});

test("finds a supported segment after a longer flat run", () => {
  const input = frames(280, (t) => (t < 1.6 ? 0 : t < 1.8 ? null : wave(t)));
  const result = measureModulation(input, 10, band);
  assert.ok(Math.abs(result.rateHz! - 5.37) < 0.01);
  assert.equal(result.startSeconds, 1.8);
  assert.equal(result.endSeconds, 2.79);
  assert.equal(result.analyzedFrames, 100);
});

test("honors band boundaries without clamping out-of-band peaks", () => {
  for (const rate of [3, 9]) {
    assert.equal(
      measureModulation(
        frames(100, (t) => wave(t, rate)),
        10,
        band,
      ).rateHz,
      rate,
    );
  }
  for (const rate of [2.95, 9.1, 12]) {
    expectNull(
      measureModulation(
        frames(100, (t) => wave(t, rate)),
        10,
        band,
      ),
    );
  }
});

test("accepts custom bands and coarse hops only where sampled sufficiently", () => {
  for (const [hop, rate] of [
    [10, 14.72],
    [25, 1.25],
    [100, 3.62],
  ] as const) {
    const input = frames(5000 / hop, (t) => wave(t, rate), hop);
    const result = measureModulation(input, hop, { minHz: 1, maxHz: 15 });
    assert.ok(Math.abs(result.rateHz! - rate) < 0.01);
    assert.ok(Math.abs(result.depthCents! - 34) < 0.1);
  }
  expectNull(
    measureModulation(frames(50, wave, 100), 100, { minHz: 5, maxHz: 9 }),
    "undersampled",
  );
});

test("limits analysis windows on long inputs", () => {
  const result = measureModulation(frames(3000, wave), 10, {
    minHz: 1,
    maxHz: 15,
  });
  assert.ok(Math.abs(result.rateHz! - 5.37) < 0.01);
  assert.equal(result.analyzedFrames, 500);
});
