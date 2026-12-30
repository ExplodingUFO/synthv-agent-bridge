import {
  db,
  dictionFeatures,
  minimumRms,
  nasalCandidate,
  pitchEvidence,
  rms,
  stability,
  type DictionFeatures,
  type DictionFrame,
} from "./diction-features.js";
import { diagnoseDiction } from "./diction-diagnostics.js";

export interface DictionSyllable {
  noteIndex: number;
  startSeconds: number;
  endSeconds: number;
  phones: string[];
  pitch?: number | undefined;
}

interface DictionOptions {
  hopMs?: number;
  languageProfile?: "mandarin" | "generic";
  maxFindings?: number;
}

type Span = { start: number; end: number };
type RangeMs = [number, number];
type Status = "estimated" | "uncertain" | "notApplicable";

// A phone inventory is a prior. In particular, an initial nasal, a final
// nasal and a continuation marker provide different boundary information.
function classify(phones: string[], mandarin: boolean) {
  const symbols = phones
    .map((p) =>
      p
        .trim()
        .toLowerCase()
        .replace(/[0-5]$/, ""),
    )
    .filter(Boolean);
  const first = symbols[0] ?? "";
  const last = symbols.at(-1) ?? "";
  const extension = /^(?:-|\+|~)$/.test(first);
  const vowel = /^[aeiouüɑɐɒæəɛɜɞɪɔœøʊʌɯɤ@]/u;
  const vowelFirst = vowel.test(first);
  const hasVowel = symbols.some((s) => vowel.test(s));
  const unvoiced =
    /^(?:p|t|k|f|s|sh|ch|h|hh|th|ʃ|ɕ|ʂ|ts|tʃ|tɕ|tʂ|x|ç)ʰ?$/u.test(first) ||
    (mandarin && /^(?:b|d|g|c|z|zh|j|q)$/.test(first));
  const voiced = /^(?:m|n|ng|ŋ|l|r|w|v|b|d|g|j|z|zh|y|ɹ|ɻ)$/u.test(first);
  const markedNasal = mandarin && /^-(?:n|ng|ŋ)$/u.test(last);
  const nasal =
    markedNasal ||
    (hasVowel &&
      (/^(?:n|ng|ŋ)$/u.test(last) ||
        (mandarin && vowel.test(last) && /(?:n|ng|ŋ)$/u.test(last))));
  return {
    initial:
      extension || vowelFirst || (markedNasal && symbols.length === 1)
        ? "none"
        : unvoiced
          ? "unvoiced"
          : voiced
            ? "voiced"
            : "unknown",
    nasal,
    extension,
    hasVowel,
    open: hasVowel && !nasal && vowel.test(last) && !/^(?:er|ɚ)$/.test(last),
  } as const;
}

function level(frames: DictionFrame[], fraction: number) {
  const values = frames.map((f) => f.rms).sort((a, b) => a - b);
  return values[Math.floor(fraction * values.length)] ?? 0;
}

// Half-open runs bracket each transition between adjacent frame centers.
// Persistence must exceed the entire envelope window to reject impulses.
const persistenceMs = 16;
function runs(
  frames: DictionFrame[],
  hop: number,
  test: (f: DictionFrame) => boolean,
) {
  const spans: Span[] = [];
  let start = 0;
  for (let i = 0; i <= frames.length; i++) {
    if (i < frames.length && test(frames[i]!)) continue;
    if ((i - start) * hop >= persistenceMs) {
      spans.push({
        start: frames[start]!.ms - hop / 2,
        end: frames[i - 1]!.ms + hop / 2,
      });
    }
    start = i + 1;
  }
  return spans;
}

function primary(
  spans: Span[],
  start: number,
  end: number,
  minimumOverlap: number,
) {
  let best: Span | undefined;
  let overlap = minimumOverlap;
  for (const span of spans) {
    const length = Math.min(end, span.end) - Math.max(start, span.start);
    if (length > overlap) {
      overlap = length;
      best = span;
    }
  }
  return best;
}

function inside(frames: DictionFrame[], span: Span | undefined) {
  return span
    ? frames.filter((f) => f.ms >= span.start && f.ms < span.end)
    : [];
}

