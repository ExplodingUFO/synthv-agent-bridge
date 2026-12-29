import * as z from "zod/v4";
import {
  compactAutomationGuard,
  resolveAutomationGuardPayload,
} from "../compact-results.js";
import type { ActionDependencies } from "./index.js";
import {
  indexSchema,
  blickSchema,
  fingerprintSchema,
  contextFilledGuardSchema,
  guardTokenSchema,
  responseModeSchema,
  groupLocatorShape,
  automationPointSchema,
  pitchControlCreateSchema,
  pitchControlChangesSchema,
} from "./schemas.js";

export function registerAutomation({
  actions,
  client,
  guardTokens,
}: ActionDependencies): void {
  actions.define(
    "get_pitch_controls",
    {
      title: "Get SynthV Smart Pitch Controls",
      description:
        "Read a bounded page of point and curve Smart Pitch controls in one vocal group with private safe-write guards.",
      inputSchema: z.object({
        ...groupLocatorShape,
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(1000).default(64),
        sampleOffsets: z
          .array(
            z
              .number()
              .int()
              .min(Number.MIN_SAFE_INTEGER)
              .max(Number.MAX_SAFE_INTEGER),
          )
          .min(1)
          .max(10000)
          .optional(),
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (input) => client.send("get_pitch_controls", input),
  );

  actions.define(
    "add_pitch_controls",
    {
      title: "Add SynthV Smart Pitch Controls",
      description:
        "Add point or curve Smart Pitch controls to one vocal group in one undo record.",
      inputSchema: z.object({
        ...groupLocatorShape,
        pitchControls: z.array(pitchControlCreateSchema).min(1).max(512),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => client.send("add_pitch_controls", input),
  );

  actions.define(
    "edit_pitch_controls",
    {
      title: "Edit SynthV Smart Pitch Controls",
      description:
        "Edit fingerprint-verified point or curve Smart Pitch controls atomically.",
      inputSchema: z.object({
        ...groupLocatorShape,
        edits: z
          .array(
            z.object({
              pitchControlIndex: indexSchema,
              fingerprint: contextFilledGuardSchema,
              changes: pitchControlChangesSchema,
            }),
          )
          .min(1)
          .max(512),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => client.send("edit_pitch_controls", input),
  );

  actions.define(
    "delete_pitch_controls",
    {
      title: "Delete SynthV Smart Pitch Controls",
      description:
        "Delete fingerprint-verified Smart Pitch controls from one group atomically.",
      inputSchema: z.object({
        ...groupLocatorShape,
        pitchControls: z
          .array(
            z.object({
              pitchControlIndex: indexSchema,
              fingerprint: contextFilledGuardSchema,
            }),
          )
          .min(1)
          .max(512),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => client.send("delete_pitch_controls", input),
  );

  actions.define(
    "get_automation",
    {
      title: "Get SynthV Automation",
      description:
        "Read the official definition and a compact curve summary, or the control points in one explicit closed range. The private curve fingerprint is retained only for Context/Guard creation.",
      inputSchema: z.object({
        ...groupLocatorShape,
        parameter: z.string().min(1),
        rangeBegin: blickSchema.optional(),
        rangeEnd: blickSchema.optional(),
        responseMode: responseModeSchema,
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      const result = await client.send("get_automation", input);
      return input.responseMode === "compact"
        ? compactAutomationGuard(result, guardTokens)
        : result;
    },
  );

  actions.define(
    "sample_automation",
    {
      title: "Sample SynthV Automation",
      description:
        "Evaluate a group automation curve at requested positions using native or forced-linear interpolation. Compact mode returns a short Guard Token.",
      inputSchema: z.object({
        ...groupLocatorShape,
        parameter: z.string().min(1),
        positions: z.array(blickSchema).min(1).max(10000),
        interpolation: z.enum(["native", "linear"]).default("native"),
        responseMode: responseModeSchema,
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      const result = await client.send("sample_automation", input);
      return input.responseMode === "compact"
        ? compactAutomationGuard(result, guardTokens)
        : result;
    },
  );

  actions.define(
    "simplify_automation",
    {
      title: "Simplify SynthV Automation",
      description:
        "Remove insignificant automation points within a range using SynthV's official curve simplifier.",
      inputSchema: z.object({
        ...groupLocatorShape,
        parameter: z.string().min(1),
        expectedFingerprint: fingerprintSchema.optional(),
        beginPosition: blickSchema,
        endPosition: blickSchema,
        threshold: z.number().finite().min(0).optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => client.send("simplify_automation", input),
  );

  actions.define(
    "set_automation_points",
    {
      title: "Set SynthV Automation Points",
      description:
        "Add or update group-local automation points using an expected fingerprint or compact Guard Token. Optionally clear points first or set the curve interpolation; compact mode omits the full resulting curve.",
      inputSchema: z.object({
        ...groupLocatorShape,
        parameter: z.string().min(1),
        expectedFingerprint: fingerprintSchema
          .optional()
          .describe("Latest automation fingerprint from get_automation."),
        expectedGuardToken: guardTokenSchema
          .optional()
          .describe("Short Guard Token returned by a compact automation read."),
        clearMode: z.enum(["none", "all", "range"]).default("none"),
        rangeBegin: blickSchema.optional(),
        rangeEnd: blickSchema.optional(),
        points: z
          .array(automationPointSchema)
          .max(10000)
          .describe(
            "At least one point unless interpolationMethod is supplied.",
          ),
        interpolationMethod: z
          .enum(["linear", "cosine", "cubic"])
          .optional()
          .describe(
            "Curve interpolation to set in the same Undo record (SynthV 2.3.0+).",
          ),
        responseMode: responseModeSchema,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      const payload = resolveAutomationGuardPayload(input, guardTokens);
      const result = await client.send("set_automation_points", payload);
      return input.responseMode === "compact"
        ? compactAutomationGuard(result, guardTokens)
        : result;
    },
  );

  actions.define(
    "clear_automation",
    {
      title: "Clear SynthV Automation",
      description:
        "Remove all automation points for a group parameter, or only points inside an inclusive blick range.",
      inputSchema: z.object({
        ...groupLocatorShape,
        parameter: z.string().min(1),
        expectedFingerprint: fingerprintSchema
          .optional()
          .describe("Latest automation fingerprint from get_automation."),
        rangeBegin: blickSchema.optional(),
        rangeEnd: blickSchema.optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => client.send("clear_automation", input),
  );
}
