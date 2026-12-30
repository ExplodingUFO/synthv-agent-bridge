import { trackVocalPitch } from "./pitch.js";
import { pitchDefaults, pitchLimits } from "./voice-types.js";

const envelopeMs = 12;
const pitchOptions = {
  ...pitchDefaults,
  hopMs: pitchLimits.minHopMs,
  minConfidence: 0.62,
  gateDbfs: -74,
};

export const minimumRms = 10 ** (pitchOptions.gateDbfs / 20);

export interface DictionFrame {
  ms: number;
  rms: number;
  high: number;
  aperiodicHigh: number;
  voiced: boolean;
  friction: boolean;
}

export function db(amplitude: number) {
  return amplitude > 0 ? Math.round(200 * Math.log10(amplitude)) / 10 : null;
}

export function rms(
  frames: DictionFrame[],
  field: "rms" | "high" | "aperiodicHigh" = "rms",
) {
  if (!frames.length) return 0;
  return Math.sqrt(
    frames.reduce((sum, f) => sum + f[field] ** 2, 0) / frames.length,
  );
}

// Second-order Butterworth. Keep the bandwidth below Nyquist also on narrow
// band input. Initialize at the first sample so DC creates no onset.
function highPass(input: Float64Array, rate: number, cutoff: number) {
  const k = Math.tan((Math.PI * cutoff) / rate);
  const gain = 1 / (1 + Math.SQRT2 * k + k * k);
  const a = 2 * (k * k - 1) * gain;
  const b = (1 - Math.SQRT2 * k + k * k) * gain;
  const output = new Float64Array(input.length);
  let x1 = input[0]!;
  let x2 = x1;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < input.length; i++) {
    const x = input[i]!;
    if (!Number.isFinite(x)) throw new RangeError("Non-finite PCM sample");
    const y = gain * (x - 2 * x1 + x2) - a * y1 - b * y2;
    output[i] = y;
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = y;
  }
  return output;
}

// The long F0 window can straddle a release. Check its proposed period
// locally, and check the high band separately to retain simultaneous hiss.
// Sum powers and cross-products across channels, never phase-cancel stereo.
function frame(
  pcm: Float64Array[],
  filtered: Float64Array[],
  ms: number,
  center: number,
  radius: number,
  lag: number,
): DictionFrame {
  const length = pcm[0]!.length;
  const left = Math.max(0, center - radius);
  const right = Math.min(length, center + radius);
  const count = right - left;
  const start = Math.max(0, left - Math.floor(lag / 2));
  const stop = Math.min(length - lag, right - Math.floor(lag / 2));
  let energy = 0;
  let highEnergy = 0;
  let power = 0;
  let cross = 0;
  let highPower = 0;
  let highCross = 0;
  for (let ch = 0; ch < pcm.length; ch++) {
    const x = pcm[ch]!;
    const h = filtered[ch]!;
    let sum = 0;
    let square = 0;
    for (let i = left; i < right; i++) {
      const sample = x[i]! - x[left]!;
      sum += sample;
      square += sample * sample;
      highEnergy += h[i]! ** 2;
    }
    energy += Math.max(0, square - (sum * sum) / count);
    if (!lag || stop <= start) continue;
    let sumA = 0;
    let sumB = 0;
    for (let i = start; i < stop; i++) {
      const a = x[i]! - x[start]!;
      const b = x[i + lag]! - x[start]!;
      sumA += a;
      sumB += b;
      power += a * a + b * b;
      cross += a * b;
      highPower += h[i]! ** 2 + h[i + lag]! ** 2;
      highCross += h[i]! * h[i + lag]!;
    }
    power -= (sumA ** 2 + sumB ** 2) / (stop - start);
    cross -= (sumA * sumB) / (stop - start);
  }
  const rms = Math.sqrt(energy / (count * pcm.length));
  const high = Math.sqrt(highEnergy / (count * pcm.length));
  const repeating =
    highPower > 0 ? Math.max(0, Math.min(1, (2 * highCross) / highPower)) : 0;
  return {
    ms,
    rms,
    high,
    aperiodicHigh: high * Math.sqrt(1 - repeating),
    voiced: power > 0 && 2 * cross >= 0.5 * power,
    // Broad high-frequency energy counts without an F0. When a period is
    // available, reject high harmonics repeating at that same period.
    friction: high > 0.1 * rms && repeating <= 0.5,
  };
}

