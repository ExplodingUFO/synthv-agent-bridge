import { resampleMono } from "../alignment/resample.js";

// Shared grid for the power response of a real all-pole model.
// The model has its own bandwidth and sampling requirements. Its abstentions
// never remove a valid pitch or HNR observation.
const rate = 12000,
  size = 480,
  order = 14,
  step = 10;
const window = Float64Array.from(
  { length: size },
  (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (size - 1)),
);
const grid = Array.from({ length: rate / (2 * step) + 1 }, (_, i) =>
  Float64Array.from({ length: order + 1 }, (_, j) =>
    Math.cos((2 * Math.PI * i * step * j) / rate),
  ),
);

export const formantSettings = {
  method:
    "Autocorrelation LPC, Levinson-Durbin, matched order 12/14 response maxima",
  sampleRate: rate,
  windowMs: 40,
  window: "Hann",
  preEmphasis: 0.96,
  gridHz: step,
  channelStrategy: "pool autocorrelations after band-limited resampling",
  confidence:
    "Heuristic order agreement and bandwidth. Scores are uncalibrated.",
  f0RangeHz: [100, 300] as const,
  minimumSpacingHz: 230,
  bandwidthRangeHz: [40, 540] as const,
  limitations:
    "Only complete ordered sets in stable low-pitch voiced windows. Sparse harmonics, merged resonances, nasal zeros or effects may bias or mask estimates.",
};

type Peak = { hz: number; width: number };

// |A(exp(jw))|² is a cosine polynomial whose coefficients are the
// autocorrelation of the predictor. Local minima give envelope maxima.
function peaks(a: Float64Array, n: number) {
  const weights = new Float64Array(n + 1);
  for (let k = 0; k <= n; k++) {
    let sum = 0;
    for (let j = k; j <= n; j++) sum += a[j]! * a[j - k]!;
    weights[k] = k === 0 ? sum : 2 * sum;
  }
  const response = new Float64Array(grid.length);
  for (let i = 0; i < grid.length; i++) {
    const row = grid[i]!;
    let sum = weights[0]!;
    for (let k = 1; k <= n; k++) sum += weights[k]! * row[k]!;
    response[i] = sum;
  }
  const found: Peak[] = [];
  for (let i = 15; i <= 510; i++) {
    const p = response[i]!,
      left = response[i - 1]!,
      right = response[i + 1]!;
    if (!(p > 0 && p < left && p <= right)) continue;
    // Require half-power crossings on both sides of the same resonance.
    let lo = i,
      hi = i;
    while (
      lo > 0 &&
      response[lo]! < 2 * p &&
      response[lo - 1]! >= response[lo]!
    )
      lo--;
    while (
      hi < response.length - 1 &&
      response[hi]! < 2 * p &&
      response[hi + 1]! >= response[hi]!
    )
      hi++;
    const width = (hi - lo) * step;
    if (
      response[lo]! < 2 * p ||
      response[hi]! < 2 * p ||
      width < formantSettings.bandwidthRangeHz[0] ||
      width > formantSettings.bandwidthRangeHz[1]
    )
      continue;
    const hz = step * (i + (0.5 * (left - right)) / (left + right - 2 * p));
    found.push({ hz, width });
  }
  return found;
}

function fit(r: Float64Array) {
  const a = new Float64Array(order + 1),
    prev = new Float64Array(order + 1);
  a[0] = 1;
  let error = r[0]! * 1.000001;
  let lower: Peak[] = [];
  for (let i = 1; i <= order; i++) {
    let value = r[i]!;
    for (let j = 1; j < i; j++) value += a[j]! * r[i - j]!;
    const k = -value / error;
    if (!(Math.abs(k) < 1)) return null;
    prev.set(a);
    a[i] = k;
    for (let j = 1; j < i; j++) a[j] = prev[j]! + k * prev[i - j]!;
    error *= 1 - k * k;
    if (i === order - 2) lower = peaks(a, i);
  }
  if (error / r[0]! < 0.00002) return null;
  const upper = peaks(a, order);
  const matches: (Peak & { shift: number })[] = [];
  for (const p of lower) {
    const candidates = upper.filter(
      (q) => Math.abs(q.hz - p.hz) < Math.min(130, 65 + 0.02 * p.hz),
    );
    if (candidates.length !== 1) continue;
    const q = candidates[0]!;
    matches.push({
      hz: Math.round((p.hz + q.hz) / 2),
      width: Math.max(p.width, q.width),
      shift: Math.abs(p.hz - q.hz),
    });
  }
  // A missing lower resonance can renumber every higher one. Abstain
  // instead of filling gaps from a presumed vowel inventory.
  if (matches.length !== 4) return null;
  const f1 = matches[0]!.hz,
    f2 = matches[1]!.hz,
    f3 = matches[2]!.hz,
    f4 = matches[3]!.hz;
  if (
    f1 < 180 ||
    f1 > 1150 ||
    f2 < 600 ||
    f2 > 3050 ||
    f3 < 1550 ||
    f3 > 4000 ||
    f4 < 2600 ||
    matches.some(
      (p, i) =>
        i > 0 && p.hz - matches[i - 1]!.hz < formantSettings.minimumSpacingHz,
    )
  )
    return null;
  const strong = matches.every((p) => p.shift < 45 && p.width <= 300);
  return {
    formantsHz: { f1, f2, f3, f4 },
    formantConfidence: strong ? "high" : "medium",
    formantInvalidReason: null,
  };
}

export function formantAnalyzer(pcm: Float64Array[], sampleRate: number) {
  let signals: Float32Array[] | undefined;
  const frame = new Float64Array(size);
  const r = new Float64Array(order + 1);
  const invalid = (reason: string) => ({
    formantsHz: null,
    formantConfidence: null,
    formantInvalidReason: reason,
  });
  return (ms: number, hz: number | null, usable: boolean) => {
    if (!usable || !hz) return invalid("unreliableFrame");
    if (sampleRate < rate) return invalid("insufficientBandwidth");
    if (hz > formantSettings.f0RangeHz[1] || hz < formantSettings.f0RangeHz[0])
      return invalid("insufficientHarmonicSupport");
    signals ??= pcm.map((c) => resampleMono(c, sampleRate, rate));
    const from = Math.round((ms * rate) / 1000) - size / 2;
    if (from < 1 || from + size > signals[0]!.length)
      return invalid("partialWindow");
    r.fill(0);
    for (const channel of signals) {
      let mean = 0;
      for (let i = 0; i < size; i++) mean += channel[from + i]!;
      mean /= size;
      for (let i = 0; i < size; i++)
        frame[i] =
          window[i]! *
          (channel[from + i]! -
            mean -
            formantSettings.preEmphasis * (channel[from + i - 1]! - mean));
      for (let lag = 0; lag <= order; lag++) {
        let value = 0;
        for (let i = lag; i < size; i++) value += frame[i]! * frame[i - lag]!;
        r[lag] = r[lag]! + value;
      }
    }
    return fit(r) ?? invalid("unresolvedOrAmbiguousResonances");
  };
}
