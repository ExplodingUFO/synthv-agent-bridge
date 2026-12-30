import { setImmediate } from "node:timers/promises";
import { trackVocalPitch } from "./pitch.js";
import { pitchDefaults } from "./voice-types.js";

// One reusable complex workspace. Pack mid + i*side in the forward transform.
// The inverse transforms only the masked mid, keeping the whole side in residual.
function workspace(size: number) {
  const half = size / 2;
  const real = new Float64Array(size);
  const imag = new Float64Array(size);
  const hann = new Float64Array(size);
  const reverse = new Uint16Array(size);
  const cosine = new Float64Array(half);
  const sine = new Float64Array(half);
  for (let i = 0; i < size; i++) {
    reverse[i] = (reverse[i >> 1]! >> 1) | ((i & 1) * half);
    const angle = (2 * Math.PI * i) / size;
    hann[i] = (1 - Math.cos(angle)) / 2;
    if (i < half) {
      cosine[i] = Math.cos(angle);
      sine[i] = -Math.sin(angle);
    }
  }

  function transform() {
    for (let i = 0; i < size; i++) {
      const j = reverse[i]!;
      if (j <= i) continue;
      const re = real[i]!;
      const im = imag[i]!;
      real[i] = real[j]!;
      imag[i] = imag[j]!;
      real[j] = re;
      imag[j] = im;
    }
    for (let width = 2; width <= size; width *= 2) {
      const stride = size / width;
      for (let base = 0; base < size; base += width) {
        for (let i = base, k = 0; i < base + width / 2; i++, k += stride) {
          const j = i + width / 2;
          const re = cosine[k]! * real[j]! - sine[k]! * imag[j]!;
          const im = sine[k]! * real[j]! + cosine[k]! * imag[j]!;
          real[j] = real[i]! - re;
          imag[j] = imag[i]! - im;
          real[i] = real[i]! + re;
          imag[i] = imag[i]! + im;
        }
      }
    }
  }
  return { real, imag, hann, transform };
}

const tracker = { ...pitchDefaults, hopMs: 10 };
const minHarmonicShare = 0.08;
const minFundamentalShare = 0.005;
const minAboveFlatPower = 6;
const lowEvidenceBelowFraction = 0.5;
const peakToleranceCents = 40;
const relativeTolerance = 2 ** (peakToleranceCents / 1200) - 1;

// Measure the unmasked mixture mid before applying any guide weights. The
// main lobe can cover a neighboring note even when its peak is a semitone
// away. Interpolate log power to resolve offsets smaller than one FFT bin.
function localPeak(power: Float64Array, target: number, spacing: number) {
  const tolerance = Math.min(target * relativeTolerance, 0.22 * spacing);
  const first = Math.max(1, Math.round(target - tolerance));
  const last = Math.min(power.length - 2, Math.round(target + tolerance));
  let best = 0;
  let peak = 0;
  for (let k = first; k <= last; k++) {
    const a = power[k - 1]!;
    const b = power[k]!;
    const c = power[k + 1]!;
    if (b <= best || b <= a || b < c) continue;
    const left = Math.log(Math.max(a, Number.MIN_VALUE));
    const right = Math.log(Math.max(c, Number.MIN_VALUE));
    const curvature = 2 * Math.log(b) - left - right;
    const bin = k + (right - left) / (2 * curvature);
    if (Math.abs(bin - target) <= tolerance) {
      best = b;
      peak = bin;
    }
  }
  return peak;
}

/** Guide PCM is reduced to pitch and voicing on its own sample clock.
 * All synthesis magnitudes and phases come from the mixture. */