function initialFriction(
  frames: DictionFrame[],
  hop: number,
  gate: number,
  left: number,
  start: number,
  end: number,
) {
  const right = start + Math.min(160, (end - start) * 0.6);
  function nearest(spans: Span[]) {
    let best: Span | undefined;
    for (const span of spans) {
      if (span.start < left || span.end < start - 60 || span.start > right)
        continue;
      if (!best || Math.abs(span.end - start) < Math.abs(best.end - start))
        best = span;
    }
    return best;
  }
  const noisy = (f: DictionFrame) => f.friction && f.high >= gate;
  const core = nearest(
    runs(frames, hop, (f) => noisy(f) && f.high >= 0.4 * f.rms),
  );
  // Search out from the dominant burst. A mixed leading edge can coexist
  // with the previous vowel, but must carry comparable high-band energy.
  const mixedGate = core
    ? Math.max(gate, rms(inside(frames, core), "high") / 2)
    : gate;
  const mixed = runs(
    frames,
    hop,
    (f) => noisy(f) && f.high >= mixedGate && f.high >= 0.18 * f.rms,
  );
  const burst = core ?? nearest(mixed);
  if (!burst) return undefined;
  const leading = mixed.find(
    (s) => s.start >= left && s.start < burst.start && s.end >= burst.start,
  );
  const onset = leading?.start ?? burst.start;
  // A fading vowel can expose a stationary noise bed. A ratio jump alone
  // is insufficient without a rise in the non-repeating high band.
  const before = frames.filter(
    (f) => f.ms >= onset - 2 * persistenceMs && f.ms < onset - hop,
  );
  if (
    before.length * hop >= persistenceMs &&
    rms(inside(frames, burst), "high") < 1.3 * rms(before, "aperiodicHigh")
  )
    return undefined;
  return { start: onset, end: burst.end };
}

// Use a sustained crossing of each threshold, in the appropriate direction.
function slope(frames: DictionFrame[], low: number, high: number, hop: number) {
  const crossing = (value: number) =>
    frames.findIndex(
      (f, i) => f.rms >= value && (frames[i + 1]?.rms ?? 0) >= value,
    );
  const from = crossing(low);
  const to = crossing(high);
  return from >= 0 && to > from ? (to - from) * hop : null;
}

