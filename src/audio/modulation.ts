import type { VocalFrame } from "./voice-types.js";

type Measurement = {
  rateHz: number | null;
  depthCents: number | null;
  periodicStrength: number | null;
  reason: string | null;
  [key: string]: number | string | null;
};

type Band = { minHz: number; maxHz: number };

const minSamples = 16;
const minCycles = 3;
const minStrength = 0.7;

/**
 * Estimate peak deviation (half the sinusoid's peak-to-peak span) in cents.
 * periodicStrength is the fraction of pitch variance remaining after a
 * quadratic slide that is explained by adding a sinusoid. Bounds include
 * the first and last analyzed frames. No inference of intent is made.
 */
export function measureModulation(
  frames: readonly VocalFrame[],
  hopMs: number,
  band: Band,
): Measurement {
  const hop = hopMs / 1000;
  const empty = (reason: string): Measurement => ({
    rateHz: null,
    depthCents: null,
    reason,
    periodicStrength: null,
    startSeconds: null,
    endSeconds: null,
    analyzedFrames: 0,
  });
  if (
    !(
      hop > 0 &&
      Number.isFinite(hop) &&
      Number.isFinite(band.maxHz) &&
      band.minHz > 0 &&
      band.maxHz >= band.minHz
    )
  )
    return empty("invalidParameters");
  if (band.minHz >= 0.5 / hop) return empty("undersampled");

  // Aim for five cycles at the low end. At coarse hops use at least 40
  // frames when available to avoid cherry-picking short runs of noise.
  const limit = Math.max(40, Math.ceil(Math.max(2, 5 / band.minHz) / hop));
  let best = empty("unvoiced");
  let bestScore = -1;
  for (const [start, end] of voicedRuns(frames, hop)) {
    const size = Math.min(limit, end - start);
    const last = end - size;
    const stride = Math.floor(limit / 2);
    for (let from = start; ; from = Math.min(last, from + stride)) {
      const candidate = analyze(frames.slice(from, from + size), hop, band);
      // Prefer supported fits, then longer evidence at comparable strength.
      const score =
        (candidate.rateHz !== null ? 2 : 0) +
        (candidate.periodicStrength ?? 0) +
        (size / limit) * 0.1;
      if (score > bestScore) {
        bestScore = score;
        best = {
          ...candidate,
          analyzedFrames: size,
          startSeconds: frames[from]!.timeSeconds,
          endSeconds: frames[from + size - 1]!.timeSeconds,
        };
      }
      if (from === last) break;
    }
  }
  return best;
}

function* voicedRuns(
  frames: readonly VocalFrame[],
  hop: number,
): Generator<[number, number]> {
  let start = 0;
  for (const [i, frame] of frames.entries()) {
    const voiced =
      frame.f0Hz !== null &&
      Number.isFinite(frame.f0Hz) &&
      frame.f0Hz > 0 &&
      frame.confidence > 0 &&
      Number.isFinite(frame.timeSeconds);
    if (
      voiced &&
      (i === start ||
        Math.abs(frame.timeSeconds - frames[i - 1]!.timeSeconds - hop) <
          hop / 2)
    )
      continue;

    if (i > start) yield [start, i];
    start = voiced ? i : i + 1;
  }
  if (start < frames.length) yield [start, frames.length];
}

function analyze(
  frames: readonly VocalFrame[],
  hop: number,
  band: Band,
): Measurement {
  const n = frames.length;
  const duration = n * hop;
  // Leave half a frequency bin below Nyquist for phase/depth estimation.
  const highest = Math.min(band.maxHz, 0.5 / hop - 0.5 / duration);
  const reject = (
    reason: string,
    periodicStrength: number | null = null,
  ): Measurement => ({
    rateHz: null,
    depthCents: null,
    reason,
    periodicStrength,
  });
  if (n < minSamples || highest * duration < minCycles)
    return reject("tooShort");
  if (highest < band.minHz) return reject("undersampled");

  // With centered, uniformly spaced times, 1, x and x² - mean(x²) are
  // mutually orthogonal. Remove the trend in log pitch (cents).
  const center = (n - 1) / 2;
  const meanSquare = (n * n - 1) / 12;
  const xx = n * meanSquare;
  let qq = 0,
    sum = 0,
    linear = 0,
    quadratic = 0;
  const pitch = frames.map((frame, i) => {
    const x = i - center;
    const q = x * x - meanSquare;
    const y = 1200 * Math.log2(frame.f0Hz!);
    qq += q * q;
    sum += y;
    linear += x * y;
    quadratic += q * y;
    return y;
  });
  let energy = 0;
  for (let i = 0; i < n; i++) {
    const x = i - center;
    const y =
      pitch[i]! -
      sum / n -
      (linear / xx) * x -
      (quadratic / qq) * (x * x - meanSquare);
    pitch[i] = y;
    energy += y * y;
  }
  if (energy / n < 1e-12) return reject("flat", 0);

  function fit(rateHz: number) {
    const omega = 2 * Math.PI * rateHz * hop;
    let yc = 0,
      ys = 0,
      cc = 0,
      c0 = 0,
      cq = 0,
      sx = 0;
    for (let i = 0; i < n; i++) {
      const x = i - center;
      const c = Math.cos(omega * x);
      const s = Math.sin(omega * x);
      yc += pitch[i]! * c;
      ys += pitch[i]! * s;
      cc += c * c;
      c0 += c;
      cq += c * (x * x - meanSquare);
      sx += s * x;
    }
    // Project the same trend out of the sinusoid basis so detrending
    // cannot attenuate its amplitude. Even cosine and odd sine stay orthogonal.
    const a = yc / (cc - (c0 * c0) / n - (cq * cq) / qq);
    const b = ys / (n - cc - (sx * sx) / xx);
    return {
      rateHz,
      depthCents: Math.hypot(a, b),
      periodicStrength: Math.min(1, (yc * a + ys * b) / energy),
    };
  }

  // Four trials per Fourier bin, then refine the best local peak.
  let step = 0.25 / duration;
  let peak = fit(band.minHz);
  function consider(rate: number) {
    const candidate = fit(rate);
    if (candidate.periodicStrength > peak.periodicStrength) peak = candidate;
  }
  for (let rate = band.minHz + step; rate < highest; rate += step)
    consider(rate);
  consider(highest);
  for (let i = 0; i < 10; i++) {
    step /= 2;
    const rate = peak.rateHz;
    if (rate - step >= band.minHz) consider(rate - step);
    if (rate + step <= highest) consider(rate + step);
  }
  if (peak.rateHz * duration < minCycles - 0.001) return reject("tooShort");
  if (peak.periodicStrength < minStrength)
    return reject("incoherent", peak.periodicStrength);
  // A peak pinned to a boundary can be the skirt of an out-of-band
  // oscillation. Probe just beyond the boundary before accepting it.
  const probe = 0.01 / duration;
  if (
    (peak.rateHz === band.minHz &&
      fit(peak.rateHz - probe).periodicStrength > peak.periodicStrength) ||
    (peak.rateHz === highest &&
      fit(peak.rateHz + probe).periodicStrength > peak.periodicStrength)
  )
    return reject("outOfBand", peak.periodicStrength);
  return { ...peak, reason: null };
}
