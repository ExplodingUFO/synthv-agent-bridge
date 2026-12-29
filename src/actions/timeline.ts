import * as z from "zod/v4";
import type { ActionDependencies } from "./index.js";
import { blickSchema, fingerprintSchema } from "./schemas.js";

const convertTimeInputSchema = z
  .object({
    blicks: blickSchema.optional(),
    quarters: z.number().finite().min(0).optional(),
    seconds: z.number().finite().min(0).optional(),
    roundInterval: z.number().int().min(1).optional(),
  })
  .refine(
    (value) =>
      [value.blicks, value.quarters, value.seconds].filter(
        (entry) => entry !== undefined,
      ).length === 1,
    { message: "Supply exactly one of blicks, quarters, or seconds." },
  );

const tempoMarkSchema = z.object({
  position: blickSchema,
  bpm: z.number().finite().min(1).max(1000),
});

const measureMarkSchema = z.object({
  measure: z.number().int().min(0),
  numerator: z.number().int().min(1).max(32),
  denominator: z.union([
    z.literal(1),
    z.literal(2),
    z.literal(4),
    z.literal(8),
    z.literal(16),
    z.literal(32),
    z.literal(64),
  ]),
});

const timeAxisUpdateInputSchema = z
  .object({
    expectedFingerprint: fingerprintSchema.optional(),
    tempoMarks: z.array(tempoMarkSchema).max(1000).optional(),
    removeTempoPositions: z.array(blickSchema).max(1000).optional(),
    measureMarks: z.array(measureMarkSchema).max(1000).optional(),
    removeMeasurePositions: z
      .array(z.number().int().min(0))
      .max(1000)
      .optional(),
  })
  .refine(
    (value) =>
      [
        value.tempoMarks,
        value.removeTempoPositions,
        value.measureMarks,
        value.removeMeasurePositions,
      ].some((entries) => entries !== undefined && entries.length > 0),
    { message: "At least one time-axis operation must be supplied." },
  );

export function registerTimeline({
  actions,
  client,
}: ActionDependencies): void {
  actions.define(
    "convert_pitch",
    {
      title: "Convert SynthV Pitch",
      description:
        "Convert exactly one MIDI pitch or frequency value and report the corresponding value and keyboard-key type.",
      inputSchema: z.object({
        pitch: z.number().finite().optional(),
        frequency: z.number().finite().positive().optional(),
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (input) => client.send("convert_pitch", input),
  );

  actions.define(
    "get_time_axis",
    {
      title: "Get SynthV Time Axis",
      description:
        "Read bounded tempo and time-signature pages plus a full-state fingerprint for safe time-axis edits.",
      inputSchema: z.object({
        tempoOffset: z.number().int().min(0).default(0),
        tempoLimit: z.number().int().min(1).max(1000).default(128),
        measureOffset: z.number().int().min(0).default(0),
        measureLimit: z.number().int().min(1).max(1000).default(128),
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (input) => client.send("get_time_axis", input),
  );

  actions.define(
    "convert_time",
    {
      title: "Convert SynthV Time",
      description:
        "Convert exactly one position expressed as blicks, quarter notes, or seconds using the current tempo map, with optional official blick-grid rounding.",
      inputSchema: convertTimeInputSchema,
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (input) => client.send("convert_time", input),
  );

  actions.define(
    "set_time_axis",
    {
      title: "Edit SynthV Time Axis",
      description:
        "Add, replace, or remove tempo and time-signature marks in one undo record. Copy expectedFingerprint from get_time_axis.",
      inputSchema: timeAxisUpdateInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => client.send("set_time_axis", input),
  );
}
