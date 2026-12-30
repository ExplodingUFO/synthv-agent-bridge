import { db, rms, type DictionFeatures } from "./diction-features.js";
import type { DictionItem, Located } from "./diction.js";

export interface Finding {
  code: string;
  noteIndex: number;
  confidence: "medium" | "low";
  evidence: Record<string, number | number[] | null>;
  alternatives: string[];
  listenRangeMs: [number, number];
  minimalCandidate: string;
  protectedFields: string[];
  verifyWith: string[];
}

// Preserve initial identity. An aspirated stop is not a reference for its
// unaspirated counterpart. No target duration is prescribed for either.
function peerGroups(located: Located[]) {
  const groups = new Map<string, Located[]>();
  for (const [i, here] of located.entries()) {
    if (!here.head || here.vowel === null || here.note.pitch === undefined)
      continue;
    const next = located[i + 1];
    const pause = !next || next.start - here.end > 0;
    const key = JSON.stringify([
      here.note.phones,
      pause ? null : next.note.phones[0],
    ]);
    const peers = groups.get(key) ?? [];
    peers.push(here);
    groups.set(key, peers);
  }
  return groups.values();
}

function median(values: number[]) {
  const sorted = values.sort((a, b) => a - b);
  return (
    (sorted[Math.floor((values.length - 1) / 2)]! +
      sorted[Math.floor(values.length / 2)]!) /
    2
  );
}