export async function separateLead(
  mixture: Float64Array[],
  rate: number,
  guide: Float64Array[],
  guideRate: number,
  checkActive: () => void,
) {
  const pitch = trackVocalPitch(guide, guideRate, tracker);
  const size = 2 ** Math.round(Math.log2(rate * 0.085));
  const half = size / 2;
  const hop = size / 4;
  const { real, imag, hann, transform } = workspace(size);
  const left = mixture[0]!;
  const right = mixture[1] ?? left;
  const frames = left.length;
  const estimate = new Float64Array(frames);
  const midPower = new Float64Array(half + 1);
  let unvoiced = 0;
  let conflicting = 0;
  let weakMatch = 0;
  let supported = 0;

  // Include padding windows at both edges for the full squared-Hann sum.
  // Count evidence only at hop centers inside the selected interval.
  for (let center = -hop; center < frames + half; center += hop) {
    if ((center + hop) % (32 * hop) === 0) {
      await setImmediate();
      checkActive();
    }
    const inside = center >= 0 && center < frames;
    const index = Math.round((center * 1000) / (rate * tracker.hopMs));
    const frame = pitch[Math.max(0, Math.min(pitch.length - 1, index))]!;
    if (frame.stereoPitchConflict || frame.f0Hz === null) {
      if (inside) {
        if (frame.stereoPitchConflict) conflicting++;
        else unvoiced++;
      }
      continue;
    }

    const start = center - half;
    const first = Math.max(0, -start);
    const last = Math.min(size, frames - start);
    real.fill(0);
    imag.fill(0);
    for (let i = first; i < last; i++) {
      const l = left[start + i]!;
      const r = right[start + i]!;
      real[i] = (l + r) * 0.5 * hann[i]!;
      imag[i] = (l - r) * 0.5 * hann[i]!;
    }
    transform();

    const periodBins = (frame.f0Hz * size) / rate;
    for (let k = 1; k < half; k++) {
      const mr = (real[k]! + real[size - k]!) / 2;
      const mi = (imag[k]! - imag[size - k]!) / 2;
      midPower[k] = mr * mr + mi * mi;
    }
    const f0 = localPeak(midPower, periodBins, periodBins);
    if (!f0) {
      if (inside) weakMatch++;
      continue;
    }
    let previousOrder = 0;
    let peak = 0;
    let total = 0;
    let harmonic = 0;
    let fundamental = 0;
    let fundamentalBins = 0;
    real[0] = imag[0] = real[half] = imag[half] = 0;
    for (let k = 1; k < half; k++) {
      const mirror = size - k;
      const mr = (real[k]! + real[mirror]!) / 2;
      const mi = (imag[k]! - imag[mirror]!) / 2;
      const sr = (imag[k]! + imag[mirror]!) / 2;
      const si = (real[mirror]! - real[k]!) / 2;
      const mid = midPower[k]!;
      const side = sr * sr + si * si;
      total += mid + side;
      // Follow the measured offset, but require an independent local
      // maximum for each partial. Search just once per harmonic band.
      const order = Math.round(k / f0);
      if (order !== previousOrder) {
        peak = order === 1 ? f0 : localPeak(midPower, order * f0, f0);
        previousOrder = order;
      }
      // Allow the main Hann lobe plus modest detuning. Bound the width
      // below half the harmonic spacing even at high partial numbers.
      const width = Math.min(0.32 * f0, 1.65 + 0.012 * k);
      const distance = (k - peak) / width;
      const weight = peak ? 1 / (1 + distance ** 4) : 0;
      const mask = mid ? (weight * mid) / (mid + 3 * side) : 0;
      const power = mid * mask * mask;
      harmonic += power;
      if (order === 1) {
        fundamental += power;
        fundamentalBins += weight * weight;
      }
      // Conjugate the masked real-signal spectrum to reuse forward FFT.
      real[k] = real[mirror] = mr * mask;
      imag[k] = -mi * mask;
      imag[mirror] = mi * mask;
    }
    // Attenuate weak matches continuously. A coincident upper partial
    // alone is poor evidence for assigning a different singer to lead.
    // At low rates the band occupies a larger share of all bins. Require
    // more than the power a flat spectrum would put under that same mask.
    const requiredShare = Math.max(
      minFundamentalShare,
      (minAboveFlatPower * fundamentalBins) / (half - 1),
    );
    const support =
      total > size * size * 1e-11
        ? Math.min(
            1,
            harmonic / (total * minHarmonicShare),
            fundamental / (total * requiredShare),
          )
        : 0;
    if (inside) {
      if (support < 1) weakMatch++;
      else supported++;
    }
    if (!support) continue;
    transform();
    const scale = (support * frame.confidence) / (size * 1.5);
    for (let i = first; i < last; i++)
      estimate[start + i] = estimate[start + i]! + real[i]! * hann[i]! * scale;
  }

  const windows = supported + weakMatch + unvoiced + conflicting;
  const supportedFraction = supported / windows;
  return {
    // Give the encoder independent writable channels for quantization.
    lead: mixture.map((_, i) => (i ? estimate.slice() : estimate)),
    residual: mixture.map((channel) => channel.map((x, i) => x - estimate[i]!)),
    coverage: {
      windows,
      hopFrames: hop,
      fftSize: size,
      supported,
      supportedFraction,
      weakMixtureMatch: weakMatch,
      unvoicedGuide: unvoiced,
      conflictingGuide: conflicting,
      lowEvidence: supportedFraction < lowEvidenceBelowFraction,
      criteria: {
        guide: tracker,
        peakToleranceCents,
        minHarmonicShare,
        minFundamentalShare,
        minAboveFlatPower,
        lowEvidenceBelowFraction,
      },
    },
  };
}
