import { pitchDefaults, pitchLimits } from "./voice-types.js";
import type { VocalFrame, PitchOptions } from "./voice-types.js";

const semitoneRatio = 2 ** (1 / 12);

// A symmetric windowed sinc keeps the decimated samples aligned to the input.
// Evaluate only the samples we keep, so work stays linear in the input length.
function decimate(input: Float64Array, stride: number): Float64Array {
  if (stride === 1) return input;
  const radius = 10 * stride;
  const taps = new Float64Array(2 * radius + 1);
  let gain = 0;
  for (let i = -radius; i <= radius; i++) {
    const x = (0.8 * Math.PI * i) / stride;
    const window = 0.5 + 0.5 * Math.cos((Math.PI * i) / radius);
    const tap = window * (i === 0 ? 1 : Math.sin(x) / x);
    taps[i + radius] = tap;
    gain += tap;
  }
  const output = new Float64Array(Math.ceil(input.length / stride));
  for (let i = 0; i < output.length; i++) {
    const start = i * stride - radius;
    let sum = 0;
    for (let j = 0; j < taps.length; j++) {
      // Extend the endpoints so a DC offset doesn't become a transient.
      sum +=
        taps[j]! * input[Math.max(0, Math.min(input.length - 1, start + j))]!;
    }
    output[i] = sum / gain;
  }
  return output;
}

// At 8 kHz, even a clean high harmonic can fall halfway between lags,
// making a later multiple look stronger. Interpolate the correlation at
// half steps with a windowed sinc before fitting the local parabola.
const halfTaps = Float64Array.from({ length: 8 }, (_, i) => {
  const x = Math.PI * (i + 0.5);
  return (Math.sin(x) / x) * (0.5 + 0.5 * Math.cos(x / 8));
});

function halfway(correlation: Float64Array, k: number): number {
  let sum = 0;
  for (let i = 0; i < halfTaps.length; i++) {
    sum +=
      halfTaps[i]! * (correlation[Math.abs(k - i)]! + correlation[k + 1 + i]!);
  }
  return sum;
}

function findPeriod(
  signal: Float64Array,
  start: number,
  end: number,
  centered: Float64Array,
  correlation: Float64Array,
  floorPower: number,
  minConfidence: number,
): { lag: number; confidence: number } | null {
  const size = end - start;
  let mean = 0;
  for (let i = start; i < end; i++) mean += signal[i]!;
  mean /= size;
  let energy = 0;
  for (let i = 0; i < size; i++) {
    const x = signal[start + i]! - mean;
    centered[i] = x;
    energy += x * x;
  }
  // Gate on AC RMS, independently of the reported broadband RMS.
  if (!(energy > size * floorPower)) return null;

  // McLeod normalized square difference. Each lag uses only overlapping
  // samples, updating the two energy sums as the overlap shrinks.
  const limit = Math.min(
    correlation.length - 1,
    Math.ceil(size / 2) + halfTaps.length,
  );
  correlation[0] = 1;
  let denominator = 2 * energy;
  for (let lag = 1; lag <= limit; lag++) {
    denominator -= centered[lag - 1]! ** 2 + centered[size - lag]! ** 2;
    let dot = 0;
    for (let i = lag; i < size; i++) dot += centered[i]! * centered[i - lag]!;
    correlation[lag] = denominator > 0 ? (2 * dot) / denominator : 0;
  }

  // Prefer the first nearly optimal peak. A much stronger later peak
  // indicates that the earlier one matched only a dominant harmonic.
  let period = 0;
  let confidence = 0;
  for (let k = 2; k <= limit - halfTaps.length; k++) {
    const value = correlation[k]!;
    if (
      value < pitchLimits.minConfidence ||
      value <= correlation[k - 1]! ||
      value < correlation[k + 1]!
    )
      continue;
    let left = halfway(correlation, k - 1);
    let right = halfway(correlation, k);
    let mid = value;
    let lag = k;
    if (left > mid && left >= right) {
      lag -= 0.5;
      mid = left;
      left = correlation[k - 1]!;
      right = value;
    } else if (right > mid) {
      lag += 0.5;
      mid = right;
      right = correlation[k + 1]!;
      left = value;
    }
    const curvature = 2 * mid - left - right;
    if (curvature <= 0) continue;
    const offset = (right - left) / (2 * curvature);
    const peak = Math.min(1, mid + ((right - left) * offset) / 4);
    lag += offset * 0.5;
    if (peak < minConfidence || lag > size / 2 + 0.5) continue;
    if (confidence < 0.96 * peak) {
      confidence = peak;
      period = lag;
    }
  }
  return period ? { lag: period, confidence } : null;
}