export function diagnoseDiction(
  items: DictionItem[],
  located: Located[],
  features: DictionFeatures,
  profile: "mandarin" | "generic",
  limit: number,
) {
  if (!limit) return [];
  const ranked: { priority: number; finding: Finding }[] = [];
  const { hopMs, envelopeWindowMs, pitchWindowMs } = features.analysis;
  const protectedFields = [
    "lyrics",
    "phones",
    "noteGeometry",
    "pitch",
    "vocalMode",
    "timbre",
  ];
  function add(
    here: Located,
    priority: number,
    start: number,
    end: number,
    detail: Omit<Finding, "noteIndex" | "listenRangeMs" | "protectedFields">,
  ) {
    ranked.push({
      priority,
      finding: {
        ...detail,
        noteIndex: here.note.noteIndex,
        protectedFields,
        listenRangeMs: [
          Math.floor(Math.max(0, start - 80) - here.start),
          Math.ceil(Math.min(features.durationMs, end + 80) - here.start),
        ],
      },
    });
  }

  for (const [i, here] of located.entries()) {
    const next = located[i + 1];
    const { measured: m, evidence } = items[i]!;
    const { voicedEnd, soundEnd, candidate } = here;
    if (next?.head && voicedEnd !== null && m.gapMs !== null && m.gapMs < 0) {
      // Require simultaneous local evidence. Neighboring notes that only
      // overlap on the score (or inside a single analysis window) do not count.
      const both = here.frames.filter(
        (f) =>
          f.ms >= next.head!.start &&
          f.ms < voicedEnd &&
          f.ms < next.head!.end &&
          f.voiced &&
          f.friction &&
          f.high >= next.frictionGate &&
          f.rms >= here.gate,
      );
      if (both.length * hopMs > envelopeWindowMs) {
        const resolved = m.gapRangeMs![1] < 0;
        add(here, resolved ? 5 : 3, next.head.start, voicedEnd, {
          code: "voicingFrictionOverlap",
          confidence: resolved ? "medium" : "low",
          evidence: {
            nextNoteIndex: next.note.noteIndex,
            gapMs: m.gapMs,
            gapRangeMs: m.gapRangeMs,
            concurrentFrames: both.length,
            highBandDbfs: db(rms(both, "high")),
          },
          alternatives: ["intentionalConnection", "layerBleed"],
          minimalCandidate: "auditionNextInitialInIsolation",
          verifyWith: [
            "dryPair",
            "adjacentVowels",
            "repeatBoundaryMeasurement",
          ],
        });
      }
    }
    if (
      m.acousticEndMs !== null &&
      voicedEnd !== null &&
      soundEnd !== null &&
      soundEnd - voicedEnd > (pitchWindowMs + envelopeWindowMs) / 2 + hopMs
    ) {
      const tail = here.frames.filter(
        (f) =>
          f.ms > voicedEnd + envelopeWindowMs / 2 &&
          f.ms < soundEnd &&
          !f.voiced &&
          f.rms >= here.gate,
      );
      if (tail.length * hopMs > envelopeWindowMs) {
        add(here, 4, voicedEnd, soundEnd, {
          code: "postVoicingEnergy",
          confidence: "medium",
          evidence: {
            voicedEndMs: m.voicedEndMs,
            acousticEndMs: m.acousticEndMs,
            nonPeriodicFrames: tail.length,
            rmsDbfs: db(rms(tail)),
            gateDbfs: evidence.gateDbfs,
          },
          alternatives: ["releaseConsonant", "breath", "effectTail"],
          minimalCandidate: "auditionDryRelease",
          verifyWith: ["dryAndProcessedPair", "followingAttack"],
        });
      }
    }
    if (profile !== "mandarin") continue;
    if (candidate && m.codaCandidateRangeMs) {
      add(
        here,
        3,
        candidate.center - candidate.radius,
        candidate.center + candidate.radius,
        {
          code: "nasalCodaReview",
          confidence: "low",
          evidence: {
            candidateRangeMs: m.codaCandidateRangeMs,
            harmonicDistance: evidence.harmonicDistance!,
            reliablePitchFrames: evidence.reliablePitchFrames,
          },
          alternatives: ["vowelColorChange", "registerChange", "anotherVoice"],
          minimalCandidate: "auditionNucleusAndEndingSeparately",
          verifyWith: [
            "sameSingerRimeAndRegister",
            "intelligibility",
            "neighboringInitial",
          ],
        },
      );
    }
    if (
      next &&
      here.voice &&
      next.voice &&
      !next.prior.extension &&
      next.prior.initial === "none" &&
      voicedEnd === null &&
      next.voicedStart === null &&
      here.voice.end > next.start &&
      next.voice.start < next.start &&
      here.note.pitch !== undefined &&
      here.note.pitch === next.note.pitch
    ) {
      add(here, 1, next.start, next.start, {
        code: "continuousVoicing",
        confidence: "low",
        evidence: {
          nextNoteIndex: next.note.noteIndex,
          voicedFrames: evidence.voicedFrames,
          nextVoicedFrames: items[i + 1]!.evidence.voicedFrames,
        },
        alternatives: ["legato", "sharedSyllable", "unresolvedVowelChange"],
        minimalCandidate: "auditionConnectedVowels",
        verifyWith: ["dryPair", "phoneSequence"],
      });
    }
  }

  if (profile === "mandarin") {
    for (const group of peerGroups(located)) {
      if (group.length < 4) continue;
      for (const here of group) {
        const peers = group.filter(
          (other) =>
            other !== here &&
            Math.abs(other.note.pitch! - here.note.pitch!) <= 2 &&
            Math.abs((other.end - other.start) / (here.end - here.start) - 1) <=
              0.2,
        );
        if (peers.length < 3) continue;
        const values = peers.map((p) => p.vowel! - p.head!.start);
        const typical = median(values);
        const spread = median(values.map((v) => Math.abs(v - typical)));
        const duration = here.vowel! - here.head!.start;
        if (
          Math.abs(typical - duration) <=
          Math.max(3 * spread, pitchWindowMs + envelopeWindowMs)
        )
          continue;
        add(here, 3, here.head!.start, here.vowel!, {
          code: "initialDurationContrast",
          confidence: "low",
          evidence: {
            initialToVowelMs: Math.round(duration),
            peerMedianMs: Math.round(typical),
            peerCount: peers.length,
            peerMadMs: Math.round(spread),
          },
          alternatives: ["aspiration", "phraseAccent", "vowelDelay"],
          minimalCandidate: "auditionMatchedInitials",
          verifyWith: ["sameSinger", "initialIdentity", "adjacentVowels"],
        });
      }
    }
  }
  return ranked
    .sort((a, b) => b.priority - a.priority)
    .slice(0, limit)
    .map((r) => r.finding);
}
