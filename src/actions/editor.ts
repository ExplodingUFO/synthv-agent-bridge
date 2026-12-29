import * as z from "zod/v4";
import { BridgeError } from "../errors.js";
import type { ActionDependencies } from "./index.js";
import {
  indexSchema,
  blickSchema,
  fingerprintSchema,
  groupUuidSchema,
} from "./schemas.js";

const editorViewSchema = z.enum(["mainEditor", "arrangement"]);

export function registerEditor({ actions, client }: ActionDependencies): void {
  actions.define(
    "host_clipboard",
    {
      title: "Use SynthV Host Clipboard",
      description:
        "Read text from or write text to the system clipboard through SynthV's official host API.",
      inputSchema: z.object({
        operation: z.enum(["read", "write"]),
        text: z.string().optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (input) => client.send("host_clipboard", input),
  );

  actions.define(
    "show_dialog",
    {
      title: "Show SynthV Dialog",
      description:
        "Show an official SynthV message, input, confirmation, or custom form dialog and return the user's response.",
      inputSchema: z.object({
        kind: z.enum(["message", "input", "okCancel", "yesNoCancel", "custom"]),
        title: z.string().max(500).optional(),
        message: z.string().max(10000).optional(),
        defaultText: z.string().max(10000).optional(),
        form: z.record(z.string(), z.unknown()).optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (input) => client.send("show_dialog", input),
  );

  actions.define(
    "get_selection",
    {
      title: "Get SynthV Selection",
      description:
        "Read the current selection and playback. Summary returns counts without object contents. Selection callbacks are hints only. An unknown unfinished-edit state is null.",
      inputSchema: z.object({
        summary: z.boolean().default(false),
        waitMs: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe(
            "Wait up to this duration for a selection change since sinceRevision or the end of an observed edit. The client timeout still applies.",
          ),
        sinceRevision: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe(
            "Previous selectionRevision in this session. A matching revision with active observers skips selection lists. Current playback and unfinished edits are still read.",
          ),
        automationParameters: z.array(z.string().min(1)).max(64).default([]),
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async ({ waitMs = 0, ...input }) => {
      const read = () =>
        client.send<Record<string, unknown>>("get_selection", input);
      if (!waitMs) return read();
      if (input.sinceRevision === undefined) {
        throw new BridgeError(
          "A selection wait requires sinceRevision.",
          "INVALID_ARGUMENT",
        );
      }
      // Release the serial file channel between samples so navigation, reads
      // and edits can still proceed while this observer waits.
      const budget = client.requestBudget();
      const until = Date.now() + waitMs;
      let editing = false;
      let pollMs = 50;
      while (true) {
        const current = await read();
        const busy =
          current.pianoRollHasUnfinishedEdits === true ||
          current.arrangementHasUnfinishedEdits === true;
        if (current.selectionChanged !== false || (editing && !busy)) {
          return { ...current, waitTimedOut: false };
        }
        editing = busy;
        const remaining = until - Date.now();
        if (remaining <= 0) return { ...current, waitTimedOut: true };
        await budget.wait(Math.min(pollMs, remaining));
        pollMs = Math.min(250, pollMs * 2);
      }
    },
  );

  actions.define(
    "set_selection",
    {
      title: "Set SynthV Selection",
      description:
        "Replace, add, remove, or clear arrangement or piano-roll selections for non-main groups, notes, Smart Pitch controls, or automation points.",
      inputSchema: z.object({
        scope: z.enum(["pianoRoll", "arrangement"]).default("pianoRoll"),
        operation: z.enum(["replace", "add", "remove", "clear"]),
        kind: z.enum([
          "all",
          "groups",
          "notes",
          "pitchControls",
          "automationPoints",
        ]),
        trackIndex: indexSchema.optional(),
        groupIndex: indexSchema.optional(),
        groupUuid: groupUuidSchema.optional(),
        groups: z
          .array(
            z.object({
              trackIndex: indexSchema,
              groupIndex: indexSchema.default(1),
              groupUuid: groupUuidSchema.optional(),
            }),
          )
          .max(512)
          .optional(),
        notes: z
          .array(
            z.object({
              noteIndex: indexSchema,
              fingerprint: fingerprintSchema.optional(),
            }),
          )
          .max(512)
          .optional(),
        pitchControls: z
          .array(
            z.object({
              pitchControlIndex: indexSchema,
              fingerprint: fingerprintSchema.optional(),
            }),
          )
          .max(512)
          .optional(),
        parameter: z.string().min(1).optional(),
        positions: z.array(blickSchema).max(10000).optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => client.send("set_selection", input),
  );

  actions.define(
    "get_editor_view",
    {
      title: "Get SynthV Editor View",
      description:
        "Read the visible time/value ranges and pixel scales of the main editor or arrangement.",
      inputSchema: z.object({
        view: editorViewSchema.default("mainEditor"),
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (input) => client.send("get_editor_view", input),
  );

  actions.define(
    "set_editor_view",
    {
      title: "Set SynthV Editor View",
      description:
        "Move or scale the visible main-editor or arrangement viewport without changing project data.",
      inputSchema: z.object({
        view: editorViewSchema.default("mainEditor"),
        timeLeft: z.number().finite().optional(),
        timeRight: z.number().finite().optional(),
        timeScale: z.number().finite().positive().optional(),
        valueCenter: z.number().finite().optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => client.send("set_editor_view", input),
  );

  actions.define(
    "snap_position",
    {
      title: "Snap SynthV Position",
      description:
        "Round a blick position using the selected editor view's current snapping settings.",
      inputSchema: z.object({
        view: editorViewSchema.default("mainEditor"),
        position: z.number().finite(),
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (input) => client.send("snap_position", input),
  );

  actions.define(
    "convert_editor_coordinates",
    {
      title: "Convert SynthV Editor Coordinates",
      description:
        "Convert between musical time/value coordinates and on-screen x/y coordinates for an editor view.",
      inputSchema: z.object({
        view: editorViewSchema.default("mainEditor"),
        time: z.number().finite().optional(),
        x: z.number().finite().optional(),
        value: z.number().finite().optional(),
        y: z.number().finite().optional(),
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (input) => client.send("convert_editor_coordinates", input),
  );

  actions.define(
    "playback",
    {
      title: "Control SynthV Playback",
      description:
        "Control playback in seconds. audition loops [timeSeconds, endSeconds) until explicitly stopped or restored. It requires stopped or playing status. restore uses the returned auditionId once to recover only the previous status and playhead. Other playback commands supersede it. Manual seeks inside the window or changes to loop endpoints may be undetectable.",
      inputSchema: z.object({
        operation: z.enum([
          "status",
          "play",
          "pause",
          "stop",
          "seek",
          "loop",
          "audition",
          "restore",
        ]),
        timeSeconds: z.number().finite().min(0).optional(),
        endSeconds: z.number().finite().min(0).optional(),
        auditionId: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Required for restore in the same session. Omit both times or repeat the original audition window exactly.",
          ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => client.send("playback", input),
  );
}
