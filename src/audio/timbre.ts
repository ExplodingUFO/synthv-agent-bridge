import { pitchDefaults, pitchLimits, type VocalFrame } from "./voice-types.js";

// Upper harmonic in each band. Resolve individual low harmonics, then
// progressively pool them (roughly thirds of an octave) to smooth the envelope.
const bandEnds = [
  1, 2, 3, 4, 5, 6, 8, 10, 13, 16, 20, 25, 32, 40, 50, 64, 80, 100, 128, 160,
  200,
];
const relativeFloor = 1e-5;
// Keep at least 50% overlap even for the shorter Hann windows.
const windowMs = 40;
export const maxTimbreHopMs = windowMs / 2;

export interface TimbreWindow {
  timeSeconds: number;
  f0Hz: number;
  bands: number[];
}

// The clip spectrum API aggregates long, fixed-size snapshots. Here each
// short window size has reusable FFT scratch confined to one clip.
function analyzer(pcm: readonly Float64Array[], rate: number, seconds: number) {
  const length = Math.round(rate * seconds);
  const size = 2 ** Math.ceil(Math.log2(length));
  const binHz = rate / size;
  const reversed = new Uint16Array(size);
  const taper = new Float64Array(length);
  const cos = new Float64Array(size / 2);
  const sin = new Float64Array(size / 2);
  const real = new Float64Array(size);
  const imag = new Float64Array(size);
  for (let i = 0; i < size; i++) {
    reversed[i] = (reversed[i >> 1]! >> 1) | ((i & 1) * (size / 2));
    if (i < length) taper[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / length);
    if (i < size / 2) {
      cos[i] = Math.cos((2 * Math.PI * i) / size);
      sin[i] = -Math.sin((2 * Math.PI * i) / size);
    }
  }

  function transform() {
    for (let width = 2; width <= size; width *= 2) {
      const stride = size / width;
      for (let base = 0; base < size; base += width) {
        for (let i = base, k = 0; i < base + width / 2; i++, k += stride) {
          const j = i + width / 2;
          const re = cos[k]! * real[j]! - sin[k]! * imag[j]!;
          const im = sin[k]! * real[j]! + cos[k]! * imag[j]!;
          real[j] = real[i]! - re;
          imag[j] = imag[i]! - im;
          real[i] = real[i]! + re;
          imag[i] = imag[i]! + im;
        }
      }
    }
  }

  return (time: number, hz: number) => {
    const last = pcm[0]!.length - length;
    if (last < 0) return null;
    const start = Math.max(
      0,
      Math.min(last, Math.round(time * rate - length / 2)),
    );
    const lag = rate / hz;
    const whole = Math.floor(lag);
    const fraction = lag - whole;
    let energy = 0,
      taperedPower = 0,
      dot = 0,
      power = 0;
    real.fill(0);
    imag.fill(0);
    for (const [ch, signal] of pcm.entries()) {
      const buffer = ch === 0 ? real : imag;
      let mean = 0;
      for (let i = start; i < start + length; i++) mean += signal[i]!;
      mean /= length;
      for (let i = 0; i < length; i++) {
        const x = signal[start + i]! - mean;
        energy += x * x;
        const tapered = x * taper[i]!;
        buffer[reversed[i]!] = tapered;
        taperedPower += tapered * tapered;
        // Verify the proposed period on this exact window across both
        // channels. Pitch tracking alone may have found just one clean side.
        if (i > whole) {
          const j = start + i - whole;
          const y =
            signal[j]! + fraction * (signal[j - 1]! - signal[j]!) - mean;
          dot += x * y;
          power += x * x + y * y;
        }
      }
    }
    if (
      !Number.isFinite(energy) ||
      !(energy > length * pcm.length * 10 ** (pitchDefaults.gateDbfs / 10)) ||
      !(2 * dot >= pitchDefaults.minConfidence * power)
    )
      return null;

    transform();
    // Fold both signs of L+iR to sum channel powers without phase cancellation.
    // Integrate complete bands only. Small F0 changes move the boundaries with
    // the harmonics rather than pushing a partial into an unrelated band.
    const bands: number[] = [];
    let k = Math.ceil((0.5 * hz) / binHz);
    for (const end of bandEnds) {
      const edge = (end + 0.5) * hz;
      if (edge > Math.min(rate / 2, 10000)) break;
      let sum = 0;
      for (; k * binHz < edge; k++) {
        sum +=
          real[k]! ** 2 +
          imag[k]! ** 2 +
          real[size - k]! ** 2 +
          imag[size - k]! ** 2;
      }
      // Parseval normalization lets the comparison detect a shared band
      // containing only leakage, even when the clip rates differ.
      bands.push(sum / (size * taperedPower));
    }
    return bands;
  };
}

