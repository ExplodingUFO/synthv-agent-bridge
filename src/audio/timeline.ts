import { createHash } from "node:crypto";
import { BridgeError } from "../errors.js";

export interface VocalTimelineInput {
  notes: readonly { noteIndex: number; onset: number; duration: number }[];
  groupOffsetBlick: number;
  blicksPerQuarter: number;
  tempos: readonly { position: number; bpm: number }[];
  source: {
    sampleRate: number;
    /** Project time of the source interval before trimming. */
    sourceStartSeconds?: number | undefined;
    /**
     * Leading frames removed at this sample rate. Use zero for an original
     * file or when sourceStartSeconds already locates the cut.
     */
    trimFrames?: number | undefined;
    /** Length of the resulting file in frames. */
    totalFrames?: number | undefined;
  };
  /** Project time of video zero, independent of the audio file origin. */
  pvZeroProjectSeconds: number;
}

function invalid(message: string): never {
  throw new BridgeError(message, "INVALID_ARGUMENT");
}

function integer(value: number, field: string, minimum = 0): void {
  if (!Number.isSafeInteger(value) || value < minimum)
    invalid(`${field} must be a safe integer of at least ${minimum}.`);
}

function requireList(value: unknown, field: string): void {
  if (!Array.isArray(value)) invalid(`${field} must be an array.`);
}

function buildTempoMap(
  tempos: VocalTimelineInput["tempos"],
  blicksPerQuarter: number,
) {
  requireList(tempos, "tempos");
  const marks = Array.from(tempos, (mark) => {
    integer(mark?.position, "tempo position");
    if (!Number.isFinite(mark.bpm) || mark.bpm <= 0)
      invalid("Tempo must be finite and positive.");
    return { position: mark.position, bpm: mark.bpm };
  }).sort((a, b) => a.position - b.position);
  if (marks[0]?.position !== 0) invalid("A tempo at project zero is required.");

  // Integrate once in seconds. Note boundaries can arrive in any order.
  const seconds = new Float64Array(marks.length);
  function fromMark(index: number, blick: number): number {
    const mark = marks[index]!;
    const quarters = (blick - mark.position) / blicksPerQuarter;
    return seconds[index]! + (quarters * 60) / mark.bpm;
  }
  for (let i = 1; i < marks.length; i++) {
    const position = marks[i]!.position;
    if (position === marks[i - 1]!.position)
      invalid("Tempo positions must be unique.");
    seconds[i] = fromMark(i - 1, position);
    if (!Number.isFinite(seconds[i]))
      invalid("Tempo map exceeds numeric range.");
  }

  function secondsAt(blick: number): number {
    let lo = 0;
    let hi = marks.length;
    while (lo + 1 < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (marks[mid]!.position <= blick) lo = mid;
      else hi = mid;
    }
    return fromMark(lo, blick);
  }
  return { marks, secondsAt };
}

/** Map half-open note intervals without clipping or intermediate rounding. */
export function resolveVocalTimeline(input: VocalTimelineInput) {
  if (!input?.source) invalid("A source clock is required.");
  const {
    notes,
    groupOffsetBlick,
    blicksPerQuarter,
    tempos,
    source,
    pvZeroProjectSeconds,
  } = input;
  const {
    sampleRate,
    sourceStartSeconds = 0,
    trimFrames = 0,
    totalFrames,
  } = source;
  requireList(notes, "notes");
  integer(groupOffsetBlick, "groupOffsetBlick");
  integer(blicksPerQuarter, "blicksPerQuarter", 1);
  integer(sampleRate, "sampleRate", 1);
  integer(trimFrames, "trimFrames");
  if (totalFrames !== undefined) integer(totalFrames, "totalFrames");
  if (!Number.isFinite(sourceStartSeconds) || sourceStartSeconds < 0)
    invalid("sourceStartSeconds must be finite and nonnegative.");
  if (!Number.isFinite(pvZeroProjectSeconds))
    invalid("pvZeroProjectSeconds must be finite.");

  const { marks, secondsAt } = buildTempoMap(tempos, blicksPerQuarter);
  const clock = {
    groupOffsetBlick,
    blicksPerQuarter,
    pvZeroProjectSeconds,
    sampleRate,
    sourceStartSeconds,
    trimFrames,
    fileZeroProjectSeconds: sourceStartSeconds + trimFrames / sampleRate,
    totalFrames: totalFrames ?? null,
  };

  function point(groupBlick: number) {
    const projectBlick = groupOffsetBlick + groupBlick;
    integer(projectBlick, "projectBlick");
    const projectSeconds = secondsAt(projectBlick);
    const pvSeconds = projectSeconds - pvZeroProjectSeconds;
    const frame = Math.round(
      (projectSeconds - sourceStartSeconds) * sampleRate,
    );
    const fileFrame = frame - trimFrames;
    if (
      !Number.isFinite(pvSeconds) ||
      !Number.isSafeInteger(frame) ||
      !Number.isSafeInteger(fileFrame)
    )
      invalid("A mapped boundary exceeds numeric range.");
    return {
      groupBlick,
      projectBlick,
      projectSeconds,
      pvSeconds,
      fileFrame: fileFrame === 0 ? 0 : fileFrame,
    };
  }

  // Hash only clock inputs and note geometry, never unrelated host fields.
  const hash = createHash("sha256").update(
    JSON.stringify(["vocal-timeline-v1", clock, marks]),
  );
  const seen = new Set<number>();
  const outOfRangeNoteIndices: number[] = [];
  const items = Array.from(notes, (note) => {
    integer(note?.noteIndex, "noteIndex", 1);
    const { noteIndex, onset, duration } = note;
    if (seen.has(noteIndex)) invalid("Note indices must be unique.");
    seen.add(noteIndex);
    integer(onset, "onset");
    integer(duration, "duration", 1);
    const start = point(onset);
    const end = point(onset + duration);
    if (
      start.fileFrame < 0 ||
      (totalFrames !== undefined && end.fileFrame > totalFrames)
    )
      outOfRangeNoteIndices.push(noteIndex);
    hash.update(`${noteIndex},${onset},${duration}\n`);
    return { noteIndex, start, end };
  });
  return {
    clock,
    items,
    outOfRangeNoteIndices,
    timelineFingerprint: hash.digest("hex"),
  };
}
