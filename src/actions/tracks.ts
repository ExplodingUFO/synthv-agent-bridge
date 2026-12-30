import * as z from "zod/v4";
import type { ActionDependencies } from "./index.js";
import {
  indexSchema,
  midiPitchSchema,
  fingerprintSchema,
  trackGuardShape,
} from "./schemas.js";

export const TRACK_DISPLAY_COLOR_PATTERN =
  /^(?:#[0-9A-Fa-f]{6}|#?[0-9A-Fa-f]{8})$/;

const displayColorSchema = z
  .string()
  .regex(TRACK_DISPLAY_COLOR_PATTERN)
  .describe(
    "Track color as #RRGGBB or AARRGGBB. #RRGGBB is normalized to opaque SynthV AARRGGBB.",
  );

const trackMixerInputSchema = z
  .object({
    ...trackGuardShape,
    expectedMixer: z
      .object({
        gainDecibel: z.number(),
        pan: z.number(),
        muted: z.boolean(),
        solo: z.boolean(),
      })
      .optional()
      .describe("Filled by a mixer Context. Omit when passing contextId."),
    gainDecibel: z.number().min(-24).max(24).optional(),
    pan: z.number().min(-1).max(1).optional(),
    muted: z.boolean().optional(),
    solo: z.boolean().optional(),
  })
  .refine(
    (value: Record<string, unknown>) =>
      ["gainDecibel", "pan", "muted", "solo"].some(
        (field) => value[field] !== undefined,
      ),
    { message: "At least one mixer field must be changed." },
  );

export function registerTracks({ actions, client }: ActionDependencies): void {
  actions.define(
    "list_tracks",
    {
      title: "List SynthV Tracks",
      description:
        "List a bounded page of tracks with 1-based storage indices, display order, group counts, note counts, and mixer state.",
      inputSchema: z.object({
        countOnly: z
          .boolean()
          .optional()
          .describe(
            "Only return the total. Avoid scanning items or allocating Contexts.",
          ),
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(1000).default(128),
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (input) => client.send("list_tracks", input),
  );

  actions.define(
    "add_track",
    {
      title: "Add SynthV Track",
      description: "Create a vocal track with a main note group.",
      inputSchema: z.object({
        name: z.string().min(1).max(200).default("New Track"),
        displayColor: displayColorSchema.optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => client.send("add_track", input),
  );

  actions.define(
    "update_track",
    {
      title: "Update SynthV Track",
      description:
        "Rename or recolor a track, or control whether it is included by the Render Panel.",
      inputSchema: z.object({
        ...trackGuardShape,
        name: z.string().min(1).max(200).optional(),
        displayColor: displayColorSchema.optional(),
        bounced: z.boolean().optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => client.send("update_track", input),
  );

  actions.define(
    "clone_track",
    {
      title: "Clone SynthV Track",
      description:
        "Create an isolated Track clone whose vocal GroupContent targets are UUID-separated. Non-main vocal Groups require explicit detachment and manual Vocal review because the official API cannot read or verify their Vocal identities.",
      inputSchema: z.object({
        cloneIntent: z.enum(["isolated"]),
        ...trackGuardShape,
        name: z.string().min(1).max(200).optional(),
        displayColor: displayColorSchema.optional(),
        bounced: z.boolean().optional(),
        clearNotes: z.boolean().default(false),
        transposeSemitones: z.number().int().min(-127).max(127).default(0),
        nonMainGroupPolicy: z
          .enum(["reject", "detach"])
          .default("reject")
          .describe(
            "Reject tracks with non-main vocal Groups by default. detach clones their content into independent library Groups, but their Vocal assignments must be reviewed manually.",
          ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => client.send("clone_track", input),
  );

  actions.define(
    "clone_track_shell",
    {
      title: "Create Vocal Template Track",
      description:
        "Clone only a source track's host-owned main Vocal context into a new empty track. Notes, pitch controls, known automation, and every non-main Group are removed before insertion. The official API cannot reveal the Vocal database identity, so the result reports host-clone inheritance without naming the Vocal.",
      inputSchema: z.object({
        cloneIntent: z.enum(["shell"]),
        ...trackGuardShape,
        name: z.string().min(1).max(200).optional(),
        groupName: z.string().min(1).max(200).optional(),
        displayColor: displayColorSchema.optional(),
        bounced: z.boolean().default(false),
        copyMixer: z
          .boolean()
          .default(false)
          .describe(
            "Copy the source mixer when true; otherwise reset gain, pan, mute, and solo.",
          ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => client.send("clone_track_shell", input),
  );

  actions.define(
    "delete_track",
    {
      title: "Delete SynthV Track",
      description:
        "Delete one fingerprint-verified track. The bridge refuses to delete the project's final track.",
      inputSchema: z.object(trackGuardShape),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => client.send("delete_track", input),
  );

  actions.define(
    "get_track_mixer",
    {
      title: "Get SynthV Track Mixer",
      description:
        "Read gain, pan, mute, and solo state for one track, plus read-only track FX parameters (fx) on SynthV 2.3.0+.",
      inputSchema: z.object({
        trackIndex: indexSchema,
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (input) => client.send("get_track_mixer", input),
  );

  actions.define(
    "set_track_mixer",
    {
      title: "Set SynthV Track Mixer",
      description:
        "Set one or more mixer fields. Gain is limited to -24..24 dB and pan to -1..1. Use a fresh get_track_mixer Context to detect subsequent manual adjustments.",
      inputSchema: trackMixerInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => client.send("set_track_mixer", input),
  );

  actions.define(
    "create_harmony_track",
    {
      title: "Create SynthV Harmony Track",
      description:
        "Clone a fingerprint-verified vocal track, transpose its notes, keep pitches inside an optional voice range by octave displacement, and set the cloned track mixer in one undo record. Non-main vocal Groups require the same explicit detach-and-review policy as clone_track.",
      inputSchema: z.object({
        sourceTrackIndex: indexSchema,
        sourceTrackFingerprint: fingerprintSchema,
        name: z.string().min(1).max(200).optional(),
        intervalSemitones: z
          .number()
          .int()
          .min(-36)
          .max(36)
          .refine((v) => v !== 0),
        minimumPitch: midiPitchSchema.default(0),
        maximumPitch: midiPitchSchema.default(127),
        rangePolicy: z.enum(["reject", "octave"]).default("octave"),
        nonMainGroupPolicy: z.enum(["reject", "detach"]).default("reject"),
        gainDecibel: z.number().finite().min(-24).max(24).optional(),
        pan: z.number().finite().min(-1).max(1).optional(),
        displayColor: displayColorSchema.optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => client.send("create_harmony_track", input),
  );
}