/** Internal features of one dry clip. Retains no PCM, paths or input frames. */
export function profileTimbre(
  pcm: readonly Float64Array[],
  sampleRate: number,
  frames: readonly VocalFrame[],
  hopMs: number,
) {
  const length = pcm[0]?.length ?? 0;
  if (
    !Number.isInteger(sampleRate) ||
    sampleRate < pitchLimits.minSampleRate ||
    sampleRate > pitchLimits.maxSampleRate ||
    !(hopMs >= pitchLimits.minHopMs && hopMs <= pitchLimits.maxHopMs) ||
    !pcm.length ||
    pcm.length > 2 ||
    length > 30 * sampleRate ||
    pcm.some((channel) => channel.length !== length)
  )
    throw new RangeError("Invalid timbre PCM or hop");
  const normal = analyzer(pcm, sampleRate, windowMs / 1000);
  let low: typeof normal | undefined;
  const windows: TimbreWindow[] = [];
  const durationSeconds = length / sampleRate;
  let previous = -Infinity;
  let sparse = hopMs > maxTimbreHopMs;
  for (const frame of frames) {
    const { timeSeconds, f0Hz, confidence, rmsDbfs } = frame;
    if (
      !(
        timeSeconds >= 0 &&
        timeSeconds < durationSeconds &&
        timeSeconds - previous >= hopMs / 1000 - 1e-9
      )
    )
      throw new RangeError(
        "Expected clip-relative frame times at the declared hop",
      );
    // Check the input clock before filtering out unvoiced observations.
    if (previous >= 0 && timeSeconds - previous > maxTimbreHopMs / 1000 + 1e-9)
      sparse = true;
    previous = timeSeconds;
    if (
      frame.stereoPitchConflict ||
      f0Hz === null ||
      !(f0Hz >= pitchLimits.minHz && f0Hz <= pitchLimits.maxHz) ||
      !(confidence >= pitchDefaults.minConfidence && confidence <= 1) ||
      rmsDbfs === null ||
      !Number.isFinite(rmsDbfs)
    )
      continue;
    // Four periods put the first Hann null within half a harmonic of
    // its peak. Shorter windows bias low voices differently across rates.
    const measure =
      f0Hz < 100 ? (low ??= analyzer(pcm, sampleRate, 0.08)) : normal;
    const bands = measure(timeSeconds, f0Hz);
    if (bands) windows.push({ timeSeconds, f0Hz, bands });
  }
  return { durationSeconds, hopMs, windows, sparse };
}

function distance(a: number[], b: number[]) {
  const count = Math.min(a.length, b.length);
  let left = 0,
    right = 0;
  for (let i = 0; i < count; i++) {
    left += a[i]!;
    right += b[i]!;
  }
  if (!(left > relativeFloor && right > relativeFloor)) return null;
  let squared = 0,
    weight = 0;
  for (let i = 0; i < count; i++) {
    // Normalize only over common bandwidth. A relative -50 dB power floor
    // and amplitude weighting limit the leverage of near-empty bands.
    const p = a[i]! / left;
    const q = b[i]! / right;
    const db = 10 * Math.log10((p + relativeFloor) / (q + relativeFloor));
    const w = Math.sqrt(p + q);
    squared += w * db * db;
    weight += w;
  }
  return Math.sqrt(squared / weight);
}

