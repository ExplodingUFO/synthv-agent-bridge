import { BridgeError } from "../errors.js";

// Mono and stereo K weighting. Design both stages at the file rate instead
// of applying the 48 kHz coefficients to resampled or lower-rate exports.
function weighting(rate: number) {
  if (rate < 8_000 || rate > 192_000 || !Number.isInteger(rate))
    throw new BridgeError(
      "Loudness measurement requires 8 to 192 kHz WAV audio.",
      "UNSUPPORTED_WAV_FORMAT",
    );
  const k = Math.tan((Math.PI * 1681.974450955533) / rate);
  const v = 10 ** (3.999843853973347 / 20);
  const s = k / 0.7071752369554196;
  const b = v ** 0.4996667741545416 * s;
  const d = 1 + s + k * k;
  const h = Math.tan((Math.PI * 38.13547087602444) / rate);
  const r = h / 0.5003270373238773;
  const e = 1 + r + h * h;
  return {
    b0: (v + b + k * k) / d,
    b1: (2 * (k * k - v)) / d,
    b2: (v - b + k * k) / d,
    a1: (2 * (k * k - 1)) / d,
    a2: (1 - s + k * k) / d,
    c1: (2 * (h * h - 1)) / e,
    c2: (1 - r + h * h) / e,
  };
}

/** Gated integrated loudness. No partial 400 ms blocks or invented silence floor. */
export function integratedLufs(pcm: readonly Float64Array[], rate: number) {
  const { b0, b1, b2, a1, a2, c1, c2 } = weighting(rate);
  const frames = pcm[0]!.length;
  const boundary = (i: number) => Math.round((i * rate) / 10);
  if (frames < boundary(4)) return null;

  // Sum channel energies in nonoverlapping 100 ms hops. The two IIR stages
  // retain their state across hops, but never across channels or clips.
  const hops = new Float64Array(Math.ceil((10 * frames) / rate));
  for (const channel of pcm) {
    let x1 = 0,
      x2 = 0,
      y1 = 0,
      y2 = 0;
    for (let i = 0, hop = 0; hop < hops.length; hop++) {
      const end = boundary(hop + 1);
      if (end > frames) break;
      let energy = 0;
      for (; i < end; i++) {
        const x = channel[i]!;
        const shelf = b0 * x + x1;
        x1 = b1 * x - a1 * shelf + x2;
        x2 = b2 * x - a2 * shelf;
        const weighted = shelf + y1;
        y1 = y2 - 2 * shelf - c1 * weighted;
        y2 = shelf - c2 * weighted;
        energy += weighted * weighted;
      }
      hops[hop] = hops[hop]! + energy;
    }
  }
  const absoluteGate = 10 ** ((-70 + 0.691) / 10);
  const blocks: number[] = [];
  let total = 0;
  for (let i = 0; boundary(i + 4) <= frames; i++) {
    const sum = hops[i]! + hops[i + 1]! + hops[i + 2]! + hops[i + 3]!;
    const power = sum / (boundary(i + 4) - boundary(i));
    if (power > absoluteGate) {
      blocks.push(power);
      total += power;
    }
  }
  if (!blocks.length) return null;
  const relativeGate = total / blocks.length / 10;
  total = 0;
  let count = 0;
  for (const power of blocks) {
    if (power > relativeGate) {
      total += power;
      count++;
    }
  }
  return -0.691 + 10 * Math.log10(total / count);
}

// Four phases including the original samples. A 24-tap Blackman-windowed
// sinc is an estimate of the reconstructed peak, not a certified meter.
const RADIUS = 12;
function kernel(phase: number) {
  const taps = Float64Array.from({ length: RADIUS * 2 }, (_, i) => {
    const x = Math.PI * (i - RADIUS + 1 - phase);
    const w =
      0.42 + 0.5 * Math.cos(x / RADIUS) + 0.08 * Math.cos((2 * x) / RADIUS);
    return (w * Math.sin(x)) / x;
  });
  const sum = taps.reduce((a, b) => a + b);
  return taps.map((tap) => tap / sum);
}
const quarter = kernel(0.25);
const half = kernel(0.5);
const maxGain = Math.max(
  ...[quarter, half].map((taps) =>
    taps.reduce((sum, tap) => sum + Math.abs(tap), 0),
  ),
);

function intersamplePeak(channel: Float64Array, peak: number) {
  const end = channel.length + RADIUS - 1;
  for (let start = -RADIUS; start < end; start += 256) {
    const stop = Math.min(start + 256, end);
    // Even worst-case constructive interference cannot raise a quiet
    // block above this bound. Include all samples touched by its FIR.
    const limit = Math.min(channel.length, stop + RADIUS);
    let localPeak = 0;
    for (let i = Math.max(0, start - RADIUS + 1); i < limit; i++)
      localPeak = Math.max(localPeak, Math.abs(channel[i]!));
    if (localPeak * maxGain <= peak) continue;
    // Mirror the first phase to get the third. Zero extend both clip edges.
    for (let i = start; i < stop; i++) {
      let a = 0,
        b = 0,
        c = 0;
      for (let j = 0; j < RADIUS; j++) {
        const left = channel[i - RADIUS + 1 + j] ?? 0;
        const right = channel[i + RADIUS - j] ?? 0;
        const u = quarter[j]!;
        const v = quarter[2 * RADIUS - 1 - j]!;
        a += u * left + v * right;
        b += half[j]! * (left + right);
        c += v * left + u * right;
      }
      peak = Math.max(peak, Math.abs(a), Math.abs(b), Math.abs(c));
    }
  }
  return peak;
}

export function measureLoudness(
  pcm: readonly Float64Array[],
  sampleRate: number,
) {
  const loudnessLufs = integratedLufs(pcm, sampleRate);
  let sum = 0,
    peak = 0;
  for (const channel of pcm) {
    for (let i = 0; i < channel.length; i++) {
      const x = channel[i]!;
      sum += x * x;
      peak = Math.max(peak, Math.abs(x));
    }
  }
  let estimate = peak;
  if (peak > 0) {
    for (const channel of pcm) estimate = intersamplePeak(channel, estimate);
  }
  return {
    loudnessLufs,
    rmsDbfs: sum ? 10 * Math.log10(sum / (pcm.length * pcm[0]!.length)) : null,
    peakDbfs: peak ? 20 * Math.log10(peak) : null,
    estimatedTruePeakDbtp: estimate ? 20 * Math.log10(estimate) : null,
  };
}