function locate(
  features: DictionFeatures,
  note: DictionSyllable,
  previous: DictionSyllable | undefined,
  next: DictionSyllable | undefined,
  mandarin: boolean,
) {
  const { hopMs: hop, envelopeWindowMs } = features.analysis;
  const start = note.startSeconds * 1000;
  const end = note.endSeconds * 1000;
  const middle = (s: DictionSyllable) => 500 * (s.startSeconds + s.endSeconds);
  const left = Math.max(0, start - 160, previous ? middle(previous) : 0);
  const right = Math.min(
    features.durationMs,
    end + 250,
    next ? middle(next) : Infinity,
  );
  const frames =
    end > left && start < right
      ? features.frames.slice(Math.ceil(left / hop), Math.ceil(right / hop))
      : [];
  const core = frames.filter((f) => f.ms >= start && f.ms < end);
  const prior = classify(note.phones, mandarin);
  const reference = level(core, 0.9);
  const bottom = level(frames, 0.1);
  // A continuous phrase has no observable quiet floor. Do not promote a
  // tenth percentile taken from the vowel itself to "background noise".
  const floor = bottom < reference / 5 ? bottom : 0;
  const gate = Math.max(minimumRms, 0.02 * reference, 2.5 * floor);
  // A quiet consonant can occupy the entire lower decile of a connected
  // phrase. Gate its high-band RMS independently of the broadband floor.
  const frictionGate = Math.max(minimumRms, 0.01 * reference);
  const active = runs(frames, hop, (f) => f.rms >= gate);
  const periodic = runs(frames, hop, (f) => f.rms >= gate && f.voiced);
  const margin = envelopeWindowMs / 2;
  const hasStart = (span: Span) => span.start >= left + margin;
  const hasEnd = (span: Span) => span.end <= right - margin;
  const head =
    prior.initial === "unvoiced"
      ? initialFriction(frames, hop, frictionGate, left + margin, start, end)
      : undefined;
  // A window centered on silence can see a neighboring attack. A boundary
  // needs more support inside the syllable than that window can leak.
  const minimumOverlap = margin + hop / 2;
  const voice = primary(
    periodic,
    Math.max(start, head?.end ?? start),
    end,
    minimumOverlap,
  );
  const sound = voice
    ? primary(active, voice.start, voice.end, minimumOverlap)
    : primary(active, start, end, minimumOverlap);
  const soundStart = sound && hasStart(sound) ? sound.start : null;
  const soundEnd = sound && hasEnd(sound) ? sound.end : null;
  const voicedStart = voice && hasStart(voice) ? voice.start : null;
  const voicedEnd = voice && hasEnd(voice) ? voice.end : null;
  // A periodic initial may share the entire voiced run with the vowel.
  // In that case only its attack is observable, not a split between them.
  const periodicAttack =
    prior.initial === "voiced" &&
    voicedStart !== null &&
    soundStart !== null &&
    Math.abs(soundStart - voicedStart) <= persistenceMs;
  const consonant = head?.start ?? (periodicAttack ? soundStart : null);
  const vowel =
    prior.hasVowel &&
    prior.initial !== "voiced" &&
    prior.initial !== "unknown" &&
    !prior.extension &&
    (!head || (voicedStart !== null && voicedStart >= head.start))
      ? voicedStart
      : null;
  const pitchStart = Math.max(0, voicedStart ?? start);
  const pitchEnd = voice
    ? Math.min(voicedEnd ?? end, features.durationMs)
    : pitchStart;
  const pitch = pitchEvidence(features, pitchStart, pitchEnd, note.pitch);
  const candidate =
    prior.nasal && pitch.valid
      ? nasalCandidate(features, pitchStart, pitchEnd)
      : null;
  return {
    note,
    start,
    end,
    prior,
    frames,
    core,
    gate,
    frictionGate,
    floor,
    head,
    voice,
    sound,
    soundStart,
    soundEnd,
    voicedStart,
    voicedEnd,
    consonant,
    vowel,
    pitch,
    candidate,
  };
}

export type Located = ReturnType<typeof locate>;

export interface BoundaryEvidence {
  source: "pcmWithPhonePrior";
  rangeMs: RangeMs;
  confidence: "low" | "medium" | "high";
  reason: string;
}

