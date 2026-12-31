import { BridgeError } from "../errors.js";
import { prepareAlignments } from "./alignment.js";
import { integratedLufs } from "./loudness.js";
import { trackVocalPitch } from "./pitch.js";
import { analyzeSpectrum } from "./spectrum.js";
import { pitchDefaults } from "./voice-types.js";
import type { WaveWindow } from "./wave.js";

export const MAX_LAYER_WINDOWS = 12;
export interface LayerWindow {
  startSeconds: number;
  endSeconds: number;
  label?: string | undefined;
  phoneme?: string | undefined;
}

const TILE_MS = 50;
const HOP_MS = 10;
const BAND_EDGES = [0, 250, 500, 1000, 2000, 4000, 8000, 16000];
const upperEdges = BAND_EDGES.slice(1);
const round = (x: number) => Math.round(x * 1000) / 1000;
const db = (x: number) => (x > 0 ? round(10 * Math.log10(x)) : null);
const diff = (a: number | null, b: number | null) =>
  a === null || b === null ? null : round(b - a);

export const windowMeasurement = {
  boundaries:
    "Caller supplied, inclusive start and exclusive end, rounded per file to nearest frame.",
  bandEdgesHz: BAND_EDGES,
  spectrum:
    "Mean channel power, 4096-point Hann FFT. Only complete bands. Null dB indicates zero power or insufficient bandwidth.",
  tileMs: TILE_MS,
  bandToFullDeltaDb:
    "Band level change minus window RMS change. A uniform gain change yields zero.",
  onset:
    "First tile of the labeled window, including a final remainder under 10 ms. Boundaries and intelligibility require review.",
  masking:
    "Fraction of active lead band energy overlapped by the lesser of the two powers per tile. Both must exceed the layer gates. Only separate competing stems qualify.",
  stereo:
    "Mid=(L+R)/2, side=(L-R)/2, normalized zero-lag L/R product. Positive fold loss relative to mean channel power. Complete cancellation is flagged separately.",
  timing:
    "Layer minus reference. First activity uses 10 ms bins. Lag is a voiced contour estimate within ±250 ms, never a correction or proof of export delay.",
  pitch:
    "Median simultaneous F0 difference, 10 ms hop, at least three voiced pairs. Stereo conflicts suppress pitch and lag. Layered or mixed estimates require review.",
  loudness:
    "Integrated LUFS uses complete 400 ms blocks within the window. Ungated shortTermLufs uses 3 s ending at the window end within the selection, otherwise null.",
  pairedDoubles:
    "Treat separate mono doubleLeft and doubleRight as L/R only when sample clocks match. No resampling or gain adjustment.",
};

export function validateLayerWindows(
  windows: LayerWindow[],
  start: number,
  end: number,
) {
  if (!windows.length || windows.length > MAX_LAYER_WINDOWS)
    throw new BridgeError("Invalid layer window count.", "INVALID_ARGUMENT");
  let duration = 0;
  for (const w of windows) {
    if (
      !(
        w.startSeconds >= start &&
        w.endSeconds <= end &&
        w.endSeconds - w.startSeconds >= 0.01 - 1e-10
      )
    )
      throw new BridgeError(
        "Layer windows must span at least 10 ms within the selection.",
        "INVALID_AUDIO_WINDOW",
      );
    duration += w.endSeconds - w.startSeconds;
  }
  if (duration > 30 + 1e-9)
    throw new BridgeError(
      "Layer windows exceed 30 seconds combined.",
      "INVALID_AUDIO_WINDOW",
    );
}

function stereoEnergy(left: Float64Array, right?: Float64Array) {
  if (!right) return null;
  let ll = 0,
    rr = 0,
    lr = 0,
    mid = 0,
    side = 0;
  for (let i = 0; i < left.length; i++) {
    const l = left[i]!,
      r = right[i]!;
    ll += l * l;
    rr += r * r;
    lr += l * r;
    mid += ((l + r) / 2) ** 2;
    side += ((l - r) / 2) ** 2;
  }
  return {
    midDbfs: db(mid / left.length),
    sideDbfs: db(side / left.length),
    phaseCorrelation: ll && rr ? round(lr / Math.sqrt(ll * rr)) : null,
    foldLossDb: mid ? db(1 + side / mid) : null,
    completeCancellation: mid === 0 && side > 0,
  };
}

// Preserve float WAV headroom without clipping or changing relative levels.
// analyzeSpectrum expects normalized PCM and reports channel-mean band dBFS.
function bandPowers(pcm: Float64Array[], rate: number, peak: number) {
  const scale = Math.max(1, peak);
  const normalized =
    scale === 1 ? pcm : pcm.map((c) => c.map((x) => x / scale));
  const fft = analyzeSpectrum(normalized, rate) as {
    bandEdgesHz: number[];
    bandDbfs: (number | null)[];
  };
  const powers = upperEdges.map(() => 0);
  for (const [i, level] of fft.bandDbfs.entries()) {
    if (level === null) continue;
    const band = upperEdges.findIndex(
      (edge) => fft.bandEdgesHz[i + 1]! <= edge,
    );
    if (band >= 0)
      powers[band] = powers[band]! + scale ** 2 * 10 ** (level / 10);
  }
  return powers;
}

