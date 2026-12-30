import { resolveVocalTimeline } from "../audio/timeline.js";
import { readMappedWave } from "../audio/wave.js";
import { pitchDefaults } from "../audio/voice-types.js";
import { trackVocalPitch } from "../audio/pitch.js";
import { measureDiction, type DictionSyllable } from "../audio/diction.js";
import { comparePerformancesWithQuality } from "../audio/reference-quality.js";
import { ensure, digest, type Phrase } from "./phrase.js";
import type { AnalysisRequest, MappedSource } from "./contract.js";

export const analysisVersion = "diction-1";
type MapResult = ReturnType<typeof resolveVocalTimeline>;

export async function readSection(
  phrase: Phrase,
  source: MappedSource,
  pvZeroProjectSeconds: number,
  paddingSeconds?: number,
) {
  const { fileStartSeconds, sourceStartSeconds, trimFrames } = source;
  ensure(
    fileStartSeconds === undefined ||
      (sourceStartSeconds === undefined && trimFrames === undefined),
    "Use the file origin or the pre-trim interval and trim count, never both.",
    "TIMELINE_UNRESOLVED",
  );
  let resolved: MapResult | undefined;
  const wave = await readMappedWave(
    source.filePath,
    (sampleRate, totalFrames) => {
      const timeline = resolveVocalTimeline({
        ...phrase.score,
        pvZeroProjectSeconds,
        source: {
          sampleRate,
          totalFrames,
          sourceStartSeconds: fileStartSeconds ?? sourceStartSeconds,
          trimFrames,
        },
      });
      resolved = timeline;
      const { items, outOfRangeNoteIndices } = timeline;
      for (const [i, note] of (phrase.live?.host.notes ?? []).entries()) {
        const item = items[i]!;
        ensure(
          Math.abs(note.absoluteOnsetSeconds - item.start.projectSeconds) *
            sampleRate <=
            1 &&
            Math.abs(note.absoluteEndSeconds - item.end.projectSeconds) *
              sampleRate <=
              1,
          "The live tempo map and host note times disagree.",
          "TIMELINE_UNRESOLVED",
        );
      }
      if (paddingSeconds === undefined)
        return { startSeconds: 0, endSeconds: 1 / sampleRate };
      ensure(
        !outOfRangeNoteIndices.some((i) => phrase.selected.includes(i)),
        "The WAV does not cover the selection. Check its project origin, trim and duration.",
        "TIMELINE_UNRESOLVED",
      );
      const pad = Math.round(sampleRate * paddingSeconds);
      const startFrame = Math.max(
        0,
        Math.min(...items.map((i) => i.start.fileFrame)) - pad,
      );
      const endFrame = Math.min(
        totalFrames,
        Math.max(...items.map((i) => i.end.fileFrame)) + pad,
      );
      return {
        startSeconds: startFrame / sampleRate,
        endSeconds: endFrame / sampleRate,
      };
    },
    source.expectedFileFingerprint,
  );
  const timeline = resolved!;
  const manifest = {
    sourceKind: source.sourceKind,
    effects: source.effects,
    renderId: source.renderId ?? null,
    renderStrategy: "existingWav",
    sourceFingerprint: wave.fileFingerprint,
    stateId: phrase.stateId,
    channels: wave.pcm.length,
    sampleRate: wave.sampleRate,
    totalFrames: wave.totalFrames,
    ...(paddingSeconds === undefined
      ? {}
      : { startFrame: wave.startFrame, endFrameExclusive: wave.endFrame }),
    timelineFingerprint: timeline.timelineFingerprint,
    clock: timeline.clock,
    cache: "notReused",
  };
  return { manifest, timeline, wave };
}
type Section = Awaited<ReturnType<typeof readSection>>;
function syllables(phrase: Phrase, section: Section) {
  const result: (DictionSyllable & { noteIndices: number[]; text: string })[] =
    [];
  const { startFrame, endFrame, sampleRate } = section.wave;
  for (const [i, { start, end }] of section.timeline.items.entries()) {
    if (end.fileFrame <= startFrame || start.fileFrame >= endFrame) continue;
    const n = phrase.score.notes[i]!;
    const previous = result.at(-1);
    const endSeconds =
      (Math.min(endFrame, end.fileFrame) - startFrame) / sampleRate;
    if (
      n.continuation &&
      previous &&
      previous.noteIndices.at(-1) === n.noteIndex - 1
    ) {
      previous.noteIndices.push(n.noteIndex);
      previous.endSeconds = endSeconds;
      if (n.pitch !== previous.pitch) delete previous.pitch;
    } else {
      result.push({
        noteIndex: n.noteIndex,
        noteIndices: [n.noteIndex],
        phones: n.phones,
        text: n.lyrics,
        // Window clipping limits observations, never the original onset clock.
        startSeconds: (start.fileFrame - startFrame) / sampleRate,
        endSeconds,
        ...(n.pitch === undefined ? {} : { pitch: n.pitch }),
      });
    }
  }
  return result;
}