function describe(
  features: DictionFeatures,
  here: Located,
  next: Located | undefined,
) {
  const { hopMs, envelopeWindowMs, pitchWindowMs, pitchHopMs } =
    features.analysis;
  const {
    note,
    start,
    prior,
    frames,
    gate,
    head,
    voice,
    pitch,
    consonant,
    vowel,
    voicedEnd,
    candidate,
  } = here;
  const offset = (ms: number | null) =>
    ms === null ? null : Math.round(ms - start);
  const envelopeRadius = Math.ceil((envelopeWindowMs + hopMs) / 2);
  const pitchRadius = Math.ceil((pitchWindowMs + pitchHopMs) / 2);
  const boundaries: Record<string, BoundaryEvidence> = {};
  function boundary(
    key: string,
    ms: number | null,
    reason: string,
    radius: number,
  ) {
    if (ms === null) return null;
    boundaries[key] = {
      source: "pcmWithPhonePrior",
      rangeMs: [
        Math.floor(Math.max(0, ms - radius) - start),
        Math.ceil(Math.min(features.durationMs, ms + radius) - start),
      ],
      confidence:
        radius === envelopeRadius && reason !== "periodicAttack"
          ? "high"
          : "medium",
      reason,
    };
    return offset(ms);
  }
  const nextConsonant = next?.consonant ?? null;
  const nextStart = nextConsonant ?? next?.vowel ?? null;
  // Do not attach the second syllable's acoustic release to the first.
  const acousticEnd =
    nextStart !== null && here.soundEnd !== null && here.soundEnd > nextStart
      ? null
      : here.soundEnd;
  const gapEnd = acousticEnd ?? voicedEnd;
  const gapMs =
    nextStart !== null && gapEnd !== null
      ? Math.round(nextStart - gapEnd)
      : null;
  const gapRadius =
    (acousticEnd !== null ? envelopeRadius : pitchRadius) +
    (nextConsonant !== null ? envelopeRadius : pitchRadius);
  const gapRangeMs: RangeMs | null =
    gapMs === null ? null : [gapMs - gapRadius, gapMs + gapRadius];
  const sound = inside(frames, here.sound);
  const dynamics = level(sound, 0.9) - here.floor;
  const low = here.floor + 0.1 * dynamics;
  const high = here.floor + 0.9 * dynamics;
  const cleanAttack =
    here.soundStart !== null &&
    (consonant === null ||
      Math.abs(consonant - here.soundStart) <= persistenceMs);
  const consonantStatus: Status =
    prior.initial === "none"
      ? "notApplicable"
      : consonant === null
        ? "uncertain"
        : "estimated";
  const codaStatus: Status =
    prior.open || prior.extension ? "notApplicable" : "uncertain";
  const active = here.core.filter((f) => f.rms >= gate);
  const friction = inside(frames, head);
  const highRms = rms(friction, "high");
  const reasons: string[] = [];
  if (!here.sound) reasons.push("noSustainedEnergy");
  else if (!voice) reasons.push("noResolvedPeriodicity");
  else if (here.voicedStart === null || voicedEnd === null)
    reasons.push("continuousOrClipped");
  if (prior.extension) reasons.push("continuation");
  else if (!prior.hasVowel || prior.initial === "unknown")
    reasons.push("unresolvedPhones");
  if (consonantStatus === "uncertain") reasons.push("noDistinctInitial");
  if (prior.initial === "voiced" && voice)
    reasons.push("voicedInitialUnseparated");
  if (prior.nasal) reasons.push("nasalBoundaryUnresolved");
  const codaCandidateRangeMs: RangeMs | null = candidate
    ? [
        Math.floor(candidate.center - candidate.radius - start),
        Math.ceil(candidate.center + candidate.radius - start),
      ]
    : null;
  if (codaCandidateRangeMs) {
    boundaries.codaCandidate = {
      source: "pcmWithPhonePrior",
      rangeMs: codaCandidateRangeMs,
      confidence: "low",
      reason: "sustainedHarmonicChange",
    };
  }
  if (voice && pitch.stableStart === null) reasons.push("noStableInterval");
  if (here.sound && acousticEnd === null) reasons.push("noIsolatedRelease");
  const measured = {
    consonantOnsetMs: boundary(
      "consonantOnset",
      consonant,
      head ? "sustainedFriction" : "periodicAttack",
      envelopeRadius,
    ),
    consonantStatus,
    vowelOnsetMs: boundary("vowelOnset", vowel, "periodicRise", pitchRadius),
    stableVowelStartMs: boundary(
      "stableVowelStart",
      vowel !== null ? pitch.stableStart : null,
      "stablePeriod",
      pitchRadius,
    ),
    nucleusEndMs: boundary(
      "nucleusEnd",
      prior.open ? voicedEnd : null,
      "openVowelPeriodLoss",
      pitchRadius,
    ),
    // A change in harmonic balance cannot independently locate a nasal.
    codaOnsetMs: null,
    codaStatus,
    codaCandidateRangeMs,
    voicedEndMs: boundary("voicedEnd", voicedEnd, "periodLoss", pitchRadius),
    acousticEndMs: boundary(
      "acousticEnd",
      acousticEnd,
      "belowEnergyGate",
      envelopeRadius,
    ),
    nextConsonantOnsetMs: boundary(
      "nextConsonantOnset",
      nextConsonant,
      next?.head ? "sustainedFriction" : "periodicAttack",
      envelopeRadius,
    ),
    gapMs,
    gapRangeMs,
    gapFrom:
      gapMs === null
        ? null
        : acousticEnd !== null
          ? "acousticEnd"
          : "voicedEnd",
    gapTo:
      gapMs === null
        ? null
        : nextConsonant !== null
          ? "nextConsonantOnset"
          : "nextVowelOnset",
    attackRiseMs: cleanAttack ? slope(sound, low, high, hopMs) : null,
    releaseFallMs:
      acousticEnd !== null
        ? slope(sound.slice().reverse(), low, high, hopMs)
        : null,
    stablePitchCoverage: pitch.coverage,
    glideInMs: vowel !== null ? pitch.glideInMs : null,
    glideOutMs: voicedEnd !== null ? pitch.glideOutMs : null,
  };
  return {
    noteIndex: note.noteIndex,
    measured,
    boundaries,
    reasons,
    evidence: {
      rmsDbfs: db(rms(here.core)),
      gateDbfs: db(gate),
      activeFrames: active.length,
      frames: here.core.length,
      voicedFrames: pitch.frames,
      reliablePitchFrames: pitch.valid,
      frictionFrames: friction.length,
      frictionDbfs: db(highRms),
      frictionGateDbfs: db(here.frictionGate),
      frictionBandRatioDb: head ? db(highRms / rms(friction)) : null,
      ...(candidate
        ? { harmonicDistance: Math.round(100 * candidate.change) / 100 }
        : {}),
      riseFallDbfs: sound.length ? [db(low), db(high)] : null,
    },
  };
}

