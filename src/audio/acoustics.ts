import { formantAnalyzer } from "./acoustics-formants.js";
import { setImmediate } from "node:timers/promises";
import type { AcousticsRequest } from "../actions/acoustics.js";
import { BridgeError } from "../errors.js";
import { readMappedWave, type WaveWindow } from "./wave.js";
import { dictionFeatures, minimumRms } from "./diction-features.js";
import { summarizeDiction } from "./diction.js";
import { powerDb, round, spectralAnalyzer } from "./acoustics-spectrum.js";
import { pitchLimits } from "./voice-types.js";

type Source = AcousticsRequest["source"];
type Span = { startSeconds: number; endSeconds: number };

function validate(input: AcousticsRequest) {
  const {
    segments,
    syllables,
    startSeconds,
    endSeconds,
    offset,
    source,
    reference,
  } = input;
  if (
    input.rightsConfirmed !== true ||
    !(endSeconds > startSeconds) ||
    endSeconds - startSeconds > 30 ||
    [...segments, ...syllables].some(
      (s) =>
        s.startSeconds < startSeconds ||
        s.endSeconds > endSeconds ||
        s.endSeconds <= s.startSeconds,
    ) ||
    segments.filter((s) => s.role === "steady").length > 1 ||
    segments.some((s) =>
      s.role === "phoneme"
        ? !(s.noteIndex && s.phonemeIndex)
        : s.phonemeIndex !== undefined,
    ) ||
    new Set(syllables.map((s) => s.noteIndex)).size !== syllables.length ||
    syllables.some(
      (s, i) => i > 0 && s.startSeconds < syllables[i - 1]!.endSeconds,
    )
  )
    throw new BridgeError(
      "Check timeline, steady segment and ordered monophonic syllables.",
      "INVALID_ARGUMENT",
    );
  if (
    offset &&
    (!source.expectedFileFingerprint ||
      (reference && !reference.expectedFileFingerprint))
  )
    throw new BridgeError(
      "Pin each WAV on subsequent pages.",
      "SOURCE_MISMATCH",
    );
}

function level(wave: WaveWindow, origin: number, span: Span) {
  const { pcm, sampleRate, startFrame } = wave;
  const index = (time: number) =>
    Math.round((time - origin) * sampleRate) - startFrame;
  const start = index(span.startSeconds),
    end = index(span.endSeconds);
  if (end <= start || start < 0 || end > pcm[0]!.length)
    throw new BridgeError(
      "Segment has no complete sample or exceeds the WAV window.",
      "INVALID_AUDIO_WINDOW",
    );
  let sum = 0;
  for (const channel of pcm)
    for (let i = start; i < end; i++) sum += channel[i]! ** 2;
  const db = powerDb(sum / ((end - start) * pcm.length));
  return db === null ? null : round(db);
}
const delta = (a: number | null, b: number | null) =>
  a === null || b === null ? null : round(a - b);
function mean(values: (number | null)[]) {
  let sum = 0,
    n = 0;
  for (const v of values)
    if (v !== null) {
      sum += v;
      n++;
    }
  return n ? round(sum / n) : null;
}

// Normalized autocorrelation on the full-band PCM at the tracked lag.
// Verify across channels and remove DC separately on each side of the lag.
function periodicity(wave: WaveWindow, ms: number, hz: number) {
  const { sampleRate: rate, pcm } = wave;
  const lag = rate / hz;
  const whole = Math.floor(lag),
    fraction = lag - whole;
  const center = Math.round((ms * rate) / 1000),
    radius = Math.round(0.02 * rate);
  const begin = Math.max(0, center - radius) + Math.ceil(lag),
    end = Math.min(pcm[0]!.length, center + radius);
  const n = end - begin;
  if (n < lag) return null;
  let cross = 0,
    power = 0;
  for (const channel of pcm) {
    let aSum = 0,
      bSum = 0;
    for (let i = begin; i < end; i++) {
      const a = channel[i]!,
        j = i - whole;
      const b = channel[j]! + fraction * ((channel[j - 1] ?? 0) - channel[j]!);
      aSum += a;
      bSum += b;
      cross += a * b;
      power += a * a + b * b;
    }
    cross -= (aSum * bSum) / n;
    power -= (aSum * aSum + bSum * bSum) / n;
  }
  if (!(power > 0 && cross > 0)) return null;
  return Math.min(0.999999, (2 * cross) / power);
}

