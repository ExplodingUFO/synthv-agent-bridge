import { formantSettings } from "./acoustics-formants.js";
import { analyzeSpectrum, SPECTRUM_BIN_COUNT } from "./spectrum.js";

export const round = (v: number) => Math.round(v * 10000) / 10000;
export const powerDb = (v: number) => (v > 0 ? 10 * Math.log10(v) : null);

// Real cepstrum of the low-band log power. Evaluate only the quefrencies
// used by the regression, pooling bins to keep the projection bounded.
// The peak is F0-guided, so unvoiced frames have no invented CPP.
function cepstrum(binHz: number) {
  const stride = Math.max(1, Math.ceil(4000 / binHz / 512));
  const count = Math.floor(4000 / (binHz * stride));
  const logPower = new Float64Array(count);
  const stepMs = 500 / (count * stride * binHz);
  const rows = Array.from(
    { length: Math.min(count - 1, Math.floor(16 / stepMs)) },
    (_, i) => {
      const q = (i + 1) * stepMs;
      const cos = Float64Array.from({ length: count }, (_, k) =>
        Math.cos((Math.PI * (k + 0.5) * (i + 1)) / count),
      );
      return { q, cos };
    },
  ).filter((r) => r.q >= 0.75);
  return (bins: Float64Array, hz: number | null) => {
    if (!hz || 1000 / hz > rows.at(-1)!.q) return null;
    for (let i = 0; i < count; i++) {
      let p = 0;
      for (let j = 0; j < stride; j++) p += bins[i * stride + j]!;
      logPower[i] = Math.log(Math.max(1e-12, p / stride));
    }
    let x = 0,
      y = 0,
      xx = 0,
      xy = 0,
      best = -Infinity,
      at = 0;
    for (const { q, cos } of rows) {
      let sum = 0;
      for (let k = 0; k < count; k++) sum += cos[k]! * logPower[k]!;
      const db = 20 * Math.log10(Math.max(1e-9, Math.abs(sum) / count));
      x += q;
      y += db;
      xx += q * q;
      xy += q * db;
      if (Math.abs(q - 1000 / hz) <= Math.max(stepMs, 60 / hz) && db > best) {
        best = db;
        at = q;
      }
    }
    const n = rows.length;
    const slope = (xy - (x * y) / n) / (xx - (x * x) / n);
    return at ? round(best - y / n - slope * (at - x / n)) : null;
  };
}

// Broad peaks of the smoothed envelope, never assign F1/F2 identities.
// Reject isolated partials by requiring support from adjacent harmonics.
function resonances(bins: Float64Array, binHz: number, hz: number) {
  const levels: number[] = [];
  const radius = Math.max(1, Math.floor((0.35 * hz) / binHz));
  for (let i = 1; i * hz < Math.min(5000, (bins.length - 1) * binHz); i++) {
    const center = Math.round((i * hz) / binHz);
    let sum = 0;
    for (let j = center - radius; j <= center + radius; j++)
      sum += bins[j] ?? 0;
    levels.push(sum);
  }
  const smooth = levels.map(
    (p, i) => p * 2 + (levels[i - 1] ?? 0) + (levels[i + 1] ?? 0),
  );
  const peaks: number[] = [];
  for (let i = 1; i < smooth.length - 1; i++) {
    const p = smooth[i]!;
    if (
      p > 1e-4 &&
      p > smooth[i - 1]! &&
      p >= smooth[i + 1]! &&
      Math.min(levels[i - 1]!, levels[i + 1]!) > p * 0.01
    )
      peaks.push(round((i + 1) * hz));
  }
  return peaks.slice(0, 4);
}