export type DictionItem = ReturnType<typeof describe>;

/** Analyze one bounded PCM window. All returned points are offsets from the
 * corresponding note start. Ranges are window support, not calibrated odds. */
export function measureDiction(
  pcm: Float64Array[],
  sampleRate: number,
  syllables: readonly DictionSyllable[],
  options: DictionOptions = {},
) {
  const { hopMs = 4 } = options;
  if (!Number.isInteger(hopMs) || hopMs < 2 || hopMs > 5)
    throw new RangeError("Invalid diction hop");
  return summarizeDiction(
    dictionFeatures(pcm, sampleRate, hopMs),
    syllables,
    options,
  );
}

/** Reuse the exact PCM and pitch evidence when aligning acoustic frames. */
export function summarizeDiction(
  features: DictionFeatures,
  syllables: readonly DictionSyllable[],
  {
    languageProfile = "generic",
    maxFindings = 5,
  }: Omit<DictionOptions, "hopMs"> = {},
) {
  if (
    !Number.isInteger(maxFindings) ||
    maxFindings < 0 ||
    (languageProfile !== "generic" && languageProfile !== "mandarin")
  ) {
    throw new RangeError("Invalid diction options");
  }
  for (const s of syllables) {
    if (
      !Number.isSafeInteger(s.noteIndex) ||
      s.noteIndex < 1 ||
      !Number.isFinite(s.startSeconds) ||
      !Number.isFinite(s.endSeconds) ||
      s.endSeconds <= s.startSeconds ||
      !Array.isArray(s.phones) ||
      s.phones.some((p) => typeof p !== "string") ||
      (s.pitch !== undefined && !(s.pitch >= 0 && s.pitch <= 127))
    ) {
      throw new RangeError("Invalid diction syllable");
    }
  }

  const order = syllables
    .map((s, index) => ({ s, index }))
    .sort((a, b) => a.s.startSeconds - b.s.startSeconds);
  const located = order.map(({ s }, i) =>
    locate(
      features,
      s,
      order[i - 1]?.s,
      order[i + 1]?.s,
      languageProfile === "mandarin",
    ),
  );
  const items = located.map((here, i) =>
    describe(features, here, located[i + 1]),
  );
  const diagnostics = diagnoseDiction(
    items,
    located,
    features,
    languageProfile,
    Math.min(maxFindings, 5),
  );
  const ordered = new Array<DictionItem>(items.length);
  order.forEach(({ index }, i) => {
    ordered[index] = items[i]!;
  });
  const nasal = located.filter((here) => here.prior.nasal).length;
  return {
    items: ordered,
    pitches: features.pitches,
    diagnostics,
    analysis: {
      source: "pcm",
      timebase: "noteOnsetMs",
      languageProfile,
      ...features.analysis,
      persistenceMs,
      stability: { ...stability },
      envelopeLevels: [0.1, 0.9],
      intervalBasis: "windowAndHopSupport",
      nasalCodas: {
        eligible: nasal,
        measured: 0,
        abstained: nasal,
        candidateRanges: located.filter((here) => here.candidate).length,
      },
    },
  };
}