async function measureFrames(
  wave: WaveWindow,
  input: AcousticsRequest,
  source: Source,
  baseline: number | null,
  signal?: AbortSignal,
) {
  const { pcm, sampleRate: rate } = wave;
  const { hopMs, startSeconds, syllables } = input;
  const features = dictionFeatures(pcm, rate, syllables.length ? 5 : hopMs);
  const diction = syllables.length
    ? summarizeDiction(
        features,
        syllables.map((s) => ({
          ...s,
          startSeconds: s.startSeconds - startSeconds,
          endSeconds: s.endSeconds - startSeconds,
        })),
        { languageProfile: input.languageProfile, maxFindings: 0 },
      )
    : null;
  const spectrum = spectralAnalyzer(pcm, rate);
  const formants = formantAnalyzer(pcm, rate);
  const frames = [];
  const warnings = new Set<string>();
  if (source.kind === "separated") warnings.add("possibleSeparationResidue");
  if (source.kind === "layered") warnings.add("layeredVocals");
  if (source.kind === "reverberant") warnings.add("roomOrEffects");
  const globalFlags = [...warnings];
  for (const f of features.frames) {
    if (startSeconds + f.ms / 1000 >= input.endSeconds) break;
    if (f.ms % hopMs !== 0) continue;
    if (frames.length % 64 === 0) {
      await setImmediate();
      if (signal?.aborted)
        throw new BridgeError("Analysis cancelled.", "BRIDGE_CANCELLED");
    }
    const p =
      features.pitches[
        Math.min(
          features.pitches.length - 1,
          Math.round(f.ms / features.analysis.pitchHopMs),
        )
      ]!;
    const active = f.rms >= minimumRms;
    const hz = active && f.voiced && !p.stereoPitchConflict ? p.f0Hz : null;
    const flags = [...globalFlags];
    if (!active) flags.push("belowEnergyGate");
    else if (p.stereoPitchConflict) flags.push("stereoPitchConflict");
    else if (!hz) flags.push("noResolvedPeriodicity");
    else if (hz > 400) flags.push("highF0");
    if (hz && p.confidence < 0.8) flags.push("weakPitch");
    if (
      f.ms < 20 ||
      features.durationMs - f.ms < 20 ||
      Math.min(
        p.timeSeconds * 1000,
        features.durationMs - p.timeSeconds * 1000,
      ) <
        features.analysis.pitchWindowMs / 2
    )
      flags.push("clippedAnalysisWindow");
    const r = hz ? periodicity(wave, f.ms, hz) : null;
    const spectrumFrame = spectrum.measure(f.ms, hz, active);
    if (hz && !r) flags.push("unsupportedLag");
    else if (r && r < 0.5) flags.push("weakFullBandPeriodicity");
    if (hz && spectrumFrame.cppDb === null)
      flags.push("insufficientCepstralResolution");
    if (hz && spectrumFrame.h1MinusH2Db === null)
      flags.push("unresolvedHarmonics");
    if (active && spectrumFrame.spectralTiltDbPerOctave === null)
      flags.push("insufficientSpectrum");
    for (const flag of flags) warnings.add(flag);
    const rmsDbfs = f.rms > 0 ? round(20 * Math.log10(f.rms)) : null;
    frames.push({
      timeSeconds: startSeconds + f.ms / 1000,
      rmsDbfs,
      relativeDb: delta(rmsDbfs, baseline),
      f0Hz: hz ? round(hz) : null,
      voicingConfidence: hz ? round(p.confidence) : 0,
      reliability: !active ? "invalid" : flags.length ? "review" : "usable",
      flags,
      hnrDb: r ? round(10 * Math.log10(r / (1 - r))) : null,
      aperiodicity: r ? round(1 - r) : null,
      aperiodicHighDbfs:
        active && f.aperiodicHigh > 0
          ? round(20 * Math.log10(f.aperiodicHigh))
          : null,
      ...spectrumFrame,
      ...formants(f.ms, hz, flags.length === 0),
    });
  }
  return {
    frames,
    diction,
    settings: {
      ...features.analysis,
      frameCount: frames.length,
      hopMs,
      dictionHopMs: diction ? features.analysis.hopMs : null,
      gateDbfs: round(20 * Math.log10(minimumRms)),
      energy:
        "AC frame RMS, exact segment RMS including DC, null dB for zero power",
      channelStrategy:
        "mean channel power, independent pitch candidates, abstain on stereo pitch conflict",
      f0Sampling: "nearest pitch frame, locally verified",
      periodicity:
        "40 ms normalized full-band correlation r, HNR = 10 log10(r/(1-r)), aperiodicity = 1-r, 60 dB cap",
      spectrum: spectrum.settings,
    },
    warnings: [...warnings],
  };
}
type Frame = Awaited<ReturnType<typeof measureFrames>>["frames"][number];

