import { z } from "zod";

import type {
  ActionDefinition,
  ActionToolDefinitions,
} from "./action-registry.js";
import { BridgeError } from "./errors.js";
import { describeV3CapabilityStability } from "./v3-capability-stability.js";
import {
  contextExpansionForAction,
  contextRolesForAction,
  contextKindsForAction,
  isV3InfrastructureAction,
  optionalCommandPolicy,
} from "./v3-command-policy.js";

type JsonRecord = Record<string, unknown>;
type Category = "read" | "edit" | "delete" | "ui" | "transaction";

export function publicToolFor(category: Category): string {
  if (category === "read") return "sv_query";
  if (category === "ui") return "sv_ui";
  return "sv_command";
}

function categoryFor(name: string, tool: ActionDefinition): Category {
  const resolved =
    optionalCommandPolicy(name)?.category ??
    (tool.annotations.readOnlyHint ? "read" : undefined);
  if (
    !resolved ||
    resolved === "runtime" ||
    resolved === "review" ||
    isV3InfrastructureAction(name)
  ) {
    throw unknownAction();
  }
  return resolved;
}

function unknownAction(): BridgeError {
  return new BridgeError(
    "Unknown SynthV action. Use sv_describe to list public actions.",
    "UNKNOWN_ACTION",
  );
}

export function publicActionDefinition(
  definitions: ActionToolDefinitions,
  action: string,
): ActionDefinition {
  const tool = definitions.get(action);
  if (!tool || isV3InfrastructureAction(action)) throw unknownAction();
  return tool;
}

export function assertActionCategory(
  definitions: ActionToolDefinitions,
  action: string,
  category: Category | "command",
): void {
  const actual = categoryFor(action, publicActionDefinition(definitions, action));
  if (category === "command" && publicToolFor(actual) === "sv_command") return;
  if (actual !== category) {
    throw new BridgeError(
      `Use ${publicToolFor(actual)} for ${action}`,
      "INVALID_ACTION",
      { action, tool: publicToolFor(actual) },
    );
  }
}

function contextSources(name: string): string[] {
  const expansion = contextExpansionForAction(name);
  if (name === "set_track_mixer") return ["get_track_mixer", "list_tracks"];
  if (
    expansion?.noteArrayField ||
    name === "apply_group_tuning" ||
    optionalCommandPolicy(name)?.postconditionStrategy === "trialReadback"
  )
    return ["get_phrase_context"];
  if (expansion?.pitchArrayField) return ["get_pitch_controls"];
  if (expansion?.retakeGuard) return ["get_note_retakes"];
  if (expansion?.automationGuard) return ["get_automation"];
  const sources = new Set<string>();
  for (const kind of contextKindsForAction(name)) {
    if (kind === "track") sources.add("list_tracks");
    if (kind === "reference") sources.add("get_track_notes");
    if (kind === "group") sources.add("get_group_voice");
    if (kind === "libraryGroup") sources.add("list_note_groups");
    if (kind === "timeAxis") sources.add("get_time_axis");
  }
  return [...sources];
}

