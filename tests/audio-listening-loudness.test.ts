import assert from "node:assert/strict";
import test from "node:test";
import { integratedLufs, measureLoudness } from "../src/audio/loudness.js";

function tone(rate: number, hz: number, phase = 0) {
  return Float64Array.from({ length: rate }, (_, frame) =>
    Math.sin((2 * Math.PI * hz * frame) / rate + phase),
  );
}

test("one kHz calibration, channel power sum and frequency weighting", () => {
  for (const rate of [44_100, 48_000, 96_000]) {
    const mono = tone(rate, 1000);
    const level = integratedLufs([mono], rate)!;
    assert.ok(Math.abs(level + 3) < 0.07, String(level));
    const stereo = integratedLufs([mono, mono.map((x) => -x)], rate)!;
    assert.ok(Math.abs(stereo - level - 10 * Math.log10(2)) < 1e-6);
    const bass = integratedLufs([tone(rate, 40)], rate)!;
    const treble = integratedLufs([tone(rate, 5000)], rate)!;
    assert.ok(level - bass > 5 && treble - level > 3);
  }
});

test("silence, sub-gate energy and partial blocks do not produce a LUFS reading", () => {
  const signal = tone(8000, 440);
  assert.equal(integratedLufs([signal.slice(0, 3199)], 8000), null);
  assert.ok(Number.isFinite(integratedLufs([signal.slice(0, 3200)], 8000)));
  assert.equal(integratedLufs([signal.map((x) => x * 1e-5)], 8000), null);
  assert.deepEqual(measureLoudness([new Float64Array(8000)], 8000), {
    loudnessLufs: null,
    rmsDbfs: null,
    peakDbfs: null,
    estimatedTruePeakDbtp: null,
  });
  const padded = new Float64Array(8 * 8000).fill(0.001);
  padded.set(signal);
  const reference = integratedLufs([signal], 8000)!;
  assert.ok(Math.abs(integratedLufs([padded], 8000)! - reference) < 1);
});

test("estimated true peak includes peaks between samples and both channels", () => {
  const signal = tone(48_000, 12_000, Math.PI / 4);
  signal.fill(0, 0, 100).fill(0, signal.length - 100);
  const m = measureLoudness([new Float64Array(signal.length), signal], 48_000);
  assert.ok(Math.abs(m.peakDbfs! + 3.0103) < 1e-4);
  assert.ok(m.estimatedTruePeakDbtp! >= -0.01);
  assert.ok(m.estimatedTruePeakDbtp! < 1.5);
});

test("a sparse 30 second window retains narrow peaks and relative gating", () => {
  const rate = 48_000;
  const long = new Float64Array(30 * rate);
  const signal = tone(rate, 12_000, Math.PI / 4);
  long.set(signal, 17 * rate + 255);
  const m = measureLoudness([long], rate);
  const active = measureLoudness([signal], rate);
  assert.equal(m.estimatedTruePeakDbtp, active.estimatedTruePeakDbtp);
  assert.ok(Math.abs(m.loudnessLufs! - active.loudnessLufs!) < 1.5);
  assert.ok(
    Math.abs(m.rmsDbfs! - active.rmsDbfs! + 10 * Math.log10(30)) < 1e-6,
  );
});