// Keep LPC coverage separate from the existing tuning gates. A single
// isolated estimate is still visible on its frame but cannot set the median.
function formantSummary(frames: Frame[]) {
  const sets = frames.flatMap((f) => (f.formantsHz ? [f.formantsHz] : []));
  function median(key: keyof (typeof sets)[number]) {
    const values = sets.map((v) => v[key]).sort((a, b) => a - b);
    const middle = Math.floor(values.length / 2);
    return values.length % 2
      ? values[middle]!
      : (values[middle - 1]! + values[middle]!) / 2;
  }
  return {
    validFrames: sets.length,
    medianHz:
      sets.length < 3
        ? null
        : {
            f1: median("f1"),
            f2: median("f2"),
            f3: median("f3"),
            f4: median("f4"),
          },
  };
}

function summarize(frames: Frame[]) {
  let n = 0,
    x = 0,
    y = 0,
    xy = 0,
    xx = 0;
  for (const f of frames) {
    if (f.rmsDbfs === null || f.reliability === "invalid") continue;
    const t = f.timeSeconds - frames[0]!.timeSeconds;
    x += t;
    y += f.rmsDbfs;
    xy += t * f.rmsDbfs;
    xx += t * t;
    n++;
  }
  return {
    frames: frames.length,
    voicedFrames: frames.filter((f) => f.f0Hz !== null).length,
    usableFrames: frames.filter((f) => f.reliability === "usable").length,
    levelSlopeDbPerSecond:
      n >= 3 && xx > (x * x) / n
        ? round((xy - (x * y) / n) / (xx - (x * x) / n))
        : null,
    meanHnrDb: mean(frames.map((f) => f.hnrDb)),
    meanCppDb: mean(frames.map((f) => f.cppDb)),
    meanAperiodicity: mean(frames.map((f) => f.aperiodicity)),
    meanTiltDbPerOctave: mean(frames.map((f) => f.spectralTiltDbPerOctave)),
    meanH1MinusH2Db: mean(frames.map((f) => f.h1MinusH2Db)),
    meanAperiodicHighDbfs: mean(frames.map((f) => f.aperiodicHighDbfs)),
  };
}