export function measureLayerWindow(
  wave: WaveWindow,
  origin: number,
  window: LayerWindow,
  gate: number,
  role: string,
  shortTermLufs: number | null,
) {
  const { sampleRate: rate, startFrame, pcm } = wave;
  const frame = (t: number) => Math.round((t - origin) * rate);
  const start = frame(window.startSeconds),
    end = frame(window.endSeconds);
  const frames = end - start;
  const clip = pcm.map((c) => c.subarray(start - startFrame, end - startFrame));
  const duration = window.endSeconds - window.startSeconds;
  const localStart = window.startSeconds - origin;
  const boundary = (ms: number) =>
    Math.min(frames, Math.round((localStart + ms / 1000) * rate) - start);
  let peak = 0,
    sum = 0,
    first = -1;
  for (let i = 0, from = 0; from < frames; i++) {
    const to = boundary((i + 1) * HOP_MS);
    let energy = 0;
    for (const c of clip) {
      for (let j = from; j < to; j++) {
        const x = c[j]!;
        energy += x * x;
        peak = Math.max(peak, Math.abs(x));
      }
    }
    if (first < 0 && energy >= gate * (to - from) * clip.length) first = i;
    sum += energy;
    from = to;
  }

  const tiles = [];
  const power = upperEdges.map(() => 0);
  // Shared tile boundaries prevent a pair of disjoint bursts from counting
  // as a whole-window overlap. Merge a sub-10 ms remainder into the last tile.
  for (let ms = 0, from = 0; from < frames; ms += TILE_MS) {
    const last = duration * 1000 < ms + TILE_MS + HOP_MS - 1e-7;
    const to = last ? frames : boundary(ms + TILE_MS);
    const bands = bandPowers(
      clip.map((c) => c.subarray(from, to)),
      rate,
      peak,
    );
    const weight = (to - from) / frames;
    tiles.push({ bands, weight });
    for (let i = 0; i < bands.length; i++)
      power[i] = power[i]! + bands[i]! * weight;
    from = to;
  }
  const vocal = role !== "accompaniment" && role !== "effects";
  const pitch =
    vocal && first >= 0
      ? trackVocalPitch(clip, rate, { ...pitchDefaults, hopMs: HOP_MS })
      : [];
  const stereoPitchConflict = pitch.some((f) => f.stereoPitchConflict);
  const levels = (bands: number[]) =>
    bands.map((p, i) => (upperEdges[i]! <= rate / 2 ? db(p) : null));
  return {
    tiles,
    gate,
    pitch,
    rate,
    monoDouble:
      (role === "doubleLeft" || role === "doubleRight") && clip.length === 1
        ? { samples: clip[0]!, time: origin + start / rate }
        : null,
    summary: {
      startFrame: start,
      endFrameExclusive: end,
      peakDbfs: db(peak ** 2),
      rmsDbfs: db(sum / (frames * clip.length)),
      shortTermLufs,
      loudnessLufs: integratedLufs(clip, rate),
      stereo: stereoEnergy(clip[0]!, clip[1]),
      bandDbfs: levels(power),
      onsetBandDbfs: levels(tiles[0]!.bands),
      firstActiveSeconds:
        first > 0 ? window.startSeconds + (first * HOP_MS) / 1000 : null,
      activeAtStart: first === 0,
      voicedFrames: pitch.filter((f) => f.f0Hz !== null).length,
      stereoPitchConflict,
    },
  };
}

type Measurement = ReturnType<typeof measureLayerWindow>;

export function pairedDoubles(left?: Measurement, right?: Measurement) {
  const l = left?.monoDouble,
    r = right?.monoDouble;
  if (
    !l ||
    !r ||
    left.rate !== right.rate ||
    l.samples.length !== r.samples.length ||
    Math.abs(l.time - r.time) * left.rate > 1e-5
  )
    return null;
  return stereoEnergy(l.samples, r.samples);
}

export function compareLayerWindow(
  a: Measurement,
  b: Measurement,
  competitor: boolean,
) {
  const x = a.summary,
    y = b.summary;
  const onset = diff(x.firstActiveSeconds, y.firstActiveSeconds);
  const rmsDelta = diff(x.rmsDbfs, y.rmsDbfs);
  const bandDeltaDb = x.bandDbfs.map((v, i) => diff(v, y.bandDbfs[i]!));
  const usable =
    !x.stereoPitchConflict &&
    !y.stereoPitchConflict &&
    x.voicedFrames >= 3 &&
    y.voicedFrames >= 3;
  const align = usable
    ? prepareAlignments(a.pitch, b.pitch, {
        alignment: "timeline",
        hopMs: HOP_MS,
        maxShiftSeconds: 0.25,
      })
    : null;
  const timeline = align?.("timeline").summary;
  const lag =
    !x.activeAtStart && !y.activeAtStart
      ? align?.("lag").summary.lagSeconds
      : null;
  return {
    firstActiveDeltaMs: onset === null ? null : Math.round(onset * 1000),
    estimatedLagMs: lag != null ? Math.round(lag * 1000) : null,
    pitchOffsetCents:
      timeline?.pitchOffsetCents == null
        ? null
        : round(timeline.pitchOffsetCents),
    pitchPairCount: timeline?.pitchPairCount ?? 0,
    bandDeltaDb,
    bandToFullDeltaDb: bandDeltaDb.map((delta) => diff(rmsDelta, delta)),
    onsetBandDeltaDb: x.onsetBandDbfs.map((v, i) =>
      diff(v, y.onsetBandDbfs[i]!),
    ),
    maskingFraction: !competitor
      ? null
      : upperEdges.map((_, i) => {
          if (upperEdges[i]! > Math.min(a.rate, b.rate) / 2) return null;
          let lead = 0,
            shared = 0;
          for (const [j, tile] of a.tiles.entries()) {
            const p = tile.bands[i]!,
              q = b.tiles[j]!.bands[i]!;
            if (p < a.gate) continue;
            lead += p * tile.weight;
            if (q >= b.gate) shared += Math.min(p, q) * tile.weight;
          }
          return lead ? round(shared / lead) : null;
        }),
  };
}
