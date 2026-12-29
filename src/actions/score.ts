import path from "node:path";
import * as z from "zod/v4";
import { BridgeError, toPublicError } from "../errors.js";
import {
  importScoreSnapshotMonophonic,
  inspectScoreSnapshot,
  readLocalScoreSnapshot,
  ScoreImportError,
  type MidiSelection,
  type LocalScoreInspection,
  type MusicXmlSelection,
  type LocalScoreImportResult,
  type ScorePreview,
} from "../score-import.js";
import type { ActionDependencies } from "./index.js";
import { indexSchema, blickSchema, groupLocatorShape } from "./schemas.js";

const MAX_LOCAL_SCORE_BYTES = 16 * 1024 * 1024;

const MAX_IMPORTED_SCORE_NOTES = 512;

const localScoreFileSchema = z
  .string()
  .min(1)
  .max(32_767)
  .refine((value) => path.isAbsolute(value), {
    message: "filePath must be an absolute local path.",
  });

const localScoreSelectionShape = {
  partIndex: indexSchema.optional().describe("1-based MusicXML part index."),
  partId: z.string().min(1).max(500).optional(),
  voice: z.string().min(1).max(100).optional(),
  staff: indexSchema.optional(),
  midiTrackIndex: indexSchema
    .optional()
    .describe(
      "1-based SMF track index; this is separate from SynthV trackIndex.",
    ),
  midiChannel: z.number().int().min(1).max(16).optional(),
};

const localScoreConversionShape = {
  onsetBlickOffset: blickSchema.default(0),
  transposeSemitones: z.number().int().min(-127).max(127).default(0),
  defaultLyric: z.string().max(400).default("la"),
};

const localScoreReadShape = {
  filePath: localScoreFileSchema,
  maxFileBytes: z
    .number()
    .int()
    .min(1)
    .max(64 * 1024 * 1024)
    .default(MAX_LOCAL_SCORE_BYTES),
};

interface LocalScoreSelectionInput {
  readonly partIndex?: number | undefined;
  readonly partId?: string | undefined;
  readonly voice?: string | undefined;
  readonly staff?: number | undefined;
  readonly midiTrackIndex?: number | undefined;
  readonly midiChannel?: number | undefined;
}

function scoreSelection(
  inspection: LocalScoreInspection,
  input: LocalScoreSelectionInput,
): MusicXmlSelection | MidiSelection {
  const hasMusicXmlSelection =
    input.partIndex !== undefined ||
    input.partId !== undefined ||
    input.voice !== undefined ||
    input.staff !== undefined;
  const hasMidiSelection =
    input.midiTrackIndex !== undefined || input.midiChannel !== undefined;

  if (inspection.format === "musicxml") {
    if (hasMidiSelection) {
      throw new ScoreImportError(
        "INVALID_SCORE_SELECTION",
        "MusicXML selection cannot use midiTrackIndex or midiChannel.",
      );
    }
    return {
      ...(input.partIndex === undefined ? {} : { partIndex: input.partIndex }),
      ...(input.partId === undefined ? {} : { partId: input.partId }),
      ...(input.voice === undefined ? {} : { voice: input.voice }),
      ...(input.staff === undefined ? {} : { staff: input.staff }),
    };
  }

  if (hasMusicXmlSelection) {
    throw new ScoreImportError(
      "INVALID_SCORE_SELECTION",
      "MIDI selection cannot use MusicXML part, voice, or staff fields.",
    );
  }
  const nonEmptyTracks = inspection.tracks.filter(
    (track) => track.noteCount > 0,
  );
  if (input.midiTrackIndex === undefined && nonEmptyTracks.length > 1) {
    throw new ScoreImportError(
      "INVALID_SCORE_SELECTION",
      "MIDI contains multiple non-empty tracks; choose midiTrackIndex from inspect_score_file.",
      {
        availableTracks: nonEmptyTracks.map((track) => ({
          midiTrackIndex: track.trackIndex,
          name: track.name,
          noteCount: track.noteCount,
        })),
      },
    );
  }
  const trackIndex =
    input.midiTrackIndex ??
    nonEmptyTracks[0]?.trackIndex ??
    inspection.tracks[0]?.trackIndex;
  if (trackIndex === undefined) {
    throw new ScoreImportError(
      "NO_NOTES",
      "MIDI file contains no selectable track.",
    );
  }
  const selectedTrack = inspection.tracks.find(
    (track) => track.trackIndex === trackIndex,
  );
  const activeChannels =
    selectedTrack?.channels.filter((channel) => channel.noteCount > 0) ?? [];
  if (input.midiChannel === undefined && activeChannels.length > 1) {
    throw new ScoreImportError(
      "INVALID_SCORE_SELECTION",
      "Selected MIDI track contains multiple active channels; choose midiChannel from inspect_score_file.",
      {
        midiTrackIndex: trackIndex,
        availableChannels: activeChannels.map((channel) => channel.channel),
      },
    );
  }
  const channel =
    input.midiChannel ??
    (activeChannels.length === 1 ? activeChannels[0]?.channel : undefined);
  return channel === undefined ? { trackIndex } : { trackIndex, channel };
}