export function dictionFeatures(
  pcm: Float64Array[],
  rate: number,
  hopMs: number,
) {
  const length = pcm[0]?.length ?? 0;
  if (
    !Number.isInteger(rate) ||
    rate < pitchLimits.minSampleRate ||
    rate > pitchLimits.maxSampleRate ||
    !length ||
    pcm.length > 2 ||
    pcm.some((channel) => channel.length !== length) ||
    length > 2_000_000 ||
    length > 30 * rate
  )
    throw new RangeError("Invalid or unbounded diction PCM");
  const highPassHz = Math.min(3000, Math.floor(rate * 0.32));
  const filtered = pcm.map((channel) => highPass(channel, rate, highPassHz));
  const pitches = trackVocalPitch(pcm, rate, pitchOptions);
  const radius = Math.round((rate * envelopeMs) / 2000);
  const frames: DictionFrame[] = [];
  for (let ms = 0; ms * rate < length * 1000; ms += hopMs) {
    const pitch =
      pitches[
        Math.min(pitches.length - 1, Math.round(ms / pitchOptions.hopMs))
      ]!;
    const lag = pitch.f0Hz ? Math.round(rate / pitch.f0Hz) : 0;
    frames.push(
      frame(pcm, filtered, ms, Math.round((ms * rate) / 1000), radius, lag),
    );
  }
  const pitchRadius = Math.ceil(rate * Math.max(0.02, 2 / pitchOptions.minHz));
  return {
    pcm,
    frames,
    pitches,
    durationMs: (length * 1000) / rate,
    analysis: {
      sampleRate: rate,
      channels: pcm.length,
      timestamp: "center",
      hopMs,
      envelopeWindowMs: envelopeMs,
      highPassHz,
      frameCount: frames.length,
      pitchHopMs: pitchOptions.hopMs,
      pitchWindowMs: Math.ceil((2000 * pitchRadius) / rate),
      pitchFrames: pitches.length,
      validPitchFrames: pitches.filter((p) => p.f0Hz !== null).length,
    },
  };
}

// Compare *relative* harmonic powers at the measured F0. Goertzel evaluates
// only the required bins. A gain change alone leaves this vector unchanged.
function harmonicShape(
  pcm: Float64Array[],
  rate: number,
  center: number,
  hz: number,
  taper: Float64Array,
) {
  const start = Math.round((center * rate) / 1000) - taper.length / 2;
  if (start < 0 || start + taper.length > pcm[0]!.length) return null;
  const shape = new Float64Array(8);
  let sum = 0;
  for (const input of pcm) {
    let mean = 0;
    for (let i = 0; i < taper.length; i++) mean += input[start + i]!;
    mean /= taper.length;
    for (let h = 1; h <= shape.length && h * hz < 0.48 * rate; h++) {
      const coefficient = 2 * Math.cos((2 * Math.PI * h * hz) / rate);
      let a = 0;
      let b = 0;
      for (let i = 0; i < taper.length; i++) {
        const sample = (input[start + i]! - mean) * taper[i]!;
        const next = sample + coefficient * a - b;
        b = a;
        a = next;
      }
      const power = Math.max(0, a * a + b * b - coefficient * a * b);
      shape[h - 1]! += power;
      sum += power;
    }
  }
  return sum > 0 ? shape.map((x) => x / sum) : null;
}

function distance(a: Float64Array, b: Float64Array) {
  let sum = 0;
  for (let k = 0; k < a.length; k++) sum += Math.abs(a[k]! - b[k]!);
  return sum / 2;
}

