import { setTimeout as delay } from "node:timers/promises";
import {
  connectionHealth,
  type SidebarBuildIdentity,
} from "./connection-health.js";
import { type JsonRecord, asRecord } from "./records.js";
import { V3_INCLUDE_VALUES } from "./phrase-projection.js";
import { assertActionCategory } from "./action-catalog.js";
import type { ActionToolDefinitions } from "./action-registry.js";
import type { SessionAccess } from "./access-policy.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
  CallToolResult,
  ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { BUILD_IDENTITY, EXECUTOR_BUILD_ID } from "./build-info.js";
import { BridgeError, sessionChangedError } from "./errors.js";
import { isFailurePhase } from "./public-error-details.js";
import { AudioReceipts } from "./audio/receipts.js";
import { lookupIpcReceipt, readTuningBoundary } from "./ipc/receipts.js";
import { pinIpcSession, runWithIpcRequest } from "./ipc/request-context.js";
import type { GuardTokenStore } from "./guard-token-store.js";
import {
  failedOutcome,
  runWithTrace,
  traceDiagnostics,
  traceStage,
  traceIdForCurrentOperation,
} from "./v3-command-kernel.js";
import {
  dispatchV3Command,
  type V3CommandDispatchResult,
} from "./v3-command-dispatcher.js";
import { createV3Runtime } from "./v3-surface.js";
import { invalidInput, validateActionInput } from "./v3-input.js";
import { assertV3CapabilityEnabled } from "./v3-capability-stability.js";
import { commandPolicyFor, optionalCommandPolicy } from "./v3-command-policy.js";

function runRequest(
  signal: AbortSignal,
  phase: string,
  operation: () => Promise<JsonRecord>,
  projectCommand = false,
): Promise<CallToolResult> {
  return runWithIpcRequest(signal, () =>
    runWithTrace(async () => {
      try {
        traceStage("resolved");
        const result = await operation();
        traceStage(phase);
        return jsonResult(withTraceId(result));
      } catch (error) {
        traceStage("failed");
        const failurePhase =
          error instanceof BridgeError
            ? failurePhaseForCode(error.code, phase, error.details)
            : phase;
        const failure = failedOutcome(error, failurePhase);
        if (projectCommand) {
          failure.undoRequired = false;
          failure.undoRecords = 0;
          if (failure.wrote !== false) {
            // A native operation has no IPC write receipt and cannot be replayed.
            failure.phase = "projectReadback";
            failure.retry = "inspect_project_state";
            failure.recovery = {
              tool: "sv_query",
              arguments: { action: "get_project_state" },
            };
          }
        }
        return jsonResult(failure, true);
      }
    }),
  );
}

type RegisterTool = McpServer["registerTool"];

function jsonResult(value: unknown, isError = false): CallToolResult {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: "text", text: JSON.stringify(value) }],
  };
}

function withTraceId(value: unknown): unknown {
  const root = asRecord(value, "result");
  return root.traceId === undefined
    ? { traceId: traceIdForCurrentOperation(), ...root }
    : root;
}

function executorBuildIdFromStatus(value: unknown): string | undefined {
  const root = asRecord(value, "status result");
  const status =
    typeof root.status === "object" &&
    root.status !== null &&
    !Array.isArray(root.status)
      ? (root.status as JsonRecord)
      : root;
  return typeof status.executorBuildId === "string"
    ? status.executorBuildId
    : undefined;
}

function activeSession(root: JsonRecord): string | undefined {
  const token = (root.status as JsonRecord | null)?.sessionToken;
  return root.connected === true &&
    root.fresh === true &&
    typeof token === "string" &&
    token.trim().length > 0
    ? token
    : undefined;
}