const eventKinds = [
  "silence",
  "vowelNoise",
  "sibilance",
  "aspiratedBurst",
  "breath",
  "reverbTail",
  "unresolvedNoise",
] as const;
type Kind = (typeof eventKinds)[number];
function events(frames: Frame[], input: AcousticsRequest) {
  const { hopMs, endSeconds } = input;
  const stats = Object.fromEntries(
    eventKinds.map((kind) => [kind, { count: 0, durationMs: 0 }]),
  );
  const intervals = [];
  const classify = (f: Frame) => {
    if (f.reliability === "invalid") return "silence";
    if (f.flags.includes("stereoPitchConflict")) return "conflict";
    if (f.f0Hz === null) return "unvoiced";
    return (f.aperiodicity ?? 0) > 0.03 &&
      (f.spectralFlatness ?? 0) > 0.005 &&
      (f.aperiodicHighDbfs ?? -200) > (f.rmsDbfs ?? 0) - 30
      ? "vowelNoise"
      : "voiced";
  };
  const states = frames.map(classify);
  for (let i = 0, j = 0; i < frames.length; i = j) {
    const state = states[i];
    for (j = i + 1; j < frames.length && states[j] === state; j++);
    const startSeconds = frames[i]!.timeSeconds,
      stop = Math.min(endSeconds, frames[j]?.timeSeconds ?? endSeconds);
    const durationMs = round(1000 * (stop - startSeconds));
    if (state === "voiced" || state === "conflict" || durationMs < 20) continue;
    const run = frames.slice(i, j);
    const next = !!frames[j]?.f0Hz,
      afterVoice = !!frames[i - 1]?.f0Hz;
    const flat = mean(run.map((f) => f.spectralFlatness));
    const high =
      mean(run.map((f) => delta(f.aperiodicHighDbfs, f.rmsDbfs))) ?? -200;
    const decay = summarize(run).levelSlopeDbPerSecond;
    let kind: Kind;
    if (state === "silence" || state === "vowelNoise") kind = state;
    else if (flat === null) kind = "unresolvedNoise";
    else if (
      afterVoice &&
      durationMs >= 60 &&
      decay !== null &&
      decay < -25 &&
      flat < 0.25
    )
      kind = "reverbTail";
    else if (next && durationMs <= 80 && flat > 0.05 && high > -25)
      kind = "aspiratedBurst";
    else if (next && durationMs >= 50 && high > -5 && flat > 0.01)
      kind = "sibilance";
    else if (
      durationMs >= 80 &&
      flat > 0.08 &&
      high > -25 &&
      (afterVoice || (i > 0 && j < frames.length && !next))
    )
      kind = "breath";
    else kind = "unresolvedNoise";
    const stat = stats[kind]!;
    stat.count++;
    stat.durationMs = round(stat.durationMs + durationMs);
    if (intervals.length < 24)
      intervals.push({
        kind,
        startSeconds,
        endSeconds: stop,
        confidence: kind === "silence" ? "medium" : "low",
        meanFlatness: flat,
        levelSlopeDbPerSecond: decay,
      });
  }
  return {
    status: "candidatesOnly",
    source:
      "PCM periodicity, high-band residual, flatness, duration and adjacent voicing",
    boundaryUncertaintyMs: Math.ceil(2000 / 65) + hopMs / 2,
    stats,
    intervals,
    truncated:
      Object.values(stats).reduce((n, s) => n + s.count, 0) > intervals.length,
  };
}