export function spectralAnalyzer(pcm: Float64Array[], rate: number) {
  const binHz = rate / (2 * (SPECTRUM_BIN_COUNT - 1));
  const radius = Math.round(rate * 0.02);
  const count = Math.min(SPECTRUM_BIN_COUNT, 1 + Math.floor(8000 / binHz));
  const cpp = cepstrum(binHz);
  let previous: Float64Array | undefined;
  const edges = [0, 500, 2000, 4000, Math.min(8000, rate / 2)].filter(
    (v, i, a) => v <= rate / 2 && a.indexOf(v) === i,
  );
  const settings = {
    windowMs: (2 * radius * 1000) / rate,
    binHz,
    bandEdgesHz: edges,
    window: "centered, clipped edges, periodic Hann power average, 4096 FFT",
    cpp: "F0-guided real cepstral peak above linear dB trend, 0–4 kHz",
    spectralTilt: "log power regression, 250–4000 Hz",
    spectralFlux: "positive L2 change in normalized amplitudes through 8 kHz",
    formantCandidates:
      "harmonic envelope peak candidates, resolution approximately F0",
    formants: structuredClone(formantSettings),
  };
  function measure(ms: number, hz: number | null, active: boolean) {
    const center = Math.round((ms * rate) / 1000);
    const left = Math.max(0, center - radius),
      right = Math.min(pcm[0]!.length, center + radius);
    const invalid = {
      bandDbfs: edges.slice(1).map(() => null as number | null),
      cppDb: null,
      spectralTiltDbPerOctave: null,
      spectralFlux: null,
      h1MinusH2Db: null,
      formantCandidatesHz: null,
      spectralFlatness: null,
    };
    if (!active || right - left < 0.01 * rate) {
      previous = undefined;
      return invalid;
    }
    const clip = pcm.map((c) => c.subarray(left, right));
    const { spectrum } = analyzeSpectrum(clip, rate, {
      offset: 0,
      limit: count,
    }) as { spectrum: { dbfs: (number | null)[] } };
    const bins = Float64Array.from(spectrum.dbfs, (v) =>
      v === null ? 0 : 10 ** (v / 10),
    );
    const bands = new Array<number>(edges.length - 1).fill(0);
    let total = 0,
      band = 0,
      x = 0,
      y = 0,
      xy = 0,
      xx = 0,
      n = 0,
      flat = 0,
      power = 0,
      flux = 0;
    for (let i = 1; i < count; i++) {
      const freq = i * binHz;
      if (freq >= edges[band + 1]! && band < bands.length - 1) band++;
      bands[band] = bands[band]! + bins[i]!;
      total += bins[i]!;
    }
    if (!(total > 0)) {
      previous = undefined;
      return invalid;
    }
    bins[0] = 0;
    for (let i = 1; i < count; i++) {
      const freq = i * binHz,
        p = bins[i]! / total;
      bins[i] = p;
      if (previous)
        flux += Math.max(0, Math.sqrt(p) - Math.sqrt(previous[i]!)) ** 2;
      if (freq < 250 || freq > 4000) continue;
      const a = Math.log2(freq),
        b = Math.log(Math.max(1e-12, p));
      x += a;
      y += b;
      xy += a * b;
      xx += a * a;
      n++;
      flat += b;
      power += p;
    }
    const harmonic = (h: number) => {
      if (!hz) return 0;
      let sum = 0;
      const width = Math.min(hz * 0.4, Math.max(50, binHz));
      for (
        let k = Math.ceil((h * hz - width) / binHz);
        k * binHz <= h * hz + width;
        k++
      )
        sum += bins[k] ?? 0;
      return sum;
    };
    const h1 = harmonic(1),
      h2 = harmonic(2);
    const spectralFlux = previous ? round(Math.sqrt(flux)) : null;
    previous = bins;
    return {
      bandDbfs: bands.map((p) => (p > 0 ? round(10 * Math.log10(p)) : null)),
      cppDb: cpp(bins, hz),
      spectralTiltDbPerOctave: round(
        ((10 / Math.LN10) * (xy - (x * y) / n)) / (xx - (x * x) / n),
      ),
      spectralFlux,
      spectralFlatness:
        power > 0 ? round(Math.min(1, (Math.exp(flat / n) * n) / power)) : null,
      h1MinusH2Db:
        hz && hz * (right - left) >= 4 * rate && Math.min(h1, h2) > 1e-6
          ? round(10 * Math.log10(h1 / h2))
          : null,
      formantCandidatesHz:
        hz && hz <= 400 && hz * (right - left) >= 4 * rate
          ? resonances(bins, binHz, hz)
          : null,
    };
  }
  return { measure, settings };
}