function compareReference(
  a: Section,
  b: Section,
  { matchScope, referenceKind }: NonNullable<AnalysisRequest["reference"]>,
) {
  // Both clocks are independently rounded to native sample frames.
  const options = { ...pitchDefaults, hopMs: 10 };
  const origin = (s: Section) =>
    s.manifest.clock.fileZeroProjectSeconds +
    s.wave.startFrame / s.wave.sampleRate;
  const end = (s: Section) =>
    s.manifest.clock.fileZeroProjectSeconds +
    s.wave.endFrame / s.wave.sampleRate;
  const first = Math.max(origin(a), origin(b)),
    last = Math.min(end(a), end(b));
  ensure(
    last > first,
    "Lead and reference windows do not intersect.",
    "TIMELINE_UNRESOLVED",
  );
  const track = (s: Section) =>
    trackVocalPitch(
      s.wave.pcm.map((c) =>
        c.subarray(
          Math.round((first - origin(s)) * s.wave.sampleRate),
          Math.round((last - origin(s)) * s.wave.sampleRate),
        ),
      ),
      s.wave.sampleRate,
      options,
    );
  const { quality, alignmentEvidence, rawAndFiltered } =
    comparePerformancesWithQuality(track(a), track(b), {
      matchScope,
      referenceKind,
      alignment: "timeline",
      maxShiftSeconds: 0.5,
      hopMs: options.hopMs,
    });
  return {
    referenceQuality: quality,
    alignmentEvidence,
    rawAndFiltered,
    referenceWindow: { startSeconds: first, endSeconds: last },
  };
}

export function measureSection(
  phrase: Phrase,
  lead: Section,
  input: AnalysisRequest,
) {
  const targets = syllables(phrase, lead);
  const selectedChannel = input.forcedAlignment?.channel;
  if (selectedChannel)
    ensure(selectedChannel <= lead.wave.pcm.length, "Missing vocal channel.");
  const channels = selectedChannel
    ? [lead.wave.pcm[selectedChannel - 1]!]
    : lead.wave.pcm;
  const {
    items,
    pitches,
    diagnostics,
    analysis: settings,
  } = measureDiction(channels, lead.wave.sampleRate, targets, {
    languageProfile: input.languageProfile,
    hopMs: input.hopMs,
    maxFindings: input.maxFindings,
  });
  return {
    settings,
    pitches,
    diagnostics,
    items: items.map((entry, i) => {
      const target = targets[i]!;
      const members = phrase.score.notes.filter((n) =>
        target.noteIndices.includes(n.noteIndex),
      );
      const anchor = lead.timeline.items.find(
        (t) => t.noteIndex === target.noteIndex,
      )!.start;
      return {
        ...entry,
        noteIndices: target.noteIndices,
        text: target.text,
        anchor,
        inSelection: target.noteIndices.some((n) =>
          phrase.selected.includes(n),
        ),
        authored: members.map((n) => ({
          noteIndex: n.noteIndex,
          phonemeAttributes: n.phonemeAttributes,
        })),
        computed: {
          phones: target.phones,
          source: phrase.live ? "host" : "provided",
          status: target.phones.length ? "available" : "unknown",
        },
        reviewed: null,
        inspectWith: [
          targets[i - 1]?.noteIndex,
          targets[i + 1]?.noteIndex,
        ].filter((n) => n !== undefined),
      };
    }),
  };
}

export async function alignSection(
  phrase: Phrase,
  lead: Section,
  input: AnalysisRequest,
  measured: ReturnType<typeof measureSection>,
) {
  if (!input.forcedAlignment) return;
  const { forceAlign } = await import("../alignment/align.js");
  return forceAlign(
    lead.wave,
    syllables(phrase, lead),
    input.forcedAlignment,
    measured.items.map((item) => item.boundaries.acousticEnd?.rangeMs[1]),
    lead.timeline.timelineFingerprint,
  );
}

