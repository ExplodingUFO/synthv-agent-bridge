import {
  asRecord,
  optionalInteger,
  optionalString,
  type JsonRecord,
} from "./records.js";
import {
  type V3ContextStore,
  type V3ContextEntry,
  type V3ContextMode,
  type V3ContextTargetKind,
} from "./v3-context-store.js";
import { BridgeError, BridgeProtocolError } from "./errors.js";
import {
  contextExpansionForAction,
  contextKindsForAction,
  contextRolesForAction,
  metadataTargetFor,
  optionalCommandPolicy,
} from "./v3-command-policy.js";

function scopeMismatch(message: string, field: string): never {
  // Never return a private guard, locator value, or context handle in a conflict.
  throw new BridgeError(message, "CONTEXT_SCOPE_MISMATCH", { field });
}

function mergeContextField(
  result: JsonRecord,
  field: string,
  value: unknown,
): void {
  if (value === undefined) return;
  if (result[field] !== undefined && result[field] !== value) {
    scopeMismatch(
      `${field} conflicts with the target bound to contextId`,
      field,
    );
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
  } else if (
    optionalString(target[field]) === undefined &&
    !(tokenField && optionalString(target[tokenField]))
  ) {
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
  if (
    item[canonical] !== undefined &&
    item.index !== undefined &&
    item[canonical] !== item.index
  ) {
    scopeMismatch(`${canonical} conflicts with index`, canonical);
  }
  if (
    item.expectedGuardToken !== undefined ||
    (item.guardToken !== undefined && !acceptsToken)
  ) {
    throw new BridgeError(
      "guardToken is not supported for this target",
      "INVALID_ARGUMENT",
    );
  }
  const index = optionalInteger(item[canonical] ?? item.index);
  if (index === undefined || index < 1) {
    throw new BridgeError(
      `${canonical} or index must be a 1-based integer`,
      "INVALID_ARGUMENT",
    );
  }
  item[canonical] = index;
  delete item.index;
  const held =
    canonical === "noteIndex"
      ? context?.noteFingerprints.get(index)
      : context?.pitchControlFingerprints.get(index);
  bindGuard(
    item,
    "fingerprint",
    context,
    held,
    path,
    acceptsToken ? "guardToken" : undefined,
  );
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
    bindIndexedGuard(
      item,
      canonical,
      context,
      `${field}[${i + 1}].fingerprint`,
      acceptsToken,
    );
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
  if (!parameter)
    throw new BridgeError("Unknown automation target", "INVALID_ARGUMENT");
  if (
    preset &&
    update.parameter !== undefined &&
    update.parameter !== parameter
  ) {
    scopeMismatch(
      "The supplied parameter conflicts with the preset",
      "parameter",
    );
  }
  if (
    update.expectedGuardToken !== undefined &&
    action !== "set_automation_points"
  ) {
    throw new BridgeError(
      "This action does not accept expectedGuardToken",
      "INVALID_ARGUMENT",
    );
  }
  const field = preset
    ? "expectedAutomationFingerprint"
    : "expectedFingerprint";
  bindGuard(
    update,
    field,
    context,
    context?.automationFingerprints.get(parameter),
    field,
    "expectedGuardToken",
  );

  const ranges = context?.automationRanges;
  const samples = context?.sampledPositions;
  if (!ranges && !samples) return parameter;
  const checkRange = (begin: unknown, end: unknown) => {
    if (
      typeof begin === "number" &&
      typeof end === "number" &&
      begin <= end &&
      (ranges?.some(([left, right]) => begin >= left && end <= right) ||
        (begin === end && samples?.has(begin)))
    )
      return;
    scopeMismatch(
      "Automation write exceeds the range read by contextId",
      field,
    );
  };
  if (
    update.clearMode === "all" ||
    update.interpolationMethod !== undefined ||
    action === "script_data"
  ) {
    scopeMismatch(
      "A full automation read is required for a whole-curve change",
      field,
    );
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

function expandTuning(
  args: JsonRecord,
  context: V3ContextEntry | undefined,
  preview: boolean,
): void {
  if (args.voice === undefined && args.referenceFingerprint !== undefined) {
    throw new BridgeError(
      "referenceFingerprint requires a Voice edit",
      "INVALID_ARGUMENT",
      { field: "referenceFingerprint" },
    );
  }
  if (args.voice !== undefined) {
    bindGuard(
      args,
      "referenceFingerprint",
      context,
      context?.referenceFingerprint,
    );
  }
  if (Array.isArray(args.automations)) {
    const seen = new Set<string>();
    args.automations = args.automations.map((value) => {
      const update = { ...asRecord(value, "automations[]") };
      if (update.fusion !== undefined) {
        // Fusion previews issue a revision for a later write. Neither raw
        // fingerprints nor a previous command receipt can stand in for a read.
        if (
          context?.mode !== "writeIntent" ||
          !context.sessionToken ||
          (context.sourceAction !== "get_automation" &&
            context.sourceAction !== "get_phrase_context")
        ) {
          throw new BridgeError(
            "Read the fusion target with contextMode=writeIntent before preview and application.",
            "CONTEXT_NOT_WRITE_CAPABLE",
          );
        }
        if (!context.groupUuid || !context.trackIndex || !context.groupIndex) {
          scopeMismatch(
            "Fusion requires the exact Group reference",
            "contextId",
          );
        }
        if (!preview && !optionalString(args.fusionRevision)) {
          throw new BridgeError(
            "Preview this batch and supply impact.fusionRevision before applying fusion.",
            "INVALID_ARGUMENT",
            { field: "fusionRevision" },
          );
        }
      }
      const parameter = bindAutomation("apply_group_tuning", update, context);
      if (seen.has(parameter)) {
        throw new BridgeError(
          "Duplicate automation parameter in tuning batch",
          "INVALID_ARGUMENT",
        );
      }
      seen.add(parameter);
      return update;
    });
  }
  if (args.pitchControls !== undefined) {
    const controls = { ...asRecord(args.pitchControls, "pitchControls") };
    if (context?.sourceAction === "get_phrase_context") {
      const checkAnchor = (position: unknown) => {
        if (
          context.pitchControlsRead !== true ||
          typeof position !== "number" ||
          !context.automationRanges?.some(
            ([a, b]) => position >= a && position <= b,
          )
        )
          scopeMismatch(
            "Read pitchControls in the target window first",
            "pitchControls",
          );
      };
      if (Array.isArray(controls.add)) {
        for (const item of controls.add)
          checkAnchor(asRecord(item, "add[]").position);
      }
      if (Array.isArray(controls.edits)) {
        for (const edit of controls.edits) {
          const { position } = asRecord(
            asRecord(edit, "edits[]").changes,
            "changes",
          );
          if (position !== undefined) checkAnchor(position);
        }
      }
    }
    if (controls.add !== undefined && context?.targetKind === "automation") {
      scopeMismatch(
        "A curve context cannot create pitch controls",
        "pitchControls",
      );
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
  const primary =
    context?.targetKind === roles.destination.kind ? "destination" : "source";
  let previous = context;
  const allowed = new Set<string>();
  for (const role of ["source", "destination"] as const) {
    const spec = roles[role];
    const id = role === "source" ? sourceId : destinationId;
    let bound = role === primary ? context : undefined;
    if (id !== undefined) {
      if (typeof id !== "string" || !id) {
        throw new BridgeError(
          `${role}ContextId must be a context handle`,
          "INVALID_ARGUMENT",
        );
      }
      const named = contexts.resolve(id, mode);
      if (bound && bound !== named) {
        scopeMismatch(
          `${role}ContextId conflicts with contextId`,
          `${role}ContextId`,
        );
      }
      bound = named;
    }
    if (bound) {
      assertContextCompatible(action, bound, [spec.kind]);
      if (previous && previous.sessionToken !== bound.sessionToken) {
        throw new BridgeError(
          "The targets belong to different sessions",
          "SYNTHV_SESSION_CHANGED",
        );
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
      } else if (
        (sourceId !== undefined || destinationId !== undefined) &&
        key.endsWith("Fingerprint")
      ) {
        // One named handle may be paired with an explicitly guarded endpoint.
        bindGuard(args, field, undefined, undefined);
      }
    }
  }
  for (const field of Object.keys(args)) {
    if (
      /(?:index|uuid|fingerprint|guardToken)$/iu.test(field) &&
      !allowed.has(field)
    ) {
      throw new BridgeError(
        `${field} is not a locator for ${action}`,
        "INVALID_ARGUMENT",
      );
    }
  }
}

function expandMetadata(
  args: JsonRecord,
  context: V3ContextEntry | undefined,
): void {
  const target = metadataTargetFor(args.objectType);
  if (!target) return;
  const field = target.guard;
  if (
    (args.noteIndex !== undefined && field !== "noteIndex") ||
    (args.pitchControlIndex !== undefined && field !== "pitchControlIndex") ||
    (args.parameter !== undefined && field !== "automation")
  ) {
    throw new BridgeError(
      "Metadata locator conflicts with objectType",
      "INVALID_ARGUMENT",
    );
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
      bindGuard(
        args,
        "referenceFingerprint",
        context,
        context?.referenceFingerprint,
      );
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

export function expandContext(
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
  const mode =
    requiredMode === "preview"
      ? "readOnly"
      : policy?.category === "edit" || policy?.category === "delete"
        ? "writeIntent"
        : requiredMode;
  const context =
    contextId === undefined ? undefined : contexts.resolve(contextId, mode);
  const roles = contextRolesForAction(action);
  if (roles) {
    expandRoles(action, result, context, contexts, roles, mode);
    return result;
  }
  if (
    result.sourceContextId !== undefined ||
    result.destinationContextId !== undefined
  ) {
    throw new BridgeError(
      `${action} does not accept role-specific contexts`,
      "INVALID_ARGUMENT",
    );
  }
  if (context) {
    assertContextCompatible(
      action,
      context,
      compatibleContextKinds(action, result),
    );
  }
  const expansion = contextExpansionForAction(action);
  if (expansion?.sharedGroupContent) {
    if (
      result.sharedGroupPolicy === "allowAllReferences" &&
      result.expectedReferenceCount === undefined
    ) {
      throw new BridgeError(
        "allowAllReferences requires expectedReferenceCount",
        "INVALID_ARGUMENT",
      );
    }
    if (
      context?.referenceCount !== undefined &&
      result.expectedReferenceCount !== undefined &&
      context.referenceCount !== result.expectedReferenceCount
    ) {
      throw new BridgeError(
        "Reference count conflicts with contextId",
        "STALE_GROUP_REFERENCE_COUNT",
      );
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
    if (action === "set_track_mixer" && context.mixer) {
      if (result.expectedMixer !== undefined) {
        scopeMismatch(
          "The Context already supplies expectedMixer",
          "expectedMixer",
        );
      }
      result.expectedMixer = context.mixer;
    }
    if (expansion?.trackGuard || expansion?.trackLocator) {
      mergeContextField(result, "trackIndex", context.trackIndex);
      if (
        !expansion.requiredGuard &&
        (expansion.trackGuard || result.trackFingerprint !== undefined)
      ) {
        mergeContextField(result, "trackFingerprint", context.trackFingerprint);
      }
    }
    if (expansion?.referenceGuard && !expansion.requiredGuard) {
      mergeContextField(
        result,
        "referenceFingerprint",
        context.referenceFingerprint,
      );
    }
    if (expansion?.libraryLocator || action === "clone_note_group") {
      mergeContextField(result, "libraryIndex", context.libraryIndex);
      mergeContextField(result, "groupUuid", context.groupUuid);
      if (action === "clone_note_group") {
        mergeGroupLocator(result, context);
        mergeContextField(
          result,
          "expectedFingerprint",
          context.expectedFingerprint,
        );
      }
    }
    if (action === "create_harmony_track") {
      mergeContextField(result, "sourceTrackIndex", context.trackIndex);
      mergeContextField(
        result,
        "sourceTrackFingerprint",
        context.trackFingerprint,
      );
    }
  }
  const guard = expansion?.requiredGuard;
  if (guard) bindGuard(result, guard, context, context?.[guard]);
  if (expansion?.libraryLocator) {
    if (result.libraryIndex === undefined && result.groupUuid === undefined) {
      throw new BridgeError(
        "Specify a library Group locator or contextId",
        "INVALID_ARGUMENT",
      );
    }
    // A known shared deletion needs explicit all-reference intent. The host
    // must also re-count, even when a previous read reported zero references.
    if (
      (context?.referenceCount ?? 0) > 1 &&
      result.sharedGroupPolicy !== "allowAllReferences"
    ) {
      throw new BridgeError(
        "Deleting this Group removes all its references",
        "SHARED_GROUP_WRITE",
        { referenceCount: context?.referenceCount },
      );
    }
  }

  if (
    action === "transform_notes" &&
    result.target === "contextNotes" &&
    context
  ) {
    if (result.notes !== undefined) {
      throw new BridgeProtocolError(
        "transform_notes args.target=contextNotes cannot be combined with args.notes",
      );
    }
    const notes = [...context.noteFingerprints.keys()]
      .sort((left, right) => left - right)
      .map((noteIndex) => ({ noteIndex }));
    if (notes.length === 0 || notes.length > 512) {
      throw new BridgeProtocolError(
        "transform_notes requires between 1 and 512 context notes",
      );
    }
    result.notes = notes;
    delete result.target;
  }

  if (expansion?.noteArrayField) {
    expandGuardedArray(
      result,
      expansion.noteArrayField,
      "noteIndex",
      context,
      action === "set_note_phoneme_properties",
    );
  }
  if (expansion?.pitchArrayField) {
    expandGuardedArray(
      result,
      expansion.pitchArrayField,
      "pitchControlIndex",
      context,
    );
  }
  if (expansion?.retakeGuard) bindIndexedGuard(result, "noteIndex", context);
  if (action === "apply_expression_preset" && result.preset === "vibrato") {
    if (
      result.parameter !== undefined ||
      result.expectedAutomationFingerprint !== undefined
    ) {
      throw new BridgeError(
        "Vibrato targets notes and cannot accept an automation guard",
        "INVALID_ARGUMENT",
      );
    }
  } else if (
    expansion?.automationGuard ||
    action === "apply_expression_preset"
  ) {
    bindAutomation(action, result, context);
  }
  if (action === "apply_group_tuning")
    expandTuning(result, context, requiredMode === "preview");
  return result;
}

export function expandTransactionContexts(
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