/** The public input precedes Context expansion and Zod defaults. */
export function describeActionTool(
  name: string,
  tool: ActionDefinition,
): JsonRecord {
  const category = categoryFor(name, tool);
  const policy = optionalCommandPolicy(name);
  const expansion = contextExpansionForAction(name);
  const stability = describeV3CapabilityStability(name);
  const schema = z.toJSONSchema(tool.inputSchema, { io: "input" });
  delete schema.$schema;
  // Root unions of strict argument objects still follow the object contract.
  // Keep the branches and their mutually exclusive required fields intact.
  if (
    schema.anyOf?.length &&
    schema.anyOf.every(
      (option) => typeof option === "object" && option.type === "object",
    )
  ) {
    schema.type = "object";
  }
  const properties = (schema.properties ??= {});
  const supplied = new Set<string>();
  const roles = contextRolesForAction(name);
  if (roles) {
    for (const [role, target] of Object.entries(roles)) {
      properties[role + "ContextId"] = {
        type: "string",
        description: `Fresh ${target.kind} writeIntent Context for the ${role}. Pass inside args.`,
      };
      for (const field of Object.values(target.fields)) supplied.add(field);
    }
  }
  if (expansion?.libraryLocator) {
    for (const field of ["libraryIndex", "groupUuid", "expectedFingerprint"])
      supplied.add(field);
  }

  if (
    expansion?.trackGuard ||
    expansion?.trackLocator ||
    expansion?.groupLocator
  ) {
    supplied.add("trackIndex");
  }
  if (expansion?.groupLocator) {
    supplied.add("groupIndex");
    supplied.add("groupUuid");
  }
  if (expansion?.trackGuard) supplied.add("trackFingerprint");
  if (expansion?.referenceGuard) supplied.add("referenceFingerprint");
  if (expansion?.automationGuard || policy?.contextKinds.includes("timeAxis")) {
    supplied.add("expectedFingerprint");
  }
  if (expansion?.retakeGuard) supplied.add("fingerprint");
  if (expansion?.sharedGroupContent) {
    properties.sharedGroupPolicy = {
      type: "string",
      enum: ["reject", "allowAllReferences"],
      default: "reject",
      description:
        "Shared content changes need explicit allowAllReferences and a fresh expectedReferenceCount.",
    };
    properties.expectedReferenceCount = {
      type: "integer",
      minimum: 1,
      description: "Current referenceCount from list_note_groups.",
    };
  }
  if (name === "transform_notes") {
    properties.target = {
      const: "contextNotes",
      description:
        "Use exactly the notes covered by contextId instead of passing notes.",
    };
    supplied.add("notes");
  }
  if (policy?.cloneIntents) {
    properties.cloneIntent = { type: "string", enum: [...policy.cloneIntents] };
    schema.required = [...new Set([...(schema.required ?? []), "cloneIntent"])];
  }
  const withoutContext =
    schema.required?.filter((key) => supplied.has(key)) ?? [];
  if (withoutContext.length) {
    schema.required =
      schema.required?.filter((key) => !supplied.has(key)) ?? [];
  }
  const keys = [...supplied].filter((key) => key in properties);
  const sources = contextSources(name);
  const writes = category === "edit" || category === "delete";
  return {
    action: name,
    category,
    tool: publicToolFor(category),
    title: tool.title,
    description: tool.description,
    inputSchema: schema,
    ...(sources.length
      ? {
          context: {
            from: sources,
            kinds: contextKindsForAction(name),
            ...(writes ? { mode: "writeIntent" } : {}),
            ...(keys.length ? { fills: keys } : {}),
            ...(withoutContext.length
              ? { requiredWithoutContext: withoutContext }
              : {}),
          },
        }
      : {}),
    ...(policy?.expectedEffectPolicy === "observableStateOnly"
      ? {
          verificationScope: "takeCountAndTrackedIds",
          supportsMustChange: false,
        }
      : {}),
    ...(policy && writes
      ? {
          affects: policy.targetAggregates,
          ...(policy.postconditionStrategy === "projectReadback"
            ? { undoRecords: 0, supportsMustChange: false, automaticReplay: false }
            : {}),
          ...(policy.postconditionStrategy === "trialReadback"
            ? {
                requiresRenderPanel: true,
                requiresIsolatedProject: true,
                undoRecordsPerProbe: 2,
                ...(name === "run_phrase_trial" ? {
                  supportsMustChange: false, automaticReplay: false,
                  requiresPreviewIdForTrial: true, undoRecordsPerCommit: 1,
                } : {}),
              }
            : {}),
          ...(policy.postconditionStrategy === "renderReadback"
            ? { undoRecords: 0, requiresRenderPanel: true }
            : {}),
          ...(policy.postconditionStrategy === "fileReadback"
            ? { undoRecords: 0, localFilesOnly: true }
            : {}),
          preview: stability?.availability !== "experimentalDisabled",
        }
      : {}),
    ...(stability ? { stability } : {}),
  };
}

export function catalog(definitions: ActionToolDefinitions): JsonRecord {
  const categories: Record<Category, string[]> = {
    read: [],
    edit: [],
    delete: [],
    ui: [],
    transaction: [],
  };
  const disabled: string[] = [];
  const experimental: Record<string, unknown> = {};
  for (const [name, tool] of definitions) {
    if (isV3InfrastructureAction(name)) continue;
    categories[categoryFor(name, tool)].push(name);
    const stability = describeV3CapabilityStability(name);
    if (stability?.availability === "experimentalDisabled") disabled.push(name);
    else if (stability)
      experimental[name] = { disabledIntents: stability.disabledIntents ?? [] };
  }
  return {
    protocol: "mcp-v3",
    indices: "1-based",
    categories,
    disabled,
    experimental,
    workflow:
      "Use sv_describe(action) for inputs. Use sv_command(preview=true) to preflight. Read with contextMode=writeIntent before editing. Pass contextId at the tool root.",
  };
}