function compactScorePreview(
  preview: ScorePreview,
  noteLimit: number,
): Record<string, unknown> {
  return {
    ...preview,
    notes: preview.notes.slice(0, noteLimit),
    returnedNoteCount: Math.min(preview.noteCount, noteLimit),
    notesTruncated: preview.noteCount > noteLimit,
  };
}

function compactScoreImport(
  imported: LocalScoreImportResult,
  noteLimit: number,
): Record<string, unknown> {
  return {
    format: imported.format,
    sourcePath: imported.sourcePath,
    sourceSize: imported.sourceSize,
    container: imported.container,
    fileFingerprint: imported.fileFingerprint,
    selection: imported.selection,
    preview: compactScorePreview(imported.preview, noteLimit),
    tempoPointCount: imported.tempoMap.length,
    tempoMap: imported.tempoMap.slice(0, 256),
    tempoMapTruncated: imported.tempoMap.length > 256,
    warnings: imported.warnings,
  };
}

function asScoreBridgeError(error: unknown): unknown {
  return error instanceof ScoreImportError
    ? new BridgeError(error.message, error.code, error.details)
    : error;
}

export function registerScore({ actions, client }: ActionDependencies): void {
  actions.define(
    "inspect_score_file",
    {
      title: "Inspect Local MusicXML or MIDI",
      description:
        "Read one explicitly supplied local MusicXML (.xml, .musicxml, or .mxl) or SMF MIDI (.mid or .midi) file without editing SynthV. Returns a SHA-256 file guard, 1-based selectable parts/voices/staves or tracks/channels, and a bounded monophonic note preview. URLs and .svp files are rejected; XML entities are never resolved.",
      inputSchema: z.object({
        ...localScoreReadShape,
        ...localScoreSelectionShape,
        ...localScoreConversionShape,
        previewNoteLimit: z.number().int().min(1).max(512).default(64),
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const snapshot = await readLocalScoreSnapshot(input.filePath, {
          maxFileBytes: input.maxFileBytes,
        });
        const inspection = inspectScoreSnapshot(snapshot, {
          onsetBlickOffset: input.onsetBlickOffset,
        });
        let selectedPreview: Record<string, unknown> | undefined;
        let previewError: ReturnType<typeof toPublicError> | undefined;
        try {
          const selection = scoreSelection(inspection, input);
          const imported = importScoreSnapshotMonophonic(
            snapshot,
            selection,
            snapshot.fileFingerprint,
            {
              onsetBlickOffset: input.onsetBlickOffset,
              transposeSemitones: input.transposeSemitones,
              defaultLyric: input.defaultLyric,
            },
          );
          selectedPreview = compactScoreImport(
            imported,
            input.previewNoteLimit,
          );
        } catch (error) {
          previewError = toPublicError(asScoreBridgeError(error));
        }
        return {
          ...inspection,
          writesProject: false,
          sourceTempoAppliedToProject: false,
          ...(selectedPreview === undefined ? {} : { selectedPreview }),
          ...(previewError === undefined ? {} : { previewError }),
        };
      } catch (error) {
        throw asScoreBridgeError(error);
      }
    },
  );

  actions.define(
    "import_monophonic_score",
    {
      title: "Import Local Monophonic Score",
      description:
        "Convert one inspected, rights-cleared local MusicXML or SMF MIDI lane into Group-local SynthV notes and apply it through the ordinary guarded add_notes path in exactly one undo record. The SHA-256 guard must still match; ambiguous selection, overlap/polyphony, unsafe XML, more than 512 notes, URLs, and .svp files are rejected before any project write. Source tempo is reported but never silently applied to the project.",
      inputSchema: z.object({
        ...groupLocatorShape,
        ...localScoreReadShape,
        ...localScoreSelectionShape,
        ...localScoreConversionShape,
        expectedFileFingerprint: z
          .string()
          .regex(/^sha256:[0-9a-f]{64}$/u)
          .describe("Fresh fileFingerprint returned by inspect_score_file."),
        rightsConfirmed: z
          .literal(true)
          .describe(
            "Confirm that the user is authorized to import this local score.",
          ),
        grouping: z
          .enum(["target", "ensureNonMain"])
          .default("ensureNonMain")
          .describe(
            "ensureNonMain safely creates an editable non-main Group when the target is the track main Group.",
          ),
        groupName: z.string().min(1).max(200).optional(),
        sharedGroupPolicy: z
          .enum(["reject", "allowAllReferences"])
          .default("reject"),
        expectedReferenceCount: z.number().int().min(1).optional(),
        previewNoteLimit: z.number().int().min(1).max(512).default(64),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const snapshot = await readLocalScoreSnapshot(input.filePath, {
          maxFileBytes: input.maxFileBytes,
          expectedFileFingerprint: input.expectedFileFingerprint,
        });
        const inspection = inspectScoreSnapshot(snapshot, {
          onsetBlickOffset: input.onsetBlickOffset,
        });
        const selection = scoreSelection(inspection, input);
        const imported = importScoreSnapshotMonophonic(
          snapshot,
          selection,
          input.expectedFileFingerprint,
          {
            onsetBlickOffset: input.onsetBlickOffset,
            transposeSemitones: input.transposeSemitones,
            defaultLyric: input.defaultLyric,
          },
        );
        if (imported.notes.length > MAX_IMPORTED_SCORE_NOTES) {
          throw new BridgeError(
            `The selected score lane contains ${imported.notes.length} notes; SynthV imports are limited to ${MAX_IMPORTED_SCORE_NOTES} notes per undo record.`,
            "SCORE_NOTE_LIMIT_EXCEEDED",
            {
              noteCount: imported.notes.length,
              maximum: MAX_IMPORTED_SCORE_NOTES,
              requiredAction:
                "Select a smaller source lane or split the legal source file before importing.",
            },
          );
        }
        const hostResult = await client.send("add_notes", {
          trackIndex: input.trackIndex,
          groupIndex: input.groupIndex,
          ...(input.groupUuid === undefined
            ? {}
            : { groupUuid: input.groupUuid }),
          notes: imported.notes.map((note, index, notes) => {
            const previous = notes[index - 1];
            return previous && previous.onset + previous.duration < note.onset
              ? { ...note, restBefore: true }
              : note;
          }),
          grouping: input.grouping,
          ...(input.groupName === undefined
            ? {}
            : { groupName: input.groupName }),
          sharedGroupPolicy: input.sharedGroupPolicy,
          ...(input.expectedReferenceCount === undefined
            ? {}
            : {
                expectedReferenceCount: input.expectedReferenceCount,
              }),
        });
        const hostRecord =
          typeof hostResult === "object" &&
          hostResult !== null &&
          !Array.isArray(hostResult)
            ? (hostResult as Record<string, unknown>)
            : { hostResult };
        return {
          ...hostRecord,
          sourceScore: compactScoreImport(imported, input.previewNoteLimit),
          sourceTempoAppliedToProject: false,
        };
      } catch (error) {
        throw asScoreBridgeError(error);
      }
    },
  );
}