// Require two non-overlapping periodic observations on each side of a
// persistent spectral change. This can localize a passage to audition,
// but neither identifies the nasal nor establishes its onset.
export function nasalCandidate(
  features: DictionFeatures,
  start: number,
  end: number,
) {
  const { sampleRate: rate, hopMs, pitchHopMs } = features.analysis;
  const width = 30;
  if (end - start < 4 * width) return null;
  const length = 2 * Math.round((rate * width) / 2000);
  const taper = Float64Array.from(
    { length },
    (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (length - 1)),
  );
  const history: { hz: number; shape: Float64Array }[] = [];
  const step = width / pitchHopMs;
  let best = null;
  for (
    let ms = Math.ceil((start + width / 2) / pitchHopMs) * pitchHopMs;
    ms <= end - width / 2;
    ms += pitchHopMs
  ) {
    const p = features.pitches[ms / pitchHopMs];
    const f = features.frames[Math.round(ms / hopMs)];
    if (!p?.f0Hz || p.confidence < 0.8 || !f?.voiced || f.friction) {
      history.length = 0;
      continue;
    }
    const shape = harmonicShape(features.pcm, rate, ms, p.f0Hz, taper);
    if (!shape) {
      history.length = 0;
      continue;
    }
    history.push({ hz: p.f0Hz, shape });
    const center = ms - 1.5 * width;
    if (history.length <= 3 * step || center < (start + end) / 2) continue;
    const [a, b, c, d] = [3, 2, 1, 0].map(
      (i) => history[history.length - 1 - i * step]!,
    );
    const hz = [a!.hz, b!.hz, c!.hz, d!.hz];
    if (
      1200 * Math.log2(Math.max(...hz) / Math.min(...hz)) >
      stability.spreadCents
    )
      continue;
    const change = Math.min(
      distance(a!.shape, c!.shape),
      distance(b!.shape, d!.shape),
    );
    const drift = Math.max(
      distance(a!.shape, b!.shape),
      distance(c!.shape, d!.shape),
    );
    if (
      change >= 0.15 &&
      change > 3 * drift &&
      (!best || change > best.change)
    ) {
      best = { center, radius: (width + pitchHopMs) / 2, change };
    }
  }
  return best;
}

export type DictionFeatures = ReturnType<typeof dictionFeatures>;

// Stability is local pitch spread, independent of agreement with the score.
// Only a contiguous, resolved approach to a supplied target is a glide.
export const stability = {
  frames: 5,
  spreadCents: 60,
  targetToleranceCents: 50,
};

function approach(cents: (number | null)[], hop: number) {
  const first = cents[0];
  if (first == null || Math.abs(first) <= stability.targetToleranceCents)
    return null;
  for (let i = 1; i < cents.length; i++) {
    const point = cents[i];
    if (point == null || Math.abs(point - cents[i - 1]!) > 150) return null;
    if (Math.abs(point) <= stability.targetToleranceCents) {
      const hold = cents.slice(i, i + stability.frames);
      return i >= 2 &&
        hold.length === stability.frames &&
        hold.every(
          (c) => c !== null && Math.abs(c) <= stability.targetToleranceCents,
        )
        ? i * hop
        : null;
    }
    if (Math.sign(point) !== Math.sign(first)) return null;
  }
  return null;
}

export function pitchEvidence(
  features: DictionFeatures,
  start: number,
  end: number,
  target: number | undefined,
) {
  const { hopMs, pitchHopMs } = features.analysis;
  const first = Math.max(0, Math.ceil(start / pitchHopMs));
  const cents = features.pitches
    .slice(first, Math.ceil(end / pitchHopMs))
    .map((p, i) => {
      const local =
        features.frames[Math.round(((first + i) * pitchHopMs) / hopMs)];
      if (!p.f0Hz || p.confidence < 0.75 || !local?.voiced || local.friction)
        return null;
      return 1200 * Math.log2(p.f0Hz / 440) + 100 * (69 - (target ?? 69));
    });
  let stableStart: number | null = null;
  let stableUntil = 0;
  let stable = 0;
  for (let i = 0; i <= cents.length - stability.frames; i++) {
    let low = Infinity;
    let high = -Infinity;
    for (let k = i; k < i + stability.frames; k++) {
      const value = cents[k];
      if (value == null) {
        high = Infinity;
        low = 0;
        break;
      }
      high = Math.max(high, value);
      low = Math.min(low, value);
    }
    if (high - low > stability.spreadCents) continue;
    stableStart ??= (first + i) * pitchHopMs;
    stable += i + stability.frames - Math.max(stableUntil, i);
    stableUntil = i + stability.frames;
  }
  const valid = cents.filter((c) => c !== null).length;
  return {
    stableStart,
    frames: cents.length,
    valid,
    coverage:
      valid >= stability.frames
        ? Math.round((100 * stable) / cents.length) / 100
        : null,
    glideInMs: target === undefined ? null : approach(cents, pitchHopMs),
    glideOutMs:
      target === undefined ? null : approach(cents.reverse(), pitchHopMs),
  };
}