/** Framewise monophonic pitch on normalized, equal-length PCM channels. */
export function trackVocalPitch(
  pcm: readonly Float64Array[],
  sampleRate: number,
  options: PitchOptions,
): VocalFrame[] {
  const { minHz, maxHz, hopMs, minConfidence, gateDbfs } = {
    ...pitchDefaults,
    ...options,
  };
  const floorPower = 10 ** (gateDbfs / 10);
  if (
    !(
      minHz >= pitchLimits.minHz &&
      minHz <= pitchLimits.maxLowerHz &&
      maxHz > minHz &&
      maxHz <= pitchLimits.maxHz &&
      hopMs >= pitchLimits.minHopMs &&
      hopMs <= pitchLimits.maxHopMs &&
      minConfidence >= pitchLimits.minConfidence &&
      minConfidence <= 1 &&
      Number.isFinite(gateDbfs)
    )
  ) {
    throw new RangeError("Invalid pitch range or hop");
  }
  const length = pcm[0]?.length ?? 0;
  if (
    !(
      sampleRate >= pitchLimits.minSampleRate &&
      sampleRate <= pitchLimits.maxSampleRate
    ) ||
    pcm.some((channel) => channel.length !== length)
  ) {
    throw new RangeError("Invalid PCM sample rate or channel lengths");
  }
  if (length > 2_000_000 || length > 30 * sampleRate) {
    throw new RangeError("Pitch analysis exceeds the clip limit");
  }
  if (!length) return [];
  const stride = Math.floor(sampleRate / 8000);
  const rate = sampleRate / stride;
  const signals = pcm.map((channel) => decimate(channel, stride));
  // Even the clipped first window can hold two cycles at the lower bound.
  const radius = Math.ceil(sampleRate * Math.max(0.02, 2 / minHz));
  const centered = new Float64Array(2 * Math.ceil(radius / stride) + 1);
  const correlation = new Float64Array(
    Math.ceil(rate / minHz) + halfTaps.length + 1,
  );
  const frames: VocalFrame[] = [];
  for (let n = 0; n * hopMs * sampleRate < length * 1000; n++) {
    const timeSeconds = (n * hopMs) / 1000;
    const center = Math.round(timeSeconds * sampleRate);
    const start = Math.max(0, center - radius);
    const end = Math.min(length, center + radius);
    let power = 0;
    for (const channel of pcm) {
      for (let i = start; i < end; i++) power += channel[i]! ** 2;
    }
    const rmsDbfs =
      power === 0
        ? null
        : 10 * Math.log10(power / ((end - start) * pcm.length));
    let f0Hz: number | null = null;
    let confidence = 0;
    let stereoPitchConflict = false;
    if (end - start >= sampleRate * 0.01 && power > 0) {
      // Analyze separately to avoid destructive interference in stereo.
      for (const signal of signals) {
        const result = findPeriod(
          signal,
          Math.ceil(start / stride),
          Math.ceil(end / stride),
          centered,
          correlation,
          floorPower,
          minConfidence,
        );
        if (!result) continue;
        const hz = rate / result.lag;
        // Allow for interpolation error at an inclusive search boundary.
        if (hz < minHz * 0.995 || hz > maxHz * 1.005) continue;
        const pitch = Math.max(minHz, Math.min(maxHz, hz));
        // Compare both credible estimates before the legacy winner/tie break.
        // A relaxed tracking threshold must not make a weak channel decisive.
        if (
          f0Hz !== null &&
          Math.min(confidence, result.confidence) >=
            pitchDefaults.minConfidence &&
          Math.max(f0Hz, pitch) > Math.min(f0Hz, pitch) * semitoneRatio
        )
          stereoPitchConflict = true;
        if (result.confidence <= confidence) continue;
        f0Hz = pitch;
        confidence = result.confidence;
      }
    }
    const frame: VocalFrame = { timeSeconds, f0Hz, confidence, rmsDbfs };
    if (stereoPitchConflict) frame.stereoPitchConflict = true;
    frames.push(frame);
  }
  return frames;
}