async function analyzeSource(
  input: AcousticsRequest,
  source: Source,
  signal?: AbortSignal,
) {
  const { startSeconds, endSeconds, segments, offset, limit } = input;
  const { fileStartSeconds } = source;
  const wave = await readMappedWave(
    source.filePath,
    () => ({ startSeconds, endSeconds, fileStartSeconds }),
    source.expectedFileFingerprint,
    signal ? { signal } : {},
  );
  if (
    wave.sampleRate < pitchLimits.minSampleRate ||
    wave.sampleRate > pitchLimits.maxSampleRate ||
    wave.pcm.some((c) => c.some((v) => Math.abs(v) > 1))
  )
    throw new BridgeError(
      "Expected normalized audio from 8 to 192 kHz.",
      "INVALID_ARGUMENT",
    );
  const steady = segments.find((s) => s.role === "steady");
  const baseline = level(wave, fileStartSeconds, steady ?? input);
  const rmsLevels = segments.map((s) => level(wave, fileStartSeconds, s));
  const measured = await measureFrames(wave, input, source, baseline, signal);
  const { frames, diction, settings, warnings } = measured;
  if (input.pairedFeedback) {
    // Conservatively exclude a hit at either PCM rail, including the
    // asymmetric positive maximum of signed integer WAV encodings.
    const rail = 1 - 2 ** (1 - wave.bitsPerSample);
    if (
      wave.pcm.some((channel) =>
        channel.some((sample) => Math.abs(sample) >= rail),
      )
    )
      warnings.push("possibleClipping");
  }
  const within = (span: Span) =>
    frames.filter(
      (f) =>
        f.timeSeconds >= span.startSeconds - 1e-9 &&
        f.timeSeconds < span.endSeconds - 1e-9,
    );
  const summaries = segments.map((s, i) => {
    const rmsDbfs = rmsLevels[i] ?? null;
    const selected = within(s);
    const stats = summarize(selected);
    return {
      ...s,
      source: "caller",
      rmsDbfs,
      relativeDb: delta(rmsDbfs, baseline),
      ...stats,
      formantSummary: formantSummary(selected),
      aperiodicHighRelativeDb: delta(stats.meanAperiodicHighDbfs, baseline),
    };
  });
  const items = diction?.items.map(
    ({ noteIndex, measured, boundaries, reasons }, i) => {
      const anchor = input.syllables[i]!.startSeconds;
      const summarizePart = (from: number | null, to: number | null) => {
        if (from === null || to === null || to <= from) return null;
        const span = {
          startSeconds: anchor + from / 1000,
          endSeconds: anchor + to / 1000,
        };
        return { ...span, ...summarize(within(span)) };
      };
      return {
        noteIndex,
        noteStartSeconds: anchor,
        boundaries,
        reasons,
        measured,
        initial: summarizePart(
          measured.consonantOnsetMs,
          measured.vowelOnsetMs,
        ),
        nucleus: summarizePart(
          measured.stableVowelStartMs ?? measured.vowelOnsetMs,
          measured.nucleusEndMs,
        ),
        release: summarizePart(measured.voicedEndMs, measured.acousticEndMs),
      };
    },
  );
  return {
    fileFingerprint: wave.fileFingerprint,
    fileStartSeconds,
    kind: source.kind,
    startFrame: wave.startFrame,
    endFrameExclusive: wave.endFrame,
    settings,
    warnings,
    baseline: { role: steady ? "steady" : "window", rmsDbfs: baseline },
    summary: summarize(frames),
    formantSummary: formantSummary(frames),
    reliableSummary: summarize(
      frames.filter((f) => f.reliability === "usable"),
    ),
    segments: summaries,
    events: events(frames, input),
    ...(items
      ? {
          diction: {
            timebase: "millisecondsFromNoteOnset",
            phoneSource: "caller",
            languageProfile: input.languageProfile,
            items,
          },
        }
      : {}),
    frameCount: frames.length,
    frames: input.pairedFeedback ? frames : frames.slice(offset, offset + limit),
  };
}

// Both windows use the same hop. Compare only the intersection of reliable
// frames, never the difference of means over independently filtered windows.
function pairedStatistics(
  source: Awaited<ReturnType<typeof analyzeSource>>,
  reference: Awaited<ReturnType<typeof analyzeSource>>,
  startSeconds: number,
  request: NonNullable<AcousticsRequest["pairedFeedback"]>,
) {
  const { referenceStartSeconds, minPairs, minVoicedCoverage } = request;
  const fields = {
    hnrDeltaDb: "hnrDb",
    cppDeltaDb: "cppDb",
    aperiodicityDelta: "aperiodicity",
    tiltDeltaDbPerOctave: "spectralTiltDbPerOctave",
    h1MinusH2DeltaDb: "h1MinusH2Db",
  } as const;
  const keys = Object.values(fields);
  const sums = new Float64Array(keys.length);
  let usablePairs = 0;
  for (let i = 0; i < source.frames.length; i++) {
    const a = source.frames[i]!;
    const b = reference.frames[i];
    if (
      !b ||
      a.reliability !== "usable" ||
      b.reliability !== "usable" ||
      Math.abs(
        a.timeSeconds - startSeconds - (b.timeSeconds - referenceStartSeconds),
      ) > 1e-6 ||
      !keys.every((k) => Number.isFinite(a[k]) && Number.isFinite(b[k]))
    )
      continue;
    usablePairs++;
    for (const [j, key] of keys.entries())
      sums[j] = sums[j]! + (a[key]! - b[key]!);
  }
  const total = Math.max(source.frameCount, reference.frameCount);
  const coverage = total ? usablePairs / total : 0;
  const reasons = [];
  if (source.settings.sampleRate !== reference.settings.sampleRate)
    reasons.push("differentSampleRates");
  for (const warning of ["stereoPitchConflict", "possibleClipping"])
    if (
      source.warnings.includes(warning) ||
      reference.warnings.includes(warning)
    )
      reasons.push(warning);
  if (usablePairs < minPairs || coverage < minVoicedCoverage)
    reasons.push("insufficientCommonFrames");
  const canUseForFeedback = reasons.length === 0;
  return {
    referenceStartSeconds,
    usablePairs,
    coverage,
    canUseForFeedback,
    reasons,
    deltas: Object.fromEntries(
      Object.keys(fields).map((key, j) => [
        key,
        canUseForFeedback ? sums[j]! / usablePairs : null,
      ]),
    ),
  };
}