export async function analyzePhrase(phrase: Phrase, input: AnalysisRequest) {
  const read = (source: MappedSource) =>
    readSection(
      phrase,
      source,
      input.pvZeroProjectSeconds,
      input.paddingSeconds,
    );
  const lead = await read(input.lead);
  const ref = input.reference ? await read(input.reference) : undefined;
  const comparison = ref
    ? compareReference(ref, lead, input.reference!)
    : undefined;
  const measured = measureSection(phrase, lead, input);
  const aligned = await alignSection(phrase, lead, input, measured);
  const selectedMeasures = new Set(
    input.measure?.flatMap(
      (group) =>
        ({
          attack: ["consonantOnset", "consonantStatus", "attackRise"],
          nucleus: ["vowelOnset", "stableVowelStart", "nucleusEnd"],
          nasalCoda: ["codaOnset", "codaStatus", "codaCandidateRange"],
          release: ["voicedEnd", "acousticEnd", "releaseFall"],
          overlap: [
            "nextConsonantOnset",
            "gap",
            "gapRange",
            "gapFrom",
            "gapTo",
          ],
          pitchReliability: ["stablePitchCoverage", "glideIn", "glideOut"],
        })[group],
    ),
  );
  const { offset, limit } = input;
  ensure(
    offset < measured.items.length,
    "Page offset exceeds the measured syllables.",
  );
  if (offset > 0)
    ensure(
      input.lead.expectedFileFingerprint &&
        (!input.reference || input.reference.expectedFileFingerprint),
      "Pin every WAV fingerprint on subsequent pages.",
      "SOURCE_MISMATCH",
    );
  const state = {
    phrase,
    aligned,
    input: {
      ...input,
      // Trials compare raw model boundaries on a different render. Human
      // marks are valid only for the original WAV and must never follow it.
      ...(input.forcedAlignment?.calibration
        ? { forcedAlignment: { ...input.forcedAlignment, calibration: undefined } }
        : {}),
      lead: {
        ...input.lead,
        expectedFileFingerprint: lead.wave.fileFingerprint,
      },
      ...(ref
        ? {
            reference: {
              ...input.reference!,
              expectedFileFingerprint: ref.wave.fileFingerprint,
            },
          }
        : {}),
    },
    startSeconds:
      lead.timeline.clock.fileZeroProjectSeconds +
      lead.wave.startFrame / lead.wave.sampleRate,
    endSeconds:
      lead.timeline.clock.fileZeroProjectSeconds +
      lead.wave.endFrame / lead.wave.sampleRate,
  };
  const revision = digest([
    analysisVersion,
    lead.manifest,
    ref?.manifest,
    input.hopMs,
    input.languageProfile,
    ...(aligned
      ? [
          input.forcedAlignment,
          aligned.summary.modelFingerprint,
          aligned.summary.vocabularyFingerprint,
        ]
      : []),
  ]);
  const host = phrase.live?.host;
  const page = measured.items.slice(offset, offset + limit).map((item, i) => {
    const {
      measured: values,
      boundaries,
      evidence,
      anchor,
      authored,
      ...rest
    } = item;
    const wanted = (field: string) =>
      !input.measure || selectedMeasures.has(field.replace(/Ms$/u, ""));
    const displayed = Object.fromEntries(
      Object.entries(values).filter(([field]) => wanted(field)),
    );
    return {
      ...rest,
      ...(aligned ? { alignedPhones: aligned.words[offset + i]!.phones } : {}),
      measured: displayed,
      ...(input.responseMode === "full"
        ? { anchor, authored, evidence, boundaries }
        : {
            projectSeconds: anchor.projectSeconds,
            pvSeconds: anchor.pvSeconds,
            confidence: Object.fromEntries(
              Object.entries(boundaries)
                .filter(([key]) => wanted(key))
                .map(([key, v]) => [key, v.confidence]),
            ),
          }),
    };
  });
  const reviewRegions = measured.items
    .flatMap((item, i) => {
      const { gapRangeMs, codaStatus, voicedEndMs, nextConsonantOnsetMs } =
        item.measured;
      if (!item.inSelection) return [];
      const uncertainJoin =
        gapRangeMs && gapRangeMs[0] <= 0 && gapRangeMs[1] >= 0;
      if (!uncertainJoin && codaStatus !== "uncertain") return [];
      const end =
        measured.items[i + 1]?.anchor.projectSeconds ?? state.endSeconds;
      return [
        {
          noteIndex: item.noteIndex,
          inspectWith: item.inspectWith,
          reason: uncertainJoin
            ? "overlapUnresolved"
            : "nasalBoundaryUnresolved",
          voicedEndMs,
          nextConsonantOnsetMs,
          gapRangeMs,
          startSeconds: Math.max(
            state.startSeconds,
            item.anchor.projectSeconds - input.paddingSeconds,
          ),
          endSeconds: Math.min(state.endSeconds, end + input.paddingSeconds),
          nextAction: "listenBeforeEditing",
        },
      ];
    })
    .sort(
      (a, b) =>
        Number(b.reason === "overlapUnresolved") -
        Number(a.reason === "overlapUnresolved"),
    )
    .slice(0, input.maxFindings);
  const response = {
    analysisVersion,
    revision,
    source: lead.manifest,
    ...(ref ? { reference: ref.manifest } : {}),
    ...comparison,
    scope: {
      mode: host ? "live" : "offline",
      trackIndex: host?.trackIndex,
      groupIndex: host?.groupIndex,
      noteIndices: phrase.selected,
      contextIndices: phrase.score.notes.map((n) => n.noteIndex),
    },
    timebase: "millisecondsFromNoteOnset",
    settings: measured.settings,
    ...(aligned ? { forcedAlignment: aligned.summary } : {}),
    diagnostics: measured.diagnostics,
    page: {
      offset,
      total: measured.items.length,
      nextOffset:
        offset + limit < measured.items.length ? offset + limit : null,
    },
    items: page,
    reviewRegions,
    requiresReview: true,
    changes: [],
  };
  return { response, state };
}
export type AnalysisState = Awaited<ReturnType<typeof analyzePhrase>>["state"];
