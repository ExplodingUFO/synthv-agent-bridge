import * as z from "zod/v4";
import type { ActionDependencies } from "./index.js";
import {
  indexSchema,
  blickSchema,
  durationSchema,
  fingerprintSchema,
  groupUuidSchema,
  groupLocatorShape,
  trackGuardShape,
  noteCreateSchema,
} from "./schemas.js";

const libraryGroupLocatorShape = {
  libraryIndex: indexSchema.optional(),
  groupUuid: groupUuidSchema.optional(),
  expectedFingerprint: fingerprintSchema.optional(),
};

export function registerGroups({ actions, client }: ActionDependencies): void {
  actions.define(
    "list_note_groups",
    {
      title: "List SynthV Note-Group Library",
      description:
        "List reusable groups with note, pitch-control and reference counts. Include reference positions to inspect shared impact. Keep the group page fixed when advancing referenceOffset.",
      inputSchema: z.object({
        countOnly: z
          .boolean()
          .optional()
          .describe(
            "Only return the total. Avoid scanning items or allocating Contexts.",
          ),
        includeReferences: z
          .boolean()
          .optional()
          .describe(
            "Include the track and timeline positions sharing each Group.",
          ),
        referenceOffset: z.number().int().nonnegative().optional(),
        referenceLimit: z.number().int().positive().max(1000).optional(),
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(1000).default(128),
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (input) => client.send("list_note_groups", input),
  );

  actions.define(
    "create_note_group",
    {
      title: "Create SynthV Library Note Group",
      description:
        "Create a reusable note group in the project library, optionally populated with notes, as one undo record.",
      inputSchema: z.object({
        name: z.string().min(1).max(200).default("New Group"),
        suggestedIndex: indexSchema.optional(),
        notes: z.array(noteCreateSchema).max(512).default([]),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => client.send("create_note_group", input),
  );

  actions.define(
    "clone_note_group",
    {
      title: "Clone SynthV Note Group",
      description:
        "Deep-clone either a track group or a library group into the reusable note-group library.",
      inputSchema: z.object({
        ...libraryGroupLocatorShape,
        trackIndex: indexSchema.optional(),
        groupIndex: indexSchema.optional(),
        name: z.string().min(1).max(200).optional(),
        suggestedIndex: indexSchema.optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => client.send("clone_note_group", input),
  );

  actions.define(
    "delete_note_group",
    {
      title: "Delete SynthV Library Note Group",
      description:
        "Delete one fingerprint-verified library group and all references that point to it.",
      inputSchema: z.object(libraryGroupLocatorShape),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => client.send("delete_note_group", input),
  );

  actions.define(
    "add_group_reference",
    {
      title: "Add SynthV Group Reference",
      description:
        "Place a reusable library group on a track with timing, transpose, mute, visible range, and voice settings.",
      inputSchema: z.object({
        ...trackGuardShape,
        targetGroupUuid: groupUuidSchema.optional(),
        targetLibraryIndex: indexSchema.optional(),
        targetFingerprint: fingerprintSchema.optional(),
        timeOffset: blickSchema.optional(),
        pitchOffset: z.number().int().min(-127).max(127).optional(),
        muted: z.boolean().optional(),
        timeRange: z
          .object({ onset: blickSchema, duration: durationSchema })
          .optional(),
        voice: z.record(z.string(), z.unknown()).optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => client.send("add_group_reference", input),
  );

  actions.define(
    "clone_group_reference",
    {
      title: "Clone SynthV Group Reference",
      description:
        "Copy a vocal Group Reference to another Track with explicit linked or isolated ownership.",
      inputSchema: z.object({
        cloneIntent: z.enum(["linked", "isolated"]),
        sourceTrackIndex: indexSchema,
        sourceGroupIndex: indexSchema.default(1),
        sourceGroupUuid: groupUuidSchema.optional(),
        sourceReferenceFingerprint: fingerprintSchema.optional(),
        targetTrackIndex: indexSchema,
        targetTrackFingerprint: fingerprintSchema.optional(),
        name: z.string().min(1).max(200).optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => client.send("clone_group_reference", input),
  );

  actions.define(
    "update_group",
    {
      title: "Update SynthV Group",
      description:
        "Rename a vocal note group, set its scale, or edit a vocal/instrumental reference's mute, offset, transpose, visible range, and supported voice properties.",
      inputSchema: z.object({
        ...groupLocatorShape,
        referenceFingerprint: fingerprintSchema.optional(),
        name: z.string().min(1).max(200).optional(),
        scale: z
          .object({
            root: z.string().min(1).max(8),
            type: z.string().min(1).max(64),
          })
          .strict()
          .optional()
          .describe(
            "Note Group scale (SynthV 2.3.0+). root must be one of SV:scaleNotes() and type one of SV:scaleTypes(); shared Group content policy applies.",
          ),
        muted: z.boolean().optional(),
        timeOffset: blickSchema.optional(),
        pitchOffset: z.number().int().min(-127).max(127).optional(),
        timeRange: z
          .object({
            onset: blickSchema,
            duration: durationSchema,
          })
          .optional(),
        voice: z.record(z.string(), z.unknown()).optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => client.send("update_group", input),
  );

  actions.define(
    "delete_group_reference",
    {
      title: "Delete SynthV Group Reference",
      description:
        "Remove one fingerprint-verified non-main vocal or instrumental group reference. The underlying library group is preserved.",
      inputSchema: z.object({
        ...groupLocatorShape,
        referenceFingerprint: fingerprintSchema.optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => client.send("delete_group_reference", input),
  );
}
