import { previewCommand, previewResult } from "./command-preview.js";
import { countOnly, fitListWindow } from "./query-window.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type {
  McpServer,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { assertActionCategory, catalog, describeActionTool } from "./action-catalog.js";
import type { ActionToolDefinitions } from "./action-registry.js";
import { BridgeError, BridgeProtocolError, toPublicError } from "./errors.js";
import type { GuardTokenStore } from "./guard-token-store.js";
import { pinIpcSession } from "./ipc/request-context.js";
import {
  V3ContextStore,
  type V3ContextEntry,
  type V3ContextMode,
  type V3ContextTargetKind,
} from "./v3-context-store.js";
import { V3SnapshotCache } from "./v3-snapshot-cache.js";
import {
  contextExpansionForAction,
  contextKindsForAction,
  contextRolesForAction,
  metadataTargetFor,
  optionalCommandPolicy,
} from "./v3-command-policy.js";
import {
  commandOutcome,
  traceStage,
} from "./v3-command-kernel.js";
import {
  assertV3CapabilityEnabled,
} from "./v3-capability-stability.js";
import {
  enforceQueryResponseBudget,
  prepareQueryArguments,
  projectQueryResult,
  queryProjectorTesting,
  snapshotQueryProjectionSource,
} from "./v3-query-projector.js";

type JsonRecord = Record<string, unknown>;
type RegisterTool = McpServer["registerTool"];

export type { ActionToolDefinitions } from "./action-registry.js";

export const V3_INCLUDE_VALUES = [
  "notes",
  "voice",
  "automation",
  "analysis",
  "recommendations",
  "pitchAnalysis",
  "selection",
  "diagnostics",
  "coordinates",
  "pitchControls",
  "automationDefinitions",
  "computationState",
] as const;

type V3IncludeValue = (typeof V3_INCLUDE_VALUES)[number];

const DEFAULT_PHRASE_INCLUDE: readonly V3IncludeValue[] = [
  "notes",
  "voice",
  "analysis",
];

const V3_INCLUDE_VALUE_SET = new Set<string>(V3_INCLUDE_VALUES);

const STATUS_OPERATIONS = {
  bridge: "bridge_status",
  host: "get_host_info",
  ping: "ping",
  reload: "reload_bridge",
} as const;

const SIDEBAR_OPERATIONS = {
  status: "sidebar_status",
} as const;

function asRecord(value: unknown, path: string): JsonRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new BridgeProtocolError(`${path} must be an object`);
  }
  return value as JsonRecord;
}

function optionalRecord(value: unknown, path: string): JsonRecord | undefined {
  return value === undefined ? undefined : asRecord(value, path);
}

function optionalInteger(value: unknown): number | undefined {
  return Number.isInteger(value) ? (value as number) : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function jsonResult(value: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
  };
}

function errorResult(error: unknown): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({ ok: false, error: toPublicError(error) }),
      },
    ],
  };
}