function withBuildIdentity(
  value: unknown,
  sidebar: SidebarBuildIdentity,
  access: SessionAccess,
  heartbeat: JsonRecord,
): JsonRecord {
  const root = asRecord(value, "status result");
  const executorBuildId = executorBuildIdFromStatus(heartbeat);
  const executorMatched = executorBuildId === EXECUTOR_BUILD_ID;
  const health = connectionHealth(
    heartbeat,
    sidebar,
    access,
    executorMatched,
    activeSession(heartbeat) !== undefined,
    root.reloadVerified === false,
  );
  return {
    traceId: traceIdForCurrentOperation(),
    ...root,
    ...health,
    build: BUILD_IDENTITY,
    access: access.describe(),
    coherence: {
      state:
        executorBuildId === undefined
          ? "unknown"
          : executorMatched
            ? "matched"
            : "mismatch",
      expectedExecutorBuildId: EXECUTOR_BUILD_ID,
      actualExecutorBuildId: executorBuildId ?? null,
      sidebar,
      sidebarRequiredForWrites: false,
      writesAllowed: health.readyForWrites,
    },
  };
}

async function assertCoherentExecutor(
  runtime: ReturnType<typeof createV3Runtime>,
): Promise<void> {
  const root = await runtime.status("bridge");
  if (root.errorCode === "PROTOCOL_MISMATCH") {
    throw new BridgeError(
      "The bridge heartbeat must use protocol v3.",
      "PROTOCOL_MISMATCH",
    );
  }
  const token = activeSession(root);
  if (!token) {
    throw new BridgeError(
      "Project writes require a fresh, running SynthV session.",
      "BRIDGE_NOT_CONNECTED",
    );
  }
  if (root.sessionReset) throw sessionChangedError();
  pinIpcSession({ token });
  const actual = executorBuildIdFromStatus(root);
  if (actual !== EXECUTOR_BUILD_ID) {
    throw new BridgeError(
      "Node and SynthV executor builds do not match; project writes are blocked.",
      "BUILD_MISMATCH",
      {
        expectedExecutorBuildId: EXECUTOR_BUILD_ID,
        actualExecutorBuildId: actual ?? null,
        requiredAction: "reinstall_or_reload_bridge",
      },
    );
  }
}

function failurePhaseForCode(
  code: string,
  fallbackPhase: string,
  details: unknown,
): string {
  if (
    typeof details === "object" &&
    details !== null &&
    !Array.isArray(details)
  ) {
    const declared = (details as JsonRecord).failurePhase;
    if (isFailurePhase(declared)) {
      return declared;
    }
    if (
      (details as JsonRecord).undoRequired === true ||
      (details as JsonRecord).partialWritePossible === true
    ) {
      return "mutated";
    }
  }
  if (code === "HOST_POSTCONDITION_FAILED") {
    return "verified";
  }
  if (code === "QUERY_RESPONSE_BUDGET_EXCEEDED") {
    return "projected";
  }
  if (
    code.startsWith("STALE_") ||
    code === "SHARED_GROUP_WRITE" ||
    code === "STALE_GROUP_REFERENCE_COUNT"
  ) {
    return "guarded";
  }
  if (code.startsWith("CONTEXT_") || code === "SYNTHV_SESSION_CHANGED") {
    return "resolved";
  }
  if (
    code.startsWith("BUILD_") ||
    code === "BRIDGE_NOT_CONNECTED" ||
    code === "PROTOCOL_MISMATCH"
  ) {
    return "freshRead";
  }
  if (
    code === "INVALID_ARGUMENT" ||
    code === "INVALID_ACTION" ||
    code === "UNKNOWN_ACTION" ||
    code.startsWith("UNSUPPORTED_")
  ) {
    return "preflighted";
  }
  return fallbackPhase;
}