export async function analyzeVocalAcoustics(
  input: AcousticsRequest,
  signal?: AbortSignal,
) {
  validate(input);
  const pairing = input.pairedFeedback;
  if (
    pairing &&
    (input.limit !== 0 ||
      input.offset !== 0 ||
      input.segments.length ||
      input.syllables.length ||
      input.source.kind !== "solo" ||
      input.reference?.kind !== "solo" ||
      !input.source.expectedFileFingerprint ||
      !input.reference.expectedFileFingerprint)
  )
    throw new BridgeError(
      "Paired feedback needs two pinned solo clips and summary-only output.",
      "INVALID_ARGUMENT",
    );
  const referenceWindow = pairing
    ? {
        ...input,
        startSeconds: pairing.referenceStartSeconds,
        endSeconds:
          pairing.referenceStartSeconds +
          (input.endSeconds - input.startSeconds),
      }
    : input;
  const source = await analyzeSource(input, input.source, signal);
  const reference = input.reference
    ? await analyzeSource(referenceWindow, input.reference, signal)
    : undefined;
  const paired =
    pairing && reference
      ? pairedStatistics(source, reference, input.startSeconds, pairing)
      : undefined;
  if (pairing && reference) {
    source.frames = [];
    reference.frames = [];
  }
  const total = Math.max(source.frameCount, reference?.frameCount ?? 0);
  const { offset, limit, startSeconds, endSeconds } = input;
  if (offset >= total)
    throw new BridgeError("Frame offset outside window.", "INVALID_ARGUMENT");
  return {
    startSeconds,
    endSeconds,
    timebase: "timelineSeconds",
    requiresReview: paired?.canUseForFeedback !== true,
    page: {
      offset,
      total,
      nextOffset: limit && offset + limit < total ? offset + limit : null,
    },
    source,
    ...(reference
      ? {
          reference,
          comparison: {
            direction: "sourceMinusReference",
            alignment: paired ? "relativeWindowOffsets" : "callerTimeline",
            ...(paired ? { paired } : {}),
            segments: source.segments.map((s, i) => {
              const b = reference.segments[i]!;
              return {
                role: s.role,
                startSeconds: s.startSeconds,
                endSeconds: s.endSeconds,
                relativeDb: delta(s.relativeDb, b.relativeDb),
                levelSlopeDbPerSecond: delta(
                  s.levelSlopeDbPerSecond,
                  b.levelSlopeDbPerSecond,
                ),
                aperiodicHighRelativeDb: delta(
                  s.aperiodicHighRelativeDb,
                  b.aperiodicHighRelativeDb,
                ),
                meanAperiodicHighDbfs: delta(
                  s.meanAperiodicHighDbfs,
                  b.meanAperiodicHighDbfs,
                ),
                meanHnrDb: delta(s.meanHnrDb, b.meanHnrDb),
                meanCppDb: delta(s.meanCppDb, b.meanCppDb),
              };
            }),
          },
        }
      : {}),
  };
}