function readJsonResult(result: CallToolResult): unknown {
  const block = result.content.find(
    (value) => value.type === "text" && typeof value.text === "string",
  );
  if (block?.type !== "text") {
    throw new BridgeProtocolError("The internal tool did not return JSON text");
  }
  try {
    return JSON.parse(block.text) as unknown;
  } catch (error) {
    throw new BridgeProtocolError("The internal tool returned invalid JSON", {
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

async function invokeActionTool(
  definitions: ActionToolDefinitions,
  action: string,
  args: JsonRecord,
): Promise<CallToolResult> {
  const tool = definitions.get(action);
  if (tool === undefined) {
    throw new BridgeProtocolError(`Unknown SynthV action: ${action}`);
  }
  return jsonResult(await tool.invoke(args));
}

function automationScope(
  root: JsonRecord,
): Pick<V3ContextEntry, "automationRanges" | "sampledPositions"> {
  if (Array.isArray(root.samples)) {
    const sampledPositions = new Set<number>();
    for (const sample of root.samples) {
      const position = optionalInteger(asRecord(sample, "samples[]").position);
      if (position !== undefined) sampledPositions.add(position);
    }
    return { sampledPositions };
  }
  const range = optionalRecord(root.returnedRange ?? root.scope, "automation scope");
  if (range === undefined) return {};
  const begin = optionalInteger(range.beginPosition);
  const end = optionalInteger(range.endPosition);
  if (begin === undefined || end === undefined) return { automationRanges: [] };
  if (!Array.isArray(root.ranges)) return { automationRanges: [[begin, end]] };

  // Phrase ranges are absolute, while scope.endPosition is the last end in
  // Group coordinates. Preserve gaps between disjoint requested ranges.
  const ranges = root.ranges.map((value) => asRecord(value, "ranges[]"));
  const offset = Math.max(...ranges.map((r) => Number(r.endPosition))) - end;
  return {
    automationRanges: ranges.map((r) => [
      Math.max(0, Number(r.startPosition) - offset),
      Math.max(0, Number(r.endPosition) - offset),
    ]),
  };
}

function contextEntry(
  sourceAction: string,
  root: JsonRecord,
  mode: V3ContextMode,
  sessionToken: string | undefined,
  noteFingerprints: ReadonlyMap<number, string> = new Map(),
  pitchControlFingerprints: ReadonlyMap<number, string> = new Map(),
  automationFingerprints: ReadonlyMap<string, string> = new Map(),
): V3ContextEntry {
  const voice = optionalRecord(root.voice, "result.voice");
  const trackIndex = optionalInteger(root.trackIndex);
  const groupIndex = optionalInteger(root.groupIndex);
  const groupUuid = optionalString(root.groupUuid);
  const libraryIndex = optionalInteger(root.libraryIndex);
  const trackFingerprint = optionalString(
    root.trackFingerprint ??
      (root.mainGroupUuid === undefined ? undefined : root.fingerprint),
  );
  const referenceFingerprint = optionalString(
    root.referenceFingerprint ?? voice?.referenceFingerprint,
  );
  const expectedFingerprint = optionalString(
    root.expectedFingerprint ?? root.fingerprint,
  );
  const referenceCount = optionalInteger(root.referenceCount);
  let targetKind: V3ContextTargetKind = "unknown";
  if (sourceAction === "get_time_axis" || sourceAction === "set_time_axis") {
    targetKind = "timeAxis";
  } else if (groupIndex === undefined && libraryIndex !== undefined && expectedFingerprint !== undefined) {
    targetKind = "libraryGroup";
  } else if (root.parameter !== undefined && automationFingerprints.size > 0) {
    targetKind = "automation";
  } else if (groupUuid !== undefined) {
    targetKind = "group";
  } else if (referenceFingerprint !== undefined) {
    targetKind = "reference";
  } else if (trackFingerprint !== undefined) {
    targetKind = "track";
  }
  return {
    mode,
    ...(sessionToken === undefined ? {} : { sessionToken }),
    sourceAction,
    targetKind,
    ...(trackIndex === undefined ? {} : { trackIndex }),
    ...(groupIndex === undefined ? {} : { groupIndex }),
    ...(groupUuid === undefined ? {} : { groupUuid }),
    ...(targetKind === "libraryGroup" && libraryIndex !== undefined ? { libraryIndex } : {}),
    ...(referenceCount === undefined ? {} : { referenceCount }),
    ...(automationFingerprints.size > 0 ? automationScope(root) : {}),
    ...(trackFingerprint === undefined ? {} : { trackFingerprint }),
    ...(referenceFingerprint === undefined ? {} : { referenceFingerprint }),
    ...(expectedFingerprint === undefined ? {} : { expectedFingerprint }),
    noteFingerprints,
    pitchControlFingerprints,
    automationFingerprints,
  };
}

function consumeNoteGuards(
  root: JsonRecord,
  notes: unknown,
  guardTokens: GuardTokenStore,
): Map<number, string> {
  const fingerprints = new Map<number, string>();
  if (!Array.isArray(notes)) {
    return fingerprints;
  }
  const trackIndex = optionalInteger(root.trackIndex);
  const groupUuid = optionalString(root.groupUuid);
  for (const value of notes) {
    const note = asRecord(value, "result.notes[]");
    const noteIndex = optionalInteger(note.noteIndex);
    if (noteIndex === undefined) {
      continue;
    }
    const fingerprint = optionalString(note.fingerprint);
    const guardToken = optionalString(note.guardToken);
    if (fingerprint !== undefined) {
      fingerprints.set(noteIndex, fingerprint);
      delete note.fingerprint;
    } else if (
      guardToken !== undefined &&
      trackIndex !== undefined &&
      groupUuid !== undefined
    ) {
      fingerprints.set(
        noteIndex,
        guardTokens.consume(guardToken, {
          kind: "note",
          trackIndex,
          groupUuid,
          noteIndex,
        }).fingerprint,
      );
      delete note.guardToken;
    }
  }
  return fingerprints;
}

function consumePitchGuards(
  controls: unknown,
): Map<number, string> {
  const fingerprints = new Map<number, string>();
  if (!Array.isArray(controls)) {
    return fingerprints;
  }
  for (const value of controls) {
    const control = asRecord(value, "result.pitchControls[]");
    const index = optionalInteger(control.pitchControlIndex);
    const fingerprint = optionalString(control.fingerprint);
    if (index !== undefined && fingerprint !== undefined) {
      fingerprints.set(index, fingerprint);
      delete control.fingerprint;
    }
  }
  return fingerprints;
}

function consumeAutomationGuards(
  root: JsonRecord,
  automation: unknown,
  guardTokens: GuardTokenStore,
): Map<string, string> {
  const fingerprints = new Map<string, string>();
  const values = Array.isArray(automation) ? automation : [automation];
  const trackIndex = optionalInteger(root.trackIndex);
  const groupUuid = optionalString(root.groupUuid);
  for (const value of values) {
    if (value === undefined) {
      continue;
    }
    const curve = asRecord(value, "result.automation[]");
    const parameter = optionalString(curve.parameter);
    if (parameter === undefined) {
      continue;
    }
    const fingerprint = optionalString(curve.fingerprint);
    const guardToken = optionalString(curve.guardToken);
    if (fingerprint !== undefined) {
      fingerprints.set(parameter, fingerprint);
      delete curve.fingerprint;
    } else if (
      guardToken !== undefined &&
      trackIndex !== undefined &&
      groupUuid !== undefined
    ) {
      fingerprints.set(
        parameter,
        guardTokens.consume(guardToken, {
          kind: "automation",
          trackIndex,
          groupUuid,
          parameter,
        }).fingerprint,
      );
      delete curve.guardToken;
    }
  }
  return fingerprints;
}

function hasContextGuards(entry: V3ContextEntry): boolean {
  return (
    entry.trackFingerprint !== undefined ||
    entry.referenceFingerprint !== undefined ||
    entry.expectedFingerprint !== undefined ||
    entry.noteFingerprints.size > 0 ||
    entry.pitchControlFingerprints.size > 0 ||
    entry.automationFingerprints.size > 0
  );
}

function addRootContext(
  sourceAction: string,
  root: JsonRecord,
  contexts: Pick<V3ContextStore, "issue">,
  guardTokens: GuardTokenStore,
  mode: V3ContextMode,
  sessionToken: string | undefined,
): string | undefined {
  const noteFingerprints = consumeNoteGuards(root, root.notes, guardTokens);
  const singleNoteIndex = optionalInteger(root.noteIndex);
  const singleNoteFingerprint = optionalString(root.noteFingerprint);
  if (singleNoteIndex !== undefined && singleNoteFingerprint !== undefined) {
    noteFingerprints.set(singleNoteIndex, singleNoteFingerprint);
    delete root.noteFingerprint;
  }
  const pitchFingerprints = consumePitchGuards(root.pitchControls);
  const automationFingerprints = consumeAutomationGuards(
    root,
    root.automation ?? (root.parameter === undefined ? undefined : root),
    guardTokens,
  );
  const entry = contextEntry(
    sourceAction,
    root,
    mode,
    sessionToken,
    noteFingerprints,
    pitchFingerprints,
    automationFingerprints,
  );
  const contextId = hasContextGuards(entry) ? contexts.issue(entry) : undefined;
  if (contextId !== undefined) {
    root.contextId = contextId;
  }
  delete root.fingerprint;
  delete root.trackFingerprint;
  delete root.referenceFingerprint;
  delete root.groupUuid;
  delete root.mainGroupUuid;
  const voice = optionalRecord(root.voice, "result.voice");
  if (voice !== undefined) {
    delete voice.referenceFingerprint;
  }
  return contextId;
}

function addNestedContexts(
  action: string,
  root: JsonRecord,
  contexts: Pick<V3ContextStore, "issue">,
  guardTokens: GuardTokenStore,
  mode: V3ContextMode = "writeIntent",
  sessionToken?: string,
): void {
  if (action === "list_tracks" && Array.isArray(root.tracks)) {
    for (const value of root.tracks) {
      addRootContext(
        action,
        asRecord(value, "result.tracks[]"),
        contexts,
        guardTokens,
        mode,
        sessionToken,
      );
    }
    return;
  }
  if (action === "list_note_groups" && Array.isArray(root.groups)) {
    for (const value of root.groups) {
      addRootContext(
        action,
        asRecord(value, "result.groups[]"),
        contexts,
        guardTokens,
        mode,
        sessionToken,
      );
    }
    return;
  }
  if (action === "get_track_notes" && Array.isArray(root.groups)) {
    const track = optionalRecord(root.track, "result.track");
    const trackIndex = optionalInteger(root.trackIndex ?? track?.trackIndex);
    for (const value of root.groups) {
      const group = asRecord(value, "result.groups[]");
      if (trackIndex !== undefined) {
        group.trackIndex = trackIndex;
      }
      addRootContext(
        action,
        group,
        contexts,
        guardTokens,
        mode,
        sessionToken,
      );
    }
    if (track !== undefined) {
      delete track.fingerprint;
      delete track.trackFingerprint;
      delete track.referenceFingerprint;
      delete track.mainGroupUuid;
    }
    delete root.trackFingerprint;
    return;
  }
  if (action === "get_selection") {
    const current = optionalRecord(root.current, "result.current");
    if (current !== undefined) {
      const selectedNotes = root.selectedNotes;
      const selectedPitchControls = root.selectedPitchControls;
      current.notes = selectedNotes;
      current.pitchControls = selectedPitchControls;
      const contextId = addRootContext(
        action,
        current,
        contexts,
        guardTokens,
        mode,
        sessionToken,
      );
      if (contextId !== undefined) {
        root.contextId = contextId;
      }
      delete current.notes;
      delete current.pitchControls;
      root.selectedNotes = selectedNotes;
      root.selectedPitchControls = selectedPitchControls;
    }
    return;
  }
  addRootContext(
    action,
    root,
    contexts,
    guardTokens,
    mode,
    sessionToken,
  );
}

function sameIncludeSelection(
  left: readonly V3IncludeValue[],
  right: readonly V3IncludeValue[],
): boolean {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  return (
    leftSet.size === rightSet.size &&
    [...leftSet].every((value) => rightSet.has(value))
  );
}

function normalizePhraseReadInclude(
  topLevelInclude: readonly V3IncludeValue[] | undefined,
  args: JsonRecord,
): readonly V3IncludeValue[] {
  const nestedValue = args.include;
  if (nestedValue === undefined) {
    return topLevelInclude ?? DEFAULT_PHRASE_INCLUDE;
  }
  if (
    !Array.isArray(nestedValue) ||
    nestedValue.length > V3_INCLUDE_VALUES.length
  ) {
    throw new BridgeProtocolError(
      `get_phrase_context args.include must be an array of at most ${V3_INCLUDE_VALUES.length} projection names; prefer the top-level sv_query.include field`,
    );
  }
  const nestedInclude = nestedValue.map((value, index) => {
    if (typeof value !== "string" || !V3_INCLUDE_VALUE_SET.has(value)) {
      throw new BridgeProtocolError(
        `get_phrase_context args.include[${index}] is not a supported sv_query projection`,
      );
    }
    return value as V3IncludeValue;
  });
  delete args.include;
  if (
    topLevelInclude !== undefined &&
    !sameIncludeSelection(topLevelInclude, nestedInclude)
  ) {
    throw new BridgeProtocolError(
      "get_phrase_context include was supplied in both sv_query.include and args.include with different values; use the top-level sv_query.include field",
    );
  }
  return topLevelInclude ?? nestedInclude;
}

function scopeMismatch(message: string, field: string): never {
  // Never return a private guard, locator value, or context handle in a conflict.
  throw new BridgeError(message, "CONTEXT_SCOPE_MISMATCH", { field });
}

function mergeContextField(result: JsonRecord, field: string, value: unknown): void {
  if (value === undefined) return;
  if (result[field] !== undefined && result[field] !== value) {
    scopeMismatch(`${field} conflicts with the target bound to contextId`, field);
  }
  result[field] = value;
}

function bindGuard(
  target: JsonRecord,
  field: string,
  context: V3ContextEntry | undefined,
  held: string | undefined,
  path = field,
  tokenField?: string,
): void {
  if (context !== undefined) {
    if (held === undefined) {
      scopeMismatch(`contextId does not contain a guard for ${path}`, path);
    }
    mergeContextField(target, field, held);
  } else if (optionalString(target[field]) === undefined &&
      !(tokenField && optionalString(target[tokenField]))) {
    throw new BridgeError(
      `${path} is required without a writeIntent contextId`,
      "INVALID_ARGUMENT",
      { field: path },
    );
  }
}

type ObjectIndex = "noteIndex" | "pitchControlIndex";

function bindIndexedGuard(
  item: JsonRecord,
  canonical: ObjectIndex,
  context: V3ContextEntry | undefined,
  path = "fingerprint",
  acceptsToken = false,
): void {
  if (item[canonical] !== undefined && item.index !== undefined &&
      item[canonical] !== item.index) {
    scopeMismatch(`${canonical} conflicts with index`, canonical);
  }
  if (item.expectedGuardToken !== undefined || (item.guardToken !== undefined && !acceptsToken)) {
    throw new BridgeError("guardToken is not supported for this target", "INVALID_ARGUMENT");
  }
  const index = optionalInteger(item[canonical] ?? item.index);
  if (index === undefined || index < 1) {
    throw new BridgeError(`${canonical} or index must be a 1-based integer`, "INVALID_ARGUMENT");
  }
  item[canonical] = index;
  delete item.index;
  const held = canonical === "noteIndex"
    ? context?.noteFingerprints.get(index)
    : context?.pitchControlFingerprints.get(index);
  bindGuard(item, "fingerprint", context, held, path, acceptsToken ? "guardToken" : undefined);
}

function expandGuardedArray(
  args: JsonRecord,
  field: string,
  canonical: ObjectIndex,
  context: V3ContextEntry | undefined,
  acceptsToken = false,
): void {
  const items = args[field];
  if (!Array.isArray(items)) return;
  args[field] = items.map((value, i) => {
    const item = { ...asRecord(value, `${field}[]`) };
    bindIndexedGuard(item, canonical, context, `${field}[${i + 1}].fingerprint`, acceptsToken);
    return item;
  });
}

const PRESET_PARAMETERS = new Map([
  ["scoop", "pitchDelta"],
  ["falloff", "pitchDelta"],
  ["crescendo", "loudness"],
  ["breathiness", "breathiness"],
]);

function bindAutomation(
  action: string,
  update: JsonRecord,
  context: V3ContextEntry | undefined,
): string {
  const preset = action === "apply_expression_preset";
  const parameter = preset
    ? PRESET_PARAMETERS.get(optionalString(update.preset) ?? "")
    : optionalString(update.parameter);
  if (!parameter) throw new BridgeError("Unknown automation target", "INVALID_ARGUMENT");
  if (preset && update.parameter !== undefined && update.parameter !== parameter) {
    scopeMismatch("The supplied parameter conflicts with the preset", "parameter");
  }
  if (update.expectedGuardToken !== undefined && action !== "set_automation_points") {
    throw new BridgeError("This action does not accept expectedGuardToken", "INVALID_ARGUMENT");
  }
  const field = preset ? "expectedAutomationFingerprint" : "expectedFingerprint";
  bindGuard(update, field, context, context?.automationFingerprints.get(parameter),
    field, "expectedGuardToken");

  const ranges = context?.automationRanges;
  const samples = context?.sampledPositions;
  if (!ranges && !samples) return parameter;
  const checkRange = (begin: unknown, end: unknown) => {
    if (typeof begin === "number" && typeof end === "number" && begin <= end &&
        (ranges?.some(([left, right]) => begin >= left && end <= right) ||
          (begin === end && samples?.has(begin)))) return;
    scopeMismatch("Automation write exceeds the range read by contextId", field);
  };
  if (update.clearMode === "all" || update.interpolationMethod !== undefined ||
      action === "script_data") {
    scopeMismatch("A full automation read is required for a whole-curve change", field);
  }
  if (preset || action === "simplify_automation") {
    checkRange(update.beginPosition, update.endPosition);
  } else if (action === "clear_automation" || update.clearMode === "range") {
    checkRange(update.rangeBegin, update.rangeEnd);
  }
  if (Array.isArray(update.points)) {
    for (const value of update.points) {
      const { position } = asRecord(value, "points[]");
      checkRange(position, position);
    }
  }
  return parameter;
}

function expandTuning(args: JsonRecord, context: V3ContextEntry | undefined): void {
  if (args.voice !== undefined || args.referenceFingerprint !== undefined) {
    bindGuard(args, "referenceFingerprint", context, context?.referenceFingerprint);
  }
  if (Array.isArray(args.automations)) {
    const seen = new Set<string>();
    args.automations = args.automations.map((value) => {
      const update = { ...asRecord(value, "automations[]") };
      const parameter = bindAutomation("apply_group_tuning", update, context);
      if (seen.has(parameter)) {
        throw new BridgeError("Duplicate automation parameter in tuning batch", "INVALID_ARGUMENT");
      }
      seen.add(parameter);
      return update;
    });
  }
  if (args.pitchControls !== undefined) {
    const controls = { ...asRecord(args.pitchControls, "pitchControls") };
    if (controls.add !== undefined && context?.targetKind === "automation") {
      scopeMismatch("A curve context cannot create pitch controls", "pitchControls");
    }
    for (const field of ["edits", "deletes"]) {
      expandGuardedArray(controls, field, "pitchControlIndex", context);
    }
    args.pitchControls = controls;
  }
}

function compatibleContextKinds(
  action: string,
  args: JsonRecord,
): readonly V3ContextTargetKind[] {
  if (action === "script_data" || action === "get_script_data") {
    return metadataTargetFor(args.objectType)?.kinds ?? [];
  }
  if (action === "set_selection") {
    const scope = optionalString(args.scope) ?? "pianoRoll";
    const operation = optionalString(args.operation);
    const kind = optionalString(args.kind);
    if (
      scope === "pianoRoll" &&
      (operation === "replace" ||
        operation === "add" ||
        operation === "remove") &&
      (kind === "notes" ||
        kind === "pitchControls" ||
        kind === "automationPoints")
    ) {
      return ["group", "automation"];
    }
    return [];
  }
  return contextKindsForAction(action);
}

function assertContextCompatible(
  action: string,
  context: V3ContextEntry,
  accepted: readonly V3ContextTargetKind[],
): void {
  if (context.targetKind && accepted.includes(context.targetKind)) return;
  throw new BridgeError(
    `contextId from ${context.sourceAction ?? "another read"} cannot target ${action}`,
    "CONTEXT_INCOMPATIBLE",
    {
      action,
      sourceAction: context.sourceAction,
      targetKind: context.targetKind,
      acceptedTargetKinds: accepted,
    },
  );
}

function expandRoles(
  action: string,
  args: JsonRecord,
  context: V3ContextEntry | undefined,
  contexts: V3ContextStore,
  roles: NonNullable<ReturnType<typeof contextRolesForAction>>,
  mode: V3ContextMode | undefined,
): void {
  const sourceId = args.sourceContextId;
  const destinationId = args.destinationContextId;
  delete args.sourceContextId;
  delete args.destinationContextId;

  // A single top-level handle identifies the destination for Voice copy.
  // For different endpoint kinds the handle's target kind determines its role.
  const primary = context?.targetKind === roles.destination.kind ? "destination" : "source";
  let previous = context;
  const allowed = new Set<string>();
  for (const role of ["source", "destination"] as const) {
    const spec = roles[role];
    const id = role === "source" ? sourceId : destinationId;
    let bound = role === primary ? context : undefined;
    if (id !== undefined) {
      if (typeof id !== "string" || !id) {
        throw new BridgeError(`${role}ContextId must be a context handle`, "INVALID_ARGUMENT");
      }
      const named = contexts.resolve(id, mode);
      if (bound && bound !== named) {
        scopeMismatch(`${role}ContextId conflicts with contextId`, `${role}ContextId`);
      }
      bound = named;
    }
    if (bound) {
      assertContextCompatible(action, bound, [spec.kind]);
      if (previous && previous.sessionToken !== bound.sessionToken) {
        throw new BridgeError("The targets belong to different sessions", "SYNTHV_SESSION_CHANGED");
      }
      previous = bound;
    }
    for (const [key, field] of Object.entries(spec.fields)) {
      allowed.add(field);
      if (bound) {
        const value = bound[key as keyof V3ContextEntry];
        if (value === undefined) {
          scopeMismatch(`${role} context does not contain ${field}`, field);
        }
        mergeContextField(args, field, value);
      } else if ((sourceId !== undefined || destinationId !== undefined) &&
          key.endsWith("Fingerprint")) {
        // One named handle may be paired with an explicitly guarded endpoint.
        bindGuard(args, field, undefined, undefined);
      }
    }
  }
  for (const field of Object.keys(args)) {
    if (/(?:index|uuid|fingerprint|guardToken)$/iu.test(field) && !allowed.has(field)) {
      throw new BridgeError(`${field} is not a locator for ${action}`, "INVALID_ARGUMENT");
    }
  }
}

function expandMetadata(args: JsonRecord, context: V3ContextEntry | undefined): void {
  const target = metadataTargetFor(args.objectType);
  if (!target) return;
  const field = target.guard;
  if ((args.noteIndex !== undefined && field !== "noteIndex") ||
      (args.pitchControlIndex !== undefined && field !== "pitchControlIndex") ||
      (args.parameter !== undefined && field !== "automation")) {
    throw new BridgeError("Metadata locator conflicts with objectType", "INVALID_ARGUMENT");
  }
  if (context) {
    if (context.targetKind === "track") {
      mergeContextField(args, "trackIndex", context.trackIndex);
    } else if (context.targetKind !== "timeAxis") {
      mergeGroupLocator(args, context);
    }
  }
  if (field === "noteIndex" || field === "pitchControlIndex") {
    bindIndexedGuard(args, field, context);
  } else if (field === "automation") {
    bindAutomation("script_data", args, context);
  } else if (field !== "expectedFingerprint" || context) {
    bindGuard(args, field, context, context?.[field]);
    if (field === "groupUuid" && args.referenceFingerprint !== undefined) {
      bindGuard(args, "referenceFingerprint", context, context?.referenceFingerprint);
    }
  }
}

function mergeGroupLocator(result: JsonRecord, context: V3ContextEntry): void {
  if (context.targetKind === "reference" && result.groupUuid !== undefined) {
    scopeMismatch("The reference does not hold a Group UUID", "groupUuid");
  }
  mergeContextField(result, "trackIndex", context.trackIndex);
  mergeContextField(result, "groupIndex", context.groupIndex);
  mergeContextField(result, "groupUuid", context.groupUuid);
}

function expandContext(
  action: string,
  args: JsonRecord,
  contextId: string | undefined,
  contexts: V3ContextStore,
  requiredMode?: V3ContextMode | "preview",
): JsonRecord {
  const result = { ...args };
  const policy = optionalCommandPolicy(action);
  const cloneIntents = policy?.cloneIntents;
  if (cloneIntents !== undefined) {
    if (Object.prototype.hasOwnProperty.call(result, "deepCopy")) {
      throw new BridgeProtocolError(
        `${action} args.deepCopy is not accepted; use cloneIntent`,
      );
    }
    const cloneIntent = optionalString(result.cloneIntent);
    if (cloneIntent === undefined) {
      throw new BridgeProtocolError(`${action} args.cloneIntent is required`);
    }
    if (!cloneIntents.some((allowed) => allowed === cloneIntent)) {
      throw new BridgeProtocolError(
        `${action} args.cloneIntent must be ${cloneIntents.join(" or ")}`,
      );
    }
  }
  if (action === "add_notes" || action === "import_monophonic_score") {
    result.grouping ??= "ensureNonMain";
  }
  if (
    action === "transform_notes" &&
    result.target !== undefined &&
    result.target !== "contextNotes"
  ) {
    throw new BridgeProtocolError(
      "transform_notes args.target must be contextNotes",
    );
  }
  if (
    action === "transform_notes" &&
    result.target === "contextNotes" &&
    contextId === undefined
  ) {
    throw new BridgeProtocolError(
      "transform_notes args.target=contextNotes requires a fresh contextId",
    );
  }
  const mode = requiredMode === "preview" ? "readOnly" :
    policy?.category === "edit" || policy?.category === "delete" ? "writeIntent" : requiredMode;
  const context = contextId === undefined ? undefined : contexts.resolve(contextId, mode);
  const roles = contextRolesForAction(action);
  if (roles) {
    expandRoles(action, result, context, contexts, roles, mode);
    return result;
  }
  if (result.sourceContextId !== undefined || result.destinationContextId !== undefined) {
    throw new BridgeError(`${action} does not accept role-specific contexts`, "INVALID_ARGUMENT");
  }
  if (context) {
    assertContextCompatible(action, context, compatibleContextKinds(action, result));
  }
  const expansion = contextExpansionForAction(action);
  if (expansion?.sharedGroupContent) {
    if (result.sharedGroupPolicy === "allowAllReferences" && result.expectedReferenceCount === undefined) {
      throw new BridgeError("allowAllReferences requires expectedReferenceCount", "INVALID_ARGUMENT");
    }
    if (context?.referenceCount !== undefined && result.expectedReferenceCount !== undefined &&
        context.referenceCount !== result.expectedReferenceCount) {
      throw new BridgeError("Reference count conflicts with contextId", "STALE_GROUP_REFERENCE_COUNT");
    }
  }

  if (action === "script_data" || action === "get_script_data") {
    if (action === "script_data" || context) expandMetadata(result, context);
    return result;
  }
  if (context) {
    if (expansion?.groupLocator || action === "set_selection") {
      mergeGroupLocator(result, context);
    }
    if (expansion?.trackGuard || expansion?.trackLocator) {
      mergeContextField(result, "trackIndex", context.trackIndex);
      if (!expansion.requiredGuard && (expansion.trackGuard || result.trackFingerprint !== undefined)) {
        mergeContextField(result, "trackFingerprint", context.trackFingerprint);
      }
    }
    if (expansion?.referenceGuard && !expansion.requiredGuard) {
      mergeContextField(result, "referenceFingerprint", context.referenceFingerprint);
    }
    if (expansion?.libraryLocator || action === "clone_note_group") {
      mergeContextField(result, "libraryIndex", context.libraryIndex);
      mergeContextField(result, "groupUuid", context.groupUuid);
      if (action === "clone_note_group") {
        mergeGroupLocator(result, context);
        mergeContextField(result, "expectedFingerprint", context.expectedFingerprint);
      }
    }
    if (action === "create_harmony_track") {
      mergeContextField(result, "sourceTrackIndex", context.trackIndex);
      mergeContextField(result, "sourceTrackFingerprint", context.trackFingerprint);
    }
  }
  const guard = expansion?.requiredGuard;
  if (guard) bindGuard(result, guard, context, context?.[guard]);
  if (expansion?.libraryLocator) {
    if (result.libraryIndex === undefined && result.groupUuid === undefined) {
      throw new BridgeError("Specify a library Group locator or contextId", "INVALID_ARGUMENT");
    }
    // A known shared deletion needs explicit all-reference intent. The host
    // must also re-count, even when a previous read reported zero references.
    if ((context?.referenceCount ?? 0) > 1 && result.sharedGroupPolicy !== "allowAllReferences") {
      throw new BridgeError("Deleting this Group removes all its references", "SHARED_GROUP_WRITE",
        { referenceCount: context?.referenceCount });
    }
  }

  if (action === "transform_notes" && result.target === "contextNotes" && context) {
    if (result.notes !== undefined) {
      throw new BridgeProtocolError(
        "transform_notes args.target=contextNotes cannot be combined with args.notes",
      );
    }
    const notes = [...context.noteFingerprints.keys()]
      .sort((left, right) => left - right)
      .map((noteIndex) => ({ noteIndex }));
    if (notes.length === 0 || notes.length > 512) {
      throw new BridgeProtocolError("transform_notes requires between 1 and 512 context notes");
    }
    result.notes = notes;
    delete result.target;
  }

  if (expansion?.noteArrayField) {
    expandGuardedArray(result, expansion.noteArrayField, "noteIndex", context,
      action === "set_note_phoneme_properties");
  }
  if (expansion?.pitchArrayField) {
    expandGuardedArray(result, expansion.pitchArrayField, "pitchControlIndex", context);
  }
  if (expansion?.retakeGuard) bindIndexedGuard(result, "noteIndex", context);
  if (action === "apply_expression_preset" && result.preset === "vibrato") {
    if (result.parameter !== undefined || result.expectedAutomationFingerprint !== undefined) {
      throw new BridgeError("Vibrato targets notes and cannot accept an automation guard", "INVALID_ARGUMENT");
    }
  } else if (expansion?.automationGuard || action === "apply_expression_preset") {
    bindAutomation(action, result, context);
  }
  if (action === "apply_group_tuning") expandTuning(result, context);
  return result;
}

export const v3Testing = {
  addNestedContexts,
  expandContext,
  normalizePhraseReadInclude,
  ...queryProjectorTesting,
  waitForSessionTokenChange,
};

function expandTransactionContexts(
  args: JsonRecord,
  contexts: V3ContextStore,
): JsonRecord {
  if (!Array.isArray(args.steps)) {
    return args;
  }
  const expandSteps = (value: unknown, path: string): unknown => {
    if (!Array.isArray(value)) {
      return value;
    }
    return value.map((stepValue) => {
      const step = asRecord(stepValue, `${path}[]`);
      const action = optionalString(step.action);
      if (action === undefined) {
        return step;
      }
      const payload = asRecord(step.payload, `${path}[].payload`);
      const contextId = optionalString(step.contextId ?? payload.contextId);
      const cleanPayload = { ...payload };
      delete cleanPayload.contextId;
      return {
        ...step,
        payload: expandContext(
          action,
          cleanPayload,
          contextId,
          contexts,
          "writeIntent",
        ),
        contextId: undefined,
      };
    });
  };
  return {
    ...args,
    steps: expandSteps(args.steps, "steps"),
    ...(args.rollbackSteps === undefined
      ? {}
      : { rollbackSteps: expandSteps(args.rollbackSteps, "rollbackSteps") }),
  };
}

function minimalWriteResult(
  action: string,
  value: unknown,
  contexts: V3ContextStore,
  guardTokens: GuardTokenStore,
  sessionToken: string | undefined,
): JsonRecord {
  const root = asRecord(value, "result");
  const receipt = commandOutcome(action, root);
  addNestedContexts(
    action,
    root,
    contexts,
    guardTokens,
    "writeIntent",
    sessionToken,
  );
  if (typeof root.contextId === "string") receipt.contextId = root.contextId;
  return receipt;
}

async function invokeV3(
  definitions: ActionToolDefinitions,
  action: string,
  args: JsonRecord,
): Promise<CallToolResult> {
  try {
    return await invokeActionTool(definitions, action, args);
  } catch (error) {
    return errorResult(error);
  }
}

export interface V3SessionChange {
  readonly previousSessionToken: string;
  readonly currentSessionToken: string | undefined;
}

export class V3SessionTracker {
  private sessionToken: string | undefined;
  private generation = new AbortController();

  public get invalidated(): AbortSignal {
    return this.generation.signal;
  }

  public observe(sessionToken: string | undefined): V3SessionChange | undefined {
    sessionToken = sessionToken || undefined;
    if (this.sessionToken === undefined) {
      this.sessionToken = sessionToken;
      return undefined;
    }
    if (this.sessionToken === sessionToken) {
      return undefined;
    }
    const change = {
      previousSessionToken: this.sessionToken,
      currentSessionToken: sessionToken,
    };
    this.sessionToken = sessionToken;
    this.generation.abort();
    this.generation = new AbortController();
    return change;
  }
}

async function waitForSessionTokenChange(
  getSessionToken: () => Promise<string | undefined>,
  previousSessionToken: string,
  timeoutMs = 5_000,
  pollIntervalMs = 25,
): Promise<string | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const currentSessionToken = await getSessionToken();
    if (
      currentSessionToken !== undefined &&
      currentSessionToken.length > 0 &&
      currentSessionToken !== previousSessionToken
    ) {
      return currentSessionToken;
    }
    if (Date.now() >= deadline) {
      return undefined;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, pollIntervalMs);
    });
  }
}

