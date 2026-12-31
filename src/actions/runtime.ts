import * as z from "zod/v4";
import {
  compactTransactionGuards,
  resolveTransactionGuardPayload,
} from "../compact-results.js";
import { transactionEligibleActionNames } from "../v3-command-policy.js";
import type { ActionDependencies } from "./index.js";
import { indexSchema, fingerprintSchema, groupUuidSchema } from "./schemas.js";

const TRANSACTION_STEP_ACTIONS = transactionEligibleActionNames();

const metadataTargetShape = {
  objectType: z.enum([
    "project",
    "timeAxis",
    "track",
    "mixer",
    "group",
    "reference",
    "note",
    "retakes",
    "automation",
    "pitchControl",
  ]),
  key: z.string().min(1).optional(),
  trackIndex: indexSchema.optional(),
  trackFingerprint: fingerprintSchema.optional(),
  groupIndex: indexSchema.optional(),
  groupUuid: groupUuidSchema.optional(),
  referenceFingerprint: fingerprintSchema.optional(),
  noteIndex: indexSchema.optional(),
  fingerprint: fingerprintSchema.optional(),
  parameter: z.string().min(1).optional(),
  expectedFingerprint: fingerprintSchema.optional(),
  pitchControlIndex: indexSchema.optional(),
};

const transactionStepSchema = z.object({
  action: z.enum(TRANSACTION_STEP_ACTIONS),
  payload: z
    .record(z.string(), z.unknown())
    .describe(
      "Action payload. In forward steps after step 1, any complete field value may be {$result:{step:1,path:['field']}} to use an earlier step result.",
    ),
});

export function registerRuntime({
  actions,
  client,
  guardTokens,
  sidebar,
}: ActionDependencies): void {
  actions.define(
    "bridge_status",
    {
      title: "SynthV Bridge Status",
      description:
        "Check whether the in-editor SynthV bridge script is running and whether its heartbeat is fresh.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async () => client.getStatus(true),
  );

  actions.define(
    "sidebar_status",
    {
      title: "Inspect SynthV Sidebar Status",
      description:
        "Read the MCP heartbeat and optional native side-panel runtime status.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async () => sidebar.getStatus(),
  );

  actions.define(
    "ping",
    {
      title: "Ping SynthV",
      description: "Round-trip a request through the SynthV in-editor script.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async () => client.send("ping"),
  );

  actions.define(
    "reload_bridge",
    {
      title: "Reload SynthV Bridge",
      description:
        "Hot-reload the installed Bridge Lua file inside the current SynthV script session without UI automation. The response is written before the old polling loop hands control to the reloaded script.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => client.send("reload_bridge", {}),
  );

  actions.define(
    "get_host_info",
    {
      title: "Get SynthV Host Info",
      description:
        "Read the running SynthV host version, OS, language, project file name, and bridge IPC location.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async () => client.send("get_host_info"),
  );

  actions.define(
    "get_project_info",
    {
      title: "Get SynthV Project",
      description:
        "Get current project metadata, timing constants, playback status, and current editor location.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async () => client.send("get_project_info"),
  );

  actions.define(
    "get_script_data",
    {
      title: "Read SynthV Bridge Metadata",
      description:
        "List or get local synthv-agent-bridge.* metadata. Internal Retake IDs are private. Keys are sorted and paged. Values are limited to 16 KiB of JSON.",
      inputSchema: z.object({
        ...metadataTargetShape,
        operation: z.enum(["list", "get"]).default("list"),
        offset: z.number().int().nonnegative().default(0),
        limit: z.number().int().positive().max(128).default(64),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (input) => client.send("get_script_data", input),
  );

  actions.define(
    "script_data",
    {
      title: "Use SynthV Bridge Metadata",
      description:
        "Set or remove JSON metadata on a SynthV object. Use synthv-agent-bridge.* keys except reserved retakeIds. Read with get_script_data. Values are limited to 16 KiB of JSON.",
      inputSchema: z.object({
        operation: z.enum(["set", "remove"]),
        ...metadataTargetShape,
        key: z.string().min(1),
        value: z.unknown().optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (input) => client.send("script_data", input),
  );

  actions.define(
    "apply_transaction",
    {
      title: "Apply SynthV Transaction",
      description:
        "Preflight all independent project writes, resolve dependent steps from earlier results, and execute the batch in one SynthV undo record. Independent validation failures leave the project unchanged. Dependent validation or host execution can fail after writes begin; the error reports failedStepIndex and whether one SynthV Undo is required. Optional reverse steps are stored for guarded rollback during the current Bridge session.",
      inputSchema: z.object({
        summary: z.string().min(1).max(1000),
        steps: z
          .array(transactionStepSchema)
          .min(1)
          .max(32)
          .describe(
            "Ordered project writes. A step may reference only earlier step results with {$result:{step:N,path:[...]}}. Steps without such references are fully preflighted before the single undo record.",
          ),
        rollbackSteps: z
          .array(transactionStepSchema)
          .max(32)
          .optional()
          .describe(
            "Optional reverse steps. Payload values may use {$result:{step:1,path:['field']}} references to forward results.",
          ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      const payload = resolveTransactionGuardPayload(input, guardTokens);
      const result = await client.send("apply_transaction", payload);
      return compactTransactionGuards(payload, result, guardTokens);
    },
  );

  actions.define(
    "rollback_transaction",
    {
      title: "Rollback SynthV Transaction",
      description:
        "Execute the guarded reverse steps stored by apply_transaction. Current fingerprints must still match, and the rollback becomes one new SynthV undo record.",
      inputSchema: z.object({
        transactionId: z.string().min(1).max(300),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => client.send("rollback_transaction", input),
  );
}