/**
 * Compare two renders of the same singer and phrase, starting at the same
 * position. No singer/lyric identification, time warping or artistic limit.
 * Coverage credits each comparable pair with at most 20 ms on the longer
 * clip's timeline, rounded up to whole slots at the coarser hop. Unvoiced
 * and rejected positions stay in the denominator.
 */
export function compareTimbre(
  baseline: ReturnType<typeof profileTimbre>,
  candidate: ReturnType<typeof profileTimbre>,
) {
  const a = baseline.windows;
  const b = candidate.windows;
  const hop = Math.max(baseline.hopMs, candidate.hopMs);
  const tolerance =
    Math.min(baseline.hopMs, candidate.hopMs, maxTimbreHopMs) / 2000 + 1e-9;
  const duration = Math.max(
    baseline.durationSeconds,
    candidate.durationSeconds,
  );
  const slots = Math.ceil((duration * 1000) / hop - 1e-9);
  const distances: number[] = [];
  let paired = 0,
    pitchMismatches = 0,
    lastMatch = 0,
    longestGap = 0,
    i = 0,
    j = 0;
  while (i < a.length && j < b.length) {
    const x = a[i]!,
      y = b[j]!;
    const delta = x.timeSeconds - y.timeSeconds;
    if (delta < -tolerance) {
      i++;
      continue;
    }
    if (delta > tolerance) {
      j++;
      continue;
    }
    i++;
    j++;
    paired++;
    // Beyond half a semitone even a clean pair can be a different note.
    if (Math.abs(1200 * Math.log2(x.f0Hz / y.f0Hz)) > 50) {
      pitchMismatches++;
      continue;
    }
    const db = distance(x.bands, y.bands);
    if (db === null) continue;
    distances.push(db);
    // Count unmatched *voiced baseline* frames, including gaps at the ends.
    // A short dropout can disappear from both the RMS and the percentile.
    longestGap = Math.max(longestGap, i - 1 - lastMatch);
    lastMatch = i;
  }
  longestGap = Math.max(longestGap, a.length - lastMatch);

  const matchedFrames = distances.length;
  const coveredMs = matchedFrames * Math.min(hop, maxTimbreHopMs);
  const coverage = slots ? Math.min(1, coveredMs / (slots * hop)) : 0;
  const reasons: string[] = [];
  // Evidence requirements only. No decision here depends on the size of a
  // measured timbre change. Do not expose subset scores as budget evidence.
  if (baseline.sparse || candidate.sparse) reasons.push("sparseSampling");
  if (
    Math.abs(baseline.durationSeconds - candidate.durationSeconds) * 1000 >
    hop
  )
    reasons.push("durationMismatch");
  if (!a.length || !b.length) reasons.push("insufficientVoicing");
  else if (
    paired * hop <
    0.75 * Math.max(a.length * baseline.hopMs, b.length * candidate.hopMs)
  )
    reasons.push("voicingMismatch");
  if (pitchMismatches > 0.2 * paired) reasons.push("pitchMismatch");
  if (matchedFrames && longestGap * baseline.hopMs > Math.max(100, 2 * hop))
    reasons.push("missingBaselineSection");
  if (matchedFrames < 5 || coveredMs < 100 || coverage < 0.25)
    reasons.push("lowCoverage");

  const reliable = reasons.length === 0;
  distances.sort((x, y) => x - y);
  const p = 0.9 * (matchedFrames - 1);
  const lo = Math.floor(p);
  return {
    distanceDb: reliable
      ? Math.sqrt(
          distances.reduce((sum, db) => sum + db * db, 0) / matchedFrames,
        )
      : null,
    p90Db: reliable
      ? distances[lo]! + (distances[Math.ceil(p)]! - distances[lo]!) * (p - lo)
      : null,
    coverage,
    matchedFrames,
    reliable,
    reasons,
  };
}