export const V3_INTERNAL_ADAPTER_NAMES = {
  status: "v3_internal_status",
  describe: "v3_internal_describe",
  query: "v3_internal_query",
  edit: "v3_internal_command_edit",
  delete: "v3_internal_command_delete",
  transaction: "v3_internal_transaction",
  ui: "v3_internal_ui",
  review: "v3_internal_review",
} as const;

export function registerV3InternalAdapters(
  registerTool: RegisterTool,
  definitions: ActionToolDefinitions,
  guardTokens: GuardTokenStore,
  getSessionToken?: () => Promise<string | undefined>,
): void {
  const contexts = new V3ContextStore();
  const snapshots = new V3SnapshotCache();
  const sessionTracker = new V3SessionTracker();
  const observeSessionToken = (
    sessionToken: string | undefined,
  ): V3SessionChange | undefined => {
    const change = sessionTracker.observe(sessionToken);
    if (change !== undefined) {
      contexts.clear();
      guardTokens.clear();
      snapshots.clear();
    }
    return change;
  };
  const observeSession = async (write = false) => {
    const token = await getSessionToken?.();
    const sessionChange = observeSessionToken(token);
    const invalidated = sessionTracker.invalidated;
    if (getSessionToken) {
      pinIpcSession({
        token,
        invalidated,
        invalidate: () => {
          if (!invalidated.aborted) observeSessionToken(undefined);
        },
      });
    }
    // Never relabel a late reply with the session observed after its arrival.
    const verifiedSession = (current: string | undefined) => {
      if (!invalidated.aborted) observeSessionToken(current);
      if (invalidated.aborted || current !== token) {
        throw new BridgeError(
          "SynthV changed sessions before the result could be used.",
          "SYNTHV_SESSION_CHANGED",
          {
            cachesCleared: true,
            requiredAction: "read_target_again",
            ...(write ? { outcomeUnknown: true } : {}),
          },
        );
      }
      return token;
    };
    return { sessionChange, verifiedSession };
  };
  const sessionChangedError = (change: V3SessionChange): BridgeError =>
    new BridgeError(
      "SynthV was restarted or the Bridge was reloaded. Cached contexts and Guard Tokens were cleared; read the target again before writing.",
      "SYNTHV_SESSION_CHANGED",
      {
        ...change,
        cachesCleared: true,
        requiredAction: "read_target_again",
      },
    );
  const sessionResetResult = (change: V3SessionChange): JsonRecord => ({
    code: "SYNTHV_SESSION_CHANGED",
    message:
      "SynthV session changed. Cached contexts and Guard Tokens were cleared.",
    ...change,
    cachesCleared: true,
  });
  const argsSchema = z.record(z.string(), z.unknown()).default({});
  const actionSchema = z
    .string()
    .min(1)
    .max(100)
    .describe("Action name returned by sv_describe.");
  const contextIdSchema = z
    .string()
    .min(20)
    .max(128)
    .optional()
    .describe("Fresh contextId returned by sv_query.");

  registerTool(
    V3_INTERNAL_ADAPTER_NAMES.status,
    {
      title: "SynthV Status",
      description: "Read Bridge/host status, ping, or hot-reload the Bridge.",
      inputSchema: {
        operation: z.enum(["bridge", "host", "ping", "reload"]).default("bridge"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      const reloadPreviousSessionToken =
        input.operation === "reload" && getSessionToken !== undefined
          ? await getSessionToken()
          : undefined;
      if (reloadPreviousSessionToken !== undefined) {
        observeSessionToken(reloadPreviousSessionToken);
      }
      const result = await invokeV3(
        definitions,
        STATUS_OPERATIONS[input.operation],
        {},
      );
      if (input.operation === "bridge" && !result.isError) {
        const root = asRecord(readJsonResult(result), "status");
        const status = root.status as JsonRecord | null;
        const change = observeSessionToken(
          root.connected === true ? optionalString(status?.sessionToken) : undefined,
        );
        if (change) return jsonResult({ ...root, sessionReset: sessionResetResult(change) });
      }
      if (
        input.operation !== "reload" ||
        result.isError ||
        getSessionToken === undefined ||
        reloadPreviousSessionToken === undefined
      ) {
        return result;
      }
      const currentSessionToken = await waitForSessionTokenChange(
        getSessionToken,
        reloadPreviousSessionToken,
      );
      if (currentSessionToken === undefined) {
        return result;
      }
      const change = observeSessionToken(currentSessionToken);
      const root = asRecord(readJsonResult(result), "result");
      root.previousSessionToken = reloadPreviousSessionToken;
      root.sessionToken = currentSessionToken;
      root.cachesCleared = change !== undefined;
      root.sessionChangeObserved = true;
      return jsonResult(root);
    },
  );

  registerTool(
    V3_INTERNAL_ADAPTER_NAMES.describe,
    {
      title: "Describe SynthV Actions",
      description:
        "List available actions or return just-in-time schemas for up to 16 actions.",
      inputSchema: {
        actions: z.array(z.string().min(1).max(100)).max(16).default([]),
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        if (input.actions.length === 0) {
          return jsonResult(catalog(definitions));
        }
        return jsonResult({
          actions: input.actions.map((action) => {
            const tool = definitions.get(action);
            if (tool === undefined) {
              throw new BridgeProtocolError(`Unknown SynthV action: ${action}`);
            }
            return describeActionTool(action, tool);
          }),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerTool(
    V3_INTERNAL_ADAPTER_NAMES.query,
    {
      title: "Read SynthV",
      description:
        "Run one read action. Reuse contextId for scoped reads/writes; phrase and Group Voice reads default to compact projected data. For get_phrase_context, top-level include is canonical and args.include is promoted when supplied alone.",
      inputSchema: {
        action: actionSchema,
        args: argsSchema,
        contextId: contextIdSchema,
        contextMode: z
          .enum(["readOnly", "writeIntent"])
          .default("readOnly"),
        include: z.array(z.enum(V3_INCLUDE_VALUES)).max(V3_INCLUDE_VALUES.length).optional(),
        fields: z
          .array(z.string().min(1).max(100))
          .max(64)
          .describe(
            "Filters top-level keys of the result root only. Nested collections such as get_track_notes groups[].notes are not column-filtered; use dense or a narrower page instead.",
          )
          .optional(),
        dense: z.enum(["auto", "never", "always"]).default("auto"),
        debug: z.boolean().default(false),
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        assertActionCategory(definitions, input.action, "read");
        const { sessionChange, verifiedSession } = await observeSession();
        if (sessionChange !== undefined && input.contextId !== undefined) {
          throw sessionChangedError(sessionChange);
        }
        const includeWasExplicit =
          input.action === "get_phrase_context" &&
          (input.include !== undefined ||
            Object.prototype.hasOwnProperty.call(input.args, "include"));
        const rawArgs = { ...input.args };
        const include =
          input.action === "get_phrase_context"
            ? normalizePhraseReadInclude(input.include, rawArgs)
            : input.include;
        if (countOnly(input.action, input.fields)) rawArgs.countOnly = true;
        const prepared = prepareQueryArguments(input.action, rawArgs);
        let args = expandContext(
          input.action,
          prepared.args,
          input.contextId,
          contexts,
        );
        if (input.action === "get_phrase_context") {
          args = {
            ...args,
            include,
            automationParameters: include?.includes("automation") || include?.includes("automationDefinitions")
              ? args.automationParameters
              : [],
            recommendationLimit: include?.includes("recommendations")
              ? args.recommendationLimit
              : 0,
            pitchAnalysisFrames: include?.includes("pitchAnalysis")
              ? args.pitchAnalysisFrames
              : 0,
          };
        } else if (
          input.action === "get_note_phoneme_data" ||
          input.action === "get_automation" ||
          input.action === "sample_automation"
        ) {
          args.responseMode = "compact";
        }
        const result = await invokeActionTool(definitions, input.action, args);
        if (result.isError) {
          return result;
        }
        const root = asRecord(readJsonResult(result), "result");
        const shadowSource = snapshotQueryProjectionSource(
          input.action,
          root,
        );
        if (sessionChange !== undefined) {
          root.sessionReset = sessionResetResult(sessionChange);
        }
        const page = contexts.stagePage();
        addNestedContexts(
          input.action,
          root,
          page,
          guardTokens,
          input.contextMode,
          verifiedSession(await getSessionToken?.()),
        );
        if (rawArgs.limit === undefined && input.fields === undefined) {
          fitListWindow(input.action, root, shadowSource);
        }
        const projectionStartedAtMs = Date.now();
        const projected = projectQueryResult(
          input.action,
          root,
          {
            ...(include === undefined ? {} : { include }),
            ...(input.fields === undefined ? {} : { fields: input.fields }),
            dense: input.dense,
            debug: input.debug,
            explicitlyScoped:
              prepared.explicitlyScoped ||
              includeWasExplicit ||
              input.fields !== undefined,
            ...(shadowSource === undefined ? {} : { shadowSource }),
          },
        );
        traceStage("queryProjected", {
          action: input.action,
          durationMs: Date.now() - projectionStartedAtMs,
          responseCharacters: projected.responseCharacters,
          responseBytes: projected.responseBytes,
          budgetExceeded: projected.budgetExceeded,
          budgetClass: projected.budgetClass,
          projectionStrategy: projected.strategy,
        });
        enforceQueryResponseBudget(input.action, projected);
        page.commit(projected.publicProjection);
        const shadow = projected.shadow;
        if (shadow !== undefined) {
          traceStage("shadowProjected", {
            action: input.action,
            projectionParity: shadow.state,
            comparedFieldCount: shadow.comparedFieldCount,
            ...(shadow.comparedItemCount === undefined
              ? {}
              : { comparedItemCount: shadow.comparedItemCount }),
            differenceCount: shadow.differenceCount,
            privateFieldCount: shadow.privateFieldCount,
          });
        }
        return jsonResult(projected.publicProjection);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  const registerWrite = (
    name:
      | typeof V3_INTERNAL_ADAPTER_NAMES.edit
      | typeof V3_INTERNAL_ADAPTER_NAMES.delete,
    category: "edit" | "delete",
  ): void => {
    registerTool(
      name,
      {
        title: category === "edit" ? "Edit SynthV" : "Delete SynthV Data",
        description:
          category === "edit"
            ? "Run one validated project-write action. Prefer a fresh contextId; minimal acknowledgements are the default."
            : "Run one validated delete/clear action with fresh guards. Minimal acknowledgements are the default.",
        inputSchema: {
          action: actionSchema,
          args: argsSchema,
          contextId: contextIdSchema,
          response: z.enum(["minimal", "preview"]).default("minimal"),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: category === "delete",
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async (input) => {
        try {
          assertActionCategory(definitions, input.action, category);
          assertV3CapabilityEnabled(input.action, input.args);
          const { sessionChange, verifiedSession } = await observeSession(true);
          if (sessionChange !== undefined) {
            throw sessionChangedError(sessionChange);
          }
          const args = expandContext(
            input.action,
            { ...input.args },
            input.contextId,
            contexts,
            input.response === "preview" ? "preview" : "writeIntent",
          );
          if (
            input.action === "set_note_phoneme_properties" ||
            input.action === "set_automation_points"
          ) {
            args.responseMode = input.response === "preview" ? "full" : "compact";
          }
          const invoke = () => invokeActionTool(definitions, input.action, args);
          const result = await (input.response === "preview" ? previewCommand(invoke) : invoke());
          if (input.response === "preview" && !result.isError) {
            return jsonResult(previewResult(input.action, asRecord(readJsonResult(result), "preview")));
          }
          if (result.isError) {
            return result;
          }
          return jsonResult(
            minimalWriteResult(
              input.action,
              readJsonResult(result),
              contexts,
              guardTokens,
              verifiedSession(await getSessionToken?.()),
            ),
          );
        } catch (error) {
          return errorResult(error);
        }
      },
    );
  };
  registerWrite(V3_INTERNAL_ADAPTER_NAMES.edit, "edit");
  registerWrite(V3_INTERNAL_ADAPTER_NAMES.delete, "delete");

  registerTool(
    V3_INTERNAL_ADAPTER_NAMES.transaction,
    {
      title: "Run SynthV Transaction",
      description:
        "Apply or roll back a validated transaction. Step payloads may carry contextId.",
      inputSchema: {
        action: z.enum(["apply_transaction", "rollback_transaction"]),
        args: argsSchema,
        response: z.enum(["minimal", "full"]).default("minimal"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        assertActionCategory(definitions, input.action, "transaction");
        assertV3CapabilityEnabled(input.action, input.args);
        const { sessionChange, verifiedSession } = await observeSession(true);
        if (sessionChange !== undefined) {
          throw sessionChangedError(sessionChange);
        }
        const args =
          input.action === "apply_transaction"
            ? expandTransactionContexts({ ...input.args }, contexts)
            : input.args;
        const result = await invokeActionTool(definitions, input.action, args);
        if (result.isError || input.response === "full") {
          return result;
        }
        return jsonResult(
          minimalWriteResult(
            input.action,
            readJsonResult(result),
            contexts,
            guardTokens,
            verifiedSession(await getSessionToken?.()),
          ),
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerTool(
    V3_INTERNAL_ADAPTER_NAMES.ui,
    {
      title: "Control SynthV UI",
      description:
        "Run a selection, viewport, clipboard, dialog, snapping, coordinate, or playback action.",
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
    async (input) => {
      try {
        assertActionCategory(definitions, input.action, "ui");
        const { sessionChange, verifiedSession } = await observeSession();
        if (sessionChange !== undefined && input.contextId !== undefined) {
          throw sessionChangedError(sessionChange);
        }
        const result = await invokeActionTool(
          definitions,
          input.action,
          expandContext(
            input.action,
            { ...input.args },
            input.contextId,
            contexts,
          ),
        );
        if (
          result.isError ||
          (input.action !== "get_selection" && input.action !== "set_selection")
        ) {
          return result;
        }
        const root = asRecord(readJsonResult(result), "result");
        if (sessionChange !== undefined) {
          root.sessionReset = sessionResetResult(sessionChange);
        }
        addNestedContexts(
          "get_selection",
          root,
          contexts,
          guardTokens,
          "readOnly",
          verifiedSession(await getSessionToken?.()),
        );
        queryProjectorTesting.stripDiagnostics(root);
        return jsonResult(root);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerTool(
    V3_INTERNAL_ADAPTER_NAMES.review,
    {
      title: "Read SynthV Sidebar Status",
      description: "Read the optional connection-only Sidebar runtime status.",
      inputSchema: {
        operation: z.literal("status").default("status"),
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const action = SIDEBAR_OPERATIONS[input.operation];
        return await invokeActionTool(definitions, action, {});
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