export function registerV3Facade(
  registerSdkTool: RegisterTool,
  definitions: ActionToolDefinitions,
  guardTokens: GuardTokenStore,
  access: SessionAccess,
  getSessionToken?: () => Promise<string | undefined>,
  getSidebarBuildIdentity: () => Promise<SidebarBuildIdentity> = async () => ({
    state: "absent",
  }),
  ipcDirectory?: string,
): void {
  function registerTool<S extends z.ZodRawShape>(
    name: string,
    config: {
      title: string;
      description: string;
      annotations: ToolAnnotations;
      inputSchema: S;
    },
    handle: (
      input: z.output<z.ZodObject<S>>,
      extra: { signal: AbortSignal },
    ) => Promise<CallToolResult>,
  ) {
    const contract = z.strictObject(config.inputSchema);
    // SDK validation otherwise strips unknown fields or replies with plain text
    // before the traced handler runs. Publish the exact contract for tools/list.
    const inputSchema = z
      .looseObject({})
      .meta(z.toJSONSchema(contract, { io: "input", target: "draft-7" }));
    registerSdkTool(name, { ...config, inputSchema }, (raw, extra) => {
      const result = contract.safeParse(raw);
      if (!result.success)
        return runRequest(extra.signal, "preflighted", async () => {
          throw invalidInput(name, result.error, contract);
        });
      return handle(result.data, extra);
    });
  }

  const audioReceipts = new AudioReceipts();
  const runtime = createV3Runtime(
    definitions,
    guardTokens,
    access,
    getSessionToken,
  );
  const argsSchema = z.record(z.string(), z.unknown()).default({});
  const actionSchema = z
    .string()
    .min(1)
    .max(100)
    .describe('Action name returned by sv_describe, for example "edit_notes".');
  const contextIdSchema = z.string().min(20).max(128).optional();

  async function projectReceipt(traceId: string) {
    const heartbeat = await runtime.status("bridge");
    if (executorBuildIdFromStatus(heartbeat) !== EXECUTOR_BUILD_ID) return;
    return lookupIpcReceipt(
      traceId,
      heartbeat.ipcDirectory,
      activeSession(heartbeat),
    );
  }

  registerTool(
    "sv_status",
    {
      title: "SynthV Status",
      description:
        "Check host, write and offline readiness. Explicit reload replaces the executor and checks the next heartbeat. Inspect diagnostics or a receipt by traceId. stopWrites cancels queued edits and disables project writes and local audio exports until MCP restart.",
      inputSchema: {
        operation: z
          .enum([
            "bridge",
            "host",
            "ping",
            "reload",
            "diagnostics",
            "receipt",
            "stopWrites",
          ])
          .default("bridge"),
        waitForReadyMs: z
          .number()
          .int()
          .min(0)
          .max(10000)
          .optional()
          .describe(
            "bridge only. Wait for a fresh matching heartbeat and idle channel, without sending a host command.",
          ),
        level: z.enum(["support", "debug"]).default("support"),
        traceId: z.string().min(8).max(64).optional(),
        limit: z.number().int().min(1).max(20).default(5),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    (input, extra) =>
      runRequest(extra.signal, "freshRead", async () => {
        if (input.waitForReadyMs !== undefined && input.operation !== "bridge")
          throw new BridgeError(
            "waitForReadyMs is only valid with bridge.",
            "INVALID_ARGUMENT",
          );
        if (input.operation === "stopWrites") {
          access.stopWrites();
          return { access: access.describe() };
        }
        if (input.operation === "diagnostics") {
          const lastHostBoundary = ipcDirectory
            ? await readTuningBoundary(ipcDirectory, input.traceId)
            : undefined;
          // Audio receipts can include local file names and are never shared.
          const receipt =
            input.level === "support" && input.traceId
              ? await projectReceipt(input.traceId)
              : undefined;
          return {
            build: BUILD_IDENTITY,
            ...(receipt && { receipt }),
            ...(lastHostBoundary && { lastHostBoundary }),
            observability: traceDiagnostics({
              level: input.level,
              ...(input.traceId ? { traceId: input.traceId } : {}),
              limit: input.limit,
            }),
          };
        }
        if (input.operation === "receipt") {
          if (!input.traceId)
            throw new BridgeError(
              "Receipt lookup requires traceId.",
              "INVALID_ARGUMENT",
            );
          const audio = audioReceipts.get(input.traceId);
          if (audio) return { receipt: audio };
          const receipt = await projectReceipt(input.traceId);
          return {
            receipt: receipt ?? {
              traceId: input.traceId,
              state: "notFound",
              outcome: "unknown",
            },
          };
        }
        let root = await runtime.status(input.operation);
        if (input.operation === "bridge" && input.waitForReadyMs) {
          const end = performance.now() + input.waitForReadyMs;
          let reset = root.sessionReset;
          while (
            !root.errorCode &&
            performance.now() < end &&
            (!activeSession(root) ||
              executorBuildIdFromStatus(root) !== EXECUTOR_BUILD_ID ||
              (root.channel && root.channel !== "idle"))
          ) {
            await delay(Math.min(100, end - performance.now()), undefined, {
              signal: extra.signal,
            }).catch(() => {
              throw new BridgeError(
                "Readiness wait cancelled.",
                "BRIDGE_CANCELLED",
              );
            });
            root = await runtime.status("bridge");
            reset ??= root.sessionReset;
          }
          if (reset) root = { ...root, sessionReset: reset };
        }
        if (root.errorCode === "PROTOCOL_MISMATCH") {
          throw new BridgeError(
            "The bridge heartbeat must use protocol v3.",
            "PROTOCOL_MISMATCH",
          );
        }
        if (input.operation === "host") {
          root.vocalEvidence = {
            singerIdentity: {
              via: "unavailable",
              basis: "no host identity readback",
            },
            phonemeBoundaries: {
              via: "bridge",
              basis: "diction-1 WAV estimates with uncertainty",
            },
            forcedAlignment: {
              via: process.env.SYNTHV_AGENT_ALIGNMENT_HOME
                ? "configured"
                : "unconfigured",
              basis: "Optional HFA v5 CPU backend, verified on demand",
            },
            activeRetake: {
              via: "unknown",
              basis: "take counts and tracked IDs only",
            },
            trackEffects: {
              via: "unknown",
              basis: "mixer FX when exposed and render panel bypass state",
            },
            nativeRange: {
              via: "unavailable",
              basis: "panel exports whole tracks",
            },
            isolatedTrials: {
              via: "external",
              basis: "caller-supplied saved copy required",
            },
          };
        }
        const heartbeat =
          input.operation === "bridge" ? root : await runtime.status("bridge");
        if (input.operation === "host" || input.operation === "ping") {
          const status = heartbeat.status as JsonRecord | undefined;
          if (
            (root.sessionToken !== undefined &&
              root.sessionToken !== activeSession(heartbeat)) ||
            (root.projectFile !== undefined &&
              status?.projectFile !== undefined &&
              root.projectFile !== status.projectFile)
          ) {
            throw sessionChangedError();
          }
          if (
            root.executorBuildId !== undefined &&
            root.executorBuildId !== executorBuildIdFromStatus(heartbeat)
          )
            throw new BridgeError(
              "Heartbeat and host builds disagree.",
              "BUILD_MISMATCH",
            );
        }
        if (input.operation === "reload") {
          const verified =
            root.sessionChangeObserved === true &&
            activeSession(heartbeat) === root.sessionToken &&
            !!root.sessionToken &&
            executorBuildIdFromStatus(heartbeat) === EXECUTOR_BUILD_ID;
          root.reloadVerified = verified;
          if (!verified)
            root.requiredAction = "rescan_and_start_matching_bridge";
        }
        return withBuildIdentity(
          root,
          await getSidebarBuildIdentity(),
          access,
          heartbeat,
        );
      }),
  );

  registerTool(
    "sv_describe",
    {
      title: "Describe SynthV Capabilities",
      description:
        "List compact v3 query/command capabilities, or pass action to return one just-in-time action schema.",
      inputSchema: {
        action: actionSchema.optional(),
        contextId: contextIdSchema.describe(
          "Inspect a handle’s mode, target and guard coverage.",
        ),
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    (input, extra) =>
      runRequest(extra.signal, "accepted", () =>
        runtime.describe(input.action, input.contextId),
      ),
  );

  registerTool(
    "sv_query",
    {
      title: "Query SynthV",
      description:
        "Run one bounded read. readOnly contexts cannot authorize writes; writeIntent always reaches the current SynthV host.",
      inputSchema: {
        action: actionSchema,
        args: argsSchema,
        contextId: contextIdSchema,
        contextMode: z.enum(["readOnly", "writeIntent"]).default("readOnly"),
        include: z
          .array(z.enum(V3_INCLUDE_VALUES))
          .max(V3_INCLUDE_VALUES.length)
          .optional(),
        fields: z
          .array(z.string().min(1).max(100))
          .max(64)
          .describe("Filters top-level keys of the result root only.")
          .optional(),
        noteFields: z
          .array(z.string().min(1).max(100))
          .min(1)
          .max(64)
          .optional()
          .describe("Columns of notes and groups[].notes. Retains noteIndex."),
        dense: z.enum(["auto", "never", "always"]).default("auto"),
        debug: z.boolean().default(false),
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    (input, extra) =>
      runRequest(extra.signal, "freshRead", () => runtime.query(input, extra.signal)),
  );

  registerTool(
    "sv_command",
    {
      title: "Command SynthV",
      description:
        "Preflight or apply edits. Each host edit and trial restoration has its own Undo boundary. Native project lifecycle commands and local file exports create no host Undo record. Inspect project state before retrying a lifecycle command.",
      inputSchema: {
        action: actionSchema,
        args: argsSchema,
        contextId: contextIdSchema,
        preview: z
          .boolean()
          .default(false)
          .describe(
            "Run host preflight without writing or opening Undo. Submit again without preview to apply.",
          ),
        expectedEffect: z
          .enum(["allowAlreadySatisfied", "mustChange"])
          .default("allowAlreadySatisfied"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    (input, extra) =>
      runRequest(
        input.preview
          ? extra.signal
          : AbortSignal.any([extra.signal, access.signal]),
        input.preview ? "preflighted" : "verified",
        async () => {
          assertActionCategory(definitions, input.action, "command");
          access.check(input.action);
          const { category, expectedEffectPolicy, postconditionStrategy } =
            commandPolicyFor(input.action);
          assertV3CapabilityEnabled(input.action, input.args);
          if (input.action === "run_phrase_trial" && input.expectedEffect === "mustChange")
            throw new BridgeError("Trials restore the original state.", "UNSUPPORTED_HOST_CAPABILITY");
          if (
            input.expectedEffect === "mustChange" &&
            expectedEffectPolicy === "observableStateOnly"
          ) {
            throw new BridgeError(
              "The host cannot verify a change to the active take.",
              "UNSUPPORTED_HOST_CAPABILITY",
            );
          }
          validateActionInput(
            definitions.get(input.action),
            input.action,
            input.args,
          );
          if (postconditionStrategy === "projectReadback") {
            if (input.expectedEffect === "mustChange")
              throw new BridgeError(
                "Project lifecycle commands cannot guarantee a change.",
                "UNSUPPORTED_HOST_CAPABILITY",
              );
            // The native handler verifies the project identity and executor
            // itself. Pinning the original session would block its readback.
            return runtime.localCommand(input, input.preview, extra.signal);
          }
          if (postconditionStrategy !== "fileReadback")
            await assertCoherentExecutor(runtime);
          if (
            postconditionStrategy === "fileReadback" ||
            postconditionStrategy === "trialReadback" ||
            postconditionStrategy === "renderReadback"
          ) {
            const run = () =>
              postconditionStrategy === "trialReadback"
                ? runtime.trial(input, input.preview, extra.signal)
                : runtime.localCommand(input, input.preview, extra.signal);
            return input.preview
              ? run()
              : audioReceipts.run(
                  traceIdForCurrentOperation(),
                  input.action,
                  run,
                );
          }
          if (
            category !== "edit" &&
            category !== "delete" &&
            category !== "transaction"
          ) {
            throw new BridgeError(
              "Expected a project command.",
              "INVALID_ACTION",
            );
          }
          if (input.preview) return runtime.command(input, category, true);
          return dispatchV3Command({
            action: input.action,
            expectedEffect: input.expectedEffect,
            invoke: async () =>
              (await runtime.command(
                input,
                category,
                false,
              )) as V3CommandDispatchResult,
          });
        },
        optionalCommandPolicy(input.action)?.postconditionStrategy === "projectReadback",
      ),
  );

  registerTool(
    "sv_ui",
    {
      title: "Control SynthV UI",
      description:
        "Read or change selection, viewport, clipboard, dialogs, snapping, coordinates, or playback and return observed host state.",
      inputSchema: {
        action: actionSchema,
        args: argsSchema,
        contextId: contextIdSchema,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    (input, extra) =>
      runRequest(extra.signal, "verified", () => runtime.ui(input)),
  );

  registerTool(
    "sv_review",
    {
      title: "SynthV Sidebar Status",
      description: "Read the optional connection-only SynthV Sidebar status.",
      inputSchema: {
        operation: z.literal("status").default("status"),
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    (_input, extra) => runRequest(extra.signal, "projected", runtime.review),
  );
}
