const SIZE = 4096;
const HOP = SIZE / 4;
const HALF = SIZE / 2;
export const SPECTRUM_BIN_COUNT = HALF + 1;
const MAX_SNAPSHOTS = 8;

const reversed = new Uint16Array(SIZE);
const hann = new Float64Array(SIZE);
const cosine = new Float64Array(HALF);
const sine = new Float64Array(HALF);
for (let i = 0; i < SIZE; i++) {
  reversed[i] = (reversed[i >> 1]! >> 1) | ((i & 1) * HALF);
  const angle = (2 * Math.PI * i) / SIZE;
  hann[i] = (1 - Math.cos(angle)) / 2;
  if (i < HALF) {
    cosine[i] = Math.cos(angle);
    sine[i] = -Math.sin(angle);
  }
}

// In-place radix-2 FFT. The window loader writes in bit-reversed order.
function fft(real: Float64Array, imag: Float64Array): void {
  for (let width = 2; width <= SIZE; width *= 2) {
    const stride = SIZE / width;
    for (let base = 0; base < SIZE; base += width) {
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

function measure(pcm: readonly Float64Array[], start: number, end: number) {
  let peak = 0;
  for (const channel of pcm) {
    for (let i = start; i < end; i++) {
      const value = Math.abs(channel[i]!);
      if (!Number.isFinite(value) || value > 1) {
        throw new RangeError("PCM samples must be finite and in [-1, 1].");
      }
      peak = Math.max(peak, value);
    }
  }

  // Work relative to peak so even very quiet samples survive squaring.
  const power = new Float64Array(SPECTRUM_BIN_COUNT);
  if (peak === 0) return { peak, power, meanSquare: 0 };
  const count = end - start;
  const divisor = count * pcm.length;
  let sumSquares = 0;
  const means = pcm.map((channel) => {
    let sum = 0;
    for (let i = start; i < end; i++) {
      const sample = channel[i]! / peak;
      sum += sample;
      sumSquares += sample * sample;
    }
    return sum / count;
  });

  const left = pcm[0]!;
  const right = pcm[1];
  const real = new Float64Array(SIZE);
  const imag = new Float64Array(SIZE);
  // Include partial windows on both sides. With 75% overlap the four
  // squared periodic Hann weights at every sample sum to exactly 3/2.
  for (let offset = start - 3 * HOP; offset < end; offset += HOP) {
    real.fill(0);
    imag.fill(0);
    for (
      let i = Math.max(start, offset);
      i < Math.min(end, offset + SIZE);
      i++
    ) {
      const j = i - offset;
      const slot = reversed[j]!;
      real[slot] = hann[j]! * (left[i]! / peak - means[0]!);
      if (right) imag[slot] = hann[j]! * (right[i]! / peak - means[1]!);
    }
    fft(real, imag);
    // Pack L + iR into one FFT. Folding both signs of each frequency
    // cancels the cross terms, leaving the sum of the two channel powers.
    for (let k = 0; k < SIZE; k++) {
      const bin = Math.min(k, SIZE - k);
      power[bin] = power[bin]! + real[k]! ** 2 + imag[k]! ** 2;
    }
  }
  // Parseval normalization gives mean-square power per one-sided bin.
  // Keep the channel means at DC instead of spreading them with the window.
  for (let k = 0; k <= HALF; k++) power[k] = power[k]! / (SIZE * 1.5 * divisor);
  for (const mean of means) power[0] = power[0]! + mean ** 2 / pcm.length;
  return { peak, power, meanSquare: sumSquares / divisor };
}

function round(value: number): number {
  const rounded = Math.round(value * 1000) / 1000;
  return rounded === 0 ? 0 : rounded; // Normalize negative zero for JSON.
}

function dominantFrequencies(
  power: Float64Array,
  binHz: number,
  frames: number,
) {
  // Compare two-sided bin heights so DC and Nyquist are on the same
  // scale as the interior. Reflect past Nyquist for the upper shoulder.
  function height(index: number) {
    const k = Math.min(index, SIZE - index);
    return k === 0 || k === HALF ? 2 * power[k]! : power[k]!;
  }

  const peaks: number[] = [];
  // Short, zero-padded clips have wider lobes. Require two cycles and
  // at least 3 dB over the mean of the two shoulders to reject flat spectra.
  const radius = Math.max(2, Math.round(SIZE / frames));
  let highest = 0;
  for (let k = 1; k <= HALF; k++) {
    const center = height(k);
    highest = Math.max(highest, center);
    if (
      k * frames < 2 * SIZE ||
      center <= height(k - 1) ||
      center < height(k + 1)
    ) {
      continue;
    }
    if (center > height(Math.max(0, k - radius)) + height(k + radius))
      peaks.push(k);
  }

  // Discard sidelobes below -30 dB, then interpolate maxima in log power.
  return peaks
    .filter((k) => height(k) >= highest * 0.001)
    .sort((a, b) => height(b) - height(a))
    .slice(0, 5)
    .map((k) => {
      let offset = 0;
      if (k > 1 && k < HALF && height(k - 1) > 0 && height(k + 1) > 0) {
        const a = Math.log(height(k - 1));
        const b = Math.log(height(k));
        const c = Math.log(height(k + 1));
        const curvature = a - 2 * b + c;
        if (curvature < 0) offset = (a - c) / (2 * curvature);
      }
      return round((k + offset) * binHz);
    });
}

function summarize(
  { peak, meanSquare, power }: ReturnType<typeof measure>,
  frames: number,
  sampleRate: number,
  edges: number[],
  bins?: { offset: number; limit: number },
) {
  const binHz = sampleRate / SIZE;
  const bands = new Array<number>(edges.length - 1).fill(0);
  let moment = 0;
  let band = 0;
  for (let k = 0; k <= HALF; k++) {
    const hz = k * binHz;
    while (band + 1 < bands.length && hz >= edges[band + 1]!) band++;
    bands[band] = bands[band]! + power[k]!;
    moment += power[k]! * hz;
  }
  const peakDb = peak === 0 ? null : 20 * Math.log10(peak);
  const dbfs = (value: number) =>
    peakDb === null || value === 0
      ? null
      : round(peakDb + 10 * Math.log10(value));
  return {
    ...(bins
      ? {
          spectrum: {
            offset: bins.offset,
            totalBins: power.length,
            firstHz: bins.offset * binHz,
            stepHz: binHz,
            nextOffset:
              bins.offset + bins.limit < power.length
                ? bins.offset + bins.limit
                : null,
            dbfs: Array.from(
              power.subarray(bins.offset, bins.offset + bins.limit),
              dbfs,
            ),
          },
        }
      : {}),
    silent: peak === 0,
    peakDbfs: dbfs(1),
    rmsDbfs: dbfs(meanSquare),
    bandDbfs: bands.map(dbfs),
    centroidHz: peak === 0 ? null : round(moment / meanSquare),
    dominantFrequenciesHz:
      peak === 0 ? [] : dominantFrequencies(power, binHz, frames),
  };
}

/**
 * Contiguous clip-relative snapshots, each analyzed independently, then
 * combined in linear power. Zero power is represented by null in dBFS.
 * Band edges are lower-inclusive, with Nyquist included in the final band.
 */
export function analyzeSpectrum(
  pcm: readonly Float64Array[],
  sampleRate: number,
  bins?: { offset: number; limit: number },
): Record<string, unknown> {
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0) {
    throw new RangeError("Expected a positive integer sample rate.");
  }
  if (!Array.isArray(pcm) || (pcm.length !== 1 && pcm.length !== 2)) {
    throw new RangeError("Expected mono or stereo PCM.");
  }
  const frames = pcm[0]?.length;
  if (!frames || frames > 2_000_000 || frames / sampleRate > 30) {
    throw new RangeError(
      "Expected 1 to 2,000,000 frames and at most 30 seconds.",
    );
  }
  for (const channel of pcm) {
    if (!(channel instanceof Float64Array) || channel.length !== frames) {
      throw new RangeError("Expected equal-length Float64Array channels.");
    }
  }

  const nyquist = sampleRate / 2;
  const bandEdgesHz = [
    0, 62.5, 125, 250, 500, 1000, 2000, 4000, 8000, 16000,
  ].filter((edge) => edge < nyquist);
  bandEdgesHz.push(nyquist);
  // Keep at least four FFT lengths per snapshot when splitting a clip.
  const count = Math.min(
    MAX_SNAPSHOTS,
    Math.max(1, Math.floor(frames / (4 * SIZE))),
  );
  const segments = Array.from({ length: count }, (_, index) => {
    const startFrame = Math.floor((index * frames) / count);
    const endFrameExclusive = Math.floor(((index + 1) * frames) / count);
    return {
      startFrame,
      endFrameExclusive,
      ...measure(pcm, startFrame, endFrameExclusive),
    };
  });

  const peak = Math.max(...segments.map((segment) => segment.peak));
  const power = new Float64Array(SPECTRUM_BIN_COUNT);
  let meanSquare = 0;
  const snapshots = segments.map((segment) => {
    const { startFrame, endFrameExclusive } = segment;
    const length = endFrameExclusive - startFrame;
    // Rescale local mean squares to the clip peak before duration weighting.
    const weight =
      peak === 0 ? 0 : (length / frames) * (segment.peak / peak) ** 2;
    meanSquare += weight * segment.meanSquare;
    for (let k = 0; k <= HALF; k++)
      power[k] = power[k]! + weight * segment.power[k]!;
    return {
      startFrame,
      endFrameExclusive,
      startSeconds: startFrame / sampleRate,
      endSeconds: endFrameExclusive / sampleRate,
      ...summarize(segment, length, sampleRate, bandEdgesHz),
    };
  });

  return {
    sampleRate,
    channels: pcm.length,
    frames,
    durationSeconds: frames / sampleRate,
    fft: {
      size: SIZE,
      binHz: sampleRate / SIZE,
      hopFrames: HOP,
      window: "periodicHann",
      edgePadding: "zero",
      centroidWeighting: "power",
      channelAggregation: "meanPower",
      normalization: "oneSidedMeanSquare",
    },
    timeOrigin: "clipStart",
    bandEdgesHz,
    ...summarize(
      { peak, power, meanSquare },
      frames,
      sampleRate,
      bandEdgesHz,
      bins,
    ),
    snapshots,
  };
}
