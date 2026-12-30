import { BridgeError } from "../errors.js";
import { readMappedWave, type readWaveWindow } from "./wave.js";
import type { profileTimbre } from "./timbre.js";
import { trackVocalPitch } from "./pitch.js";
import { measureModulation } from "./modulation.js";
import {
  pitchLimits,
  type PitchOptions,
  type VocalFrame,
} from "./voice-types.js";

export interface VocalClip {
  filePath: string;
  expectedFileFingerprint?: string | undefined;
  fileStartSeconds: number;
  startSeconds: number;
  endSeconds: number;
}

export interface AnalysisOptions extends PitchOptions {
  modulation: { minHz: number; maxHz: number };
}

function quantile(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) return null;
  const index = (sorted.length - 1) * q;
  const lo = Math.floor(index);
  return sorted[lo]! + (sorted[Math.ceil(index)]! - sorted[lo]!) * (index - lo);
}

function summarizeFrames(
  frames: readonly VocalFrame[],
  options: AnalysisOptions,
) {
  const voiced = frames.filter((frame) => frame.f0Hz !== null);
  const sorted = voiced.map((frame) => frame.f0Hz!).sort((a, b) => a - b);
  const levels = voiced
    .flatMap((frame) => frame.rmsDbfs ?? [])
    .sort((a, b) => a - b);
  const low = quantile(sorted, 0.1),
    high = quantile(sorted, 0.9);
  const soft = quantile(levels, 0.1),
    loud = quantile(levels, 0.9);
  return {
    frameCount: frames.length,
    voicedFrames: voiced.length,
    voicedRatio: voiced.length / frames.length,
    firstVoicedSeconds: voiced[0]?.timeSeconds ?? null,
    lastVoicedSeconds: voiced.at(-1)?.timeSeconds ?? null,
    medianF0Hz: quantile(sorted, 0.5),
    pitchP10Hz: low,
    pitchP90Hz: high,
    pitchSpanCents: low && high ? 1200 * Math.log2(high / low) : null,
    voicedDynamicsSpanDb: soft !== null && loud !== null ? loud - soft : null,
    modulation: measureModulation(frames, options.hopMs, options.modulation),
  };
}

type Wave = Awaited<ReturnType<typeof readWaveWindow>>;

// One entry per comparison side. Keep only features, never the waveform or a path.
export interface VocalFeatureCache {
  entry?: {
    key: string;
    value: ReturnType<typeof extractFeatures>;
    timbre?: ReturnType<typeof profileTimbre>;
  };
}

async function readAndTrack(
  clip: VocalClip,
  options: AnalysisOptions,
  cache?: VocalFeatureCache,
) {
  const wave = await readMappedWave(
    clip.filePath,
    () => clip,
    clip.expectedFileFingerprint,
  );
  if (
    wave.sampleRate < pitchLimits.minSampleRate ||
    wave.sampleRate > pitchLimits.maxSampleRate
  ) {
    throw new BridgeError(
      "Vocal pitch analysis supports sample rates from 8 to 192 kHz.",
      "UNSUPPORTED_WAV_FORMAT",
    );
  }
  // Always reopen and hash before a hit, including for paginated reads.
  if (!cache) return { wave, ...extractFeatures(wave, clip, options) };
  const key = JSON.stringify([
    wave.fileFingerprint,
    wave.startFrame,
    wave.endFrame,
    clip.fileStartSeconds,
    options,
  ]);
  if (cache.entry?.key !== key)
    cache.entry = { key, value: extractFeatures(wave, clip, options) };
  return { wave, ...cache.entry.value };
}

function extractFeatures(
  wave: Wave,
  clip: VocalClip,
  options: AnalysisOptions,
) {
  const frames = trackVocalPitch(wave.pcm, wave.sampleRate, options);
  const summary = summarizeFrames(frames, options);
  // Exact clip RMS without another full file hash or an FFT pass.
  let energy = 0;
  for (const channel of wave.pcm)
    for (const value of channel) energy += value * value;
  const rmsDbfs = energy
    ? 10 *
      Math.log10(energy / ((wave.endFrame - wave.startFrame) * wave.pcm.length))
    : null;
  const descriptor = {
    rmsDbfs,
    fileFingerprint: wave.fileFingerprint,
    clipStartSeconds: clip.fileStartSeconds + wave.startFrame / wave.sampleRate,
    clipEndSeconds: clip.fileStartSeconds + wave.endFrame / wave.sampleRate,
    timeOrigin: "clipStart",
    sampleRate: wave.sampleRate,
    ...summary,
  };
  return { frames, descriptor };
}

export async function analyzeVocalClip(
  clip: VocalClip,
  options: AnalysisOptions,
  cache?: VocalFeatureCache,
) {
  const { frames, descriptor } = await readAndTrack(clip, options, cache);
  return { frames, descriptor };
}

/** Populate the optional spectral profile on the same verified window. */
export async function analyzeTimbreClip(
  clip: VocalClip,
  options: AnalysisOptions,
  cache: VocalFeatureCache,
) {
  const { wave, frames, descriptor } = await readAndTrack(clip, options, cache);
  const entry = cache.entry;
  const reusable = entry?.value.frames === frames ? entry : undefined;
  let timbre = reusable?.timbre;
  if (!timbre) {
    const { maxTimbreHopMs, profileTimbre } = await import("./timbre.js");
    // Keep the requested clock for pitch, modulation and alignment.
    const hopMs = Math.min(options.hopMs, maxTimbreHopMs);
    const timbreFrames =
      hopMs === options.hopMs
        ? frames
        : trackVocalPitch(wave.pcm, wave.sampleRate, { ...options, hopMs });
    timbre = profileTimbre(wave.pcm, wave.sampleRate, timbreFrames, hopMs);
    if (reusable) reusable.timbre = timbre;
  }
  return { frames, descriptor, timbre };
}

export async function measureRender(clip: VocalClip, options: AnalysisOptions) {
  const { wave, descriptor: summary } = await readAndTrack(clip, options);
  const { analyzeSpectrum } = await import("./spectrum.js");
  const spectrum = analyzeSpectrum(wave.pcm, wave.sampleRate);
  const metrics: Record<string, number | null> = {
    medianF0Hz: summary.medianF0Hz,
    voicedRatio: summary.voicedRatio,
    pitchSpanCents: summary.pitchSpanCents,
    voicedDynamicsSpanDb: summary.voicedDynamicsSpanDb,
    firstVoicedSeconds: summary.firstVoicedSeconds,
    modulationHz: summary.modulation.rateHz,
    modulationDepthCents: summary.modulation.depthCents,
  };
  for (const name of ["peakDbfs", "rmsDbfs", "centroidHz"]) {
    const value = spectrum[name];
    metrics[name] = typeof value === "number" ? value : null;
  }
  return { fileFingerprint: wave.fileFingerprint, metrics };
}
