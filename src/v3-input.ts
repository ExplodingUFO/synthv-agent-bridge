import { z } from "zod";
import {
  sharedContentOptions,
  type ActionDefinition,
} from "./action-registry.js";
import { BridgeError } from "./errors.js";
import { schemaIssue } from "./public-error-details.js";
import {
  contextExpansionForAction,
  contextRolesForAction,
  metadataTargetFor,
} from "./v3-command-policy.js";
import type { JsonRecord } from "./records.js";

// Follow declared shapes only. A record key is data, even when spelled like
// a field in an unrelated object.
function branches(schema: z.core.$ZodType): z.core.$ZodType[] {
  if (schema instanceof z.ZodUnion) return schema.options.flatMap(branches);
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodDefault ||
      schema instanceof z.ZodPrefault || schema instanceof z.ZodNullable)
    return branches(schema.unwrap());
  return [schema];
}

function oneEdit(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (a[i] === b[i]) i++;
  if (a.length !== b.length)
    return a.length > b.length
      ? a.slice(i + 1) === b.slice(i)
      : a.slice(i) === b.slice(i + 1);
  return a.slice(i + 1) === b.slice(i + 1) ||
    (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
}

export function invalidInput(
  name: string,
  error: z.ZodError,
  schema: z.ZodType,
  prefix: string[] = [],
) {
  // Report the field itself, not just its parent. Never echo caller values.
  let issue = error.issues.find((i) => i.code === "unrecognized_keys")
    ?? error.issues[0]!;
  if (issue.code === "invalid_union" && issue.errors.length) {
    // Prefer the closest branch for actions with alternative object inputs.
    const branch = issue.errors.reduce((a, b) => a.length <= b.length ? a : b);
    const unknown = branch.find((i) => i.code === "unrecognized_keys");
    if (unknown) issue = { ...unknown, path: [...issue.path, ...unknown.path] };
  }
  const path: (string | number)[] = [...prefix];
  let nodes = branches(schema);
  for (const part of issue.path) {
    nodes = nodes.flatMap((node) => {
      if (node instanceof z.ZodArray && typeof part === "number")
        return branches(node.element);
      if (node instanceof z.ZodObject && typeof part === "string" &&
          Object.hasOwn(node.shape, part)) return branches(node.shape[part]);
      return [];
    });
    path.push(nodes.length && typeof part !== "symbol" ? part : "[redacted]");
  }
  let suggestion: string | undefined;
  if (issue.code === "unrecognized_keys") {
    const key = issue.keys[0]!;
    const fields = new Set(nodes.flatMap((node) =>
      node instanceof z.ZodObject ? Object.keys(node.shape) : []));
    if (!fields.has(key) && /^[a-zA-Z][a-zA-Z0-9]{2,63}$/u.test(key)) {
      const matches = [...fields].filter((field) => oneEdit(key, field));
      if (matches.length === 1) suggestion = matches[0];
    }
    path.push(suggestion ? key : "[redacted]");
  }
  return new BridgeError(`Invalid arguments for ${name}`, "INVALID_ARGUMENT", {
    ...(prefix.length ? { action: name } : {}),
    issues: [schemaIssue(issue.code, path, suggestion)],
  });
}

// Build once per action. Only declared object shapes are closed. Records and
// opaque values (attributes, metrics, script data, etc.) keep their own schema.
function strictInput(schema: z.ZodType, action: string, path = ""): z.ZodType {
  const child = (value: z.core.$ZodType) => {
    if (!(value instanceof z.ZodType))
      throw new TypeError("Expected a Zod action schema");
    return strictInput(value, action, path);
  };
  if (schema instanceof z.ZodArray)
    return schema.clone({ ...schema.def, element: child(schema.element) });
  if (schema instanceof z.ZodUnion)
    return schema.clone({ ...schema.def, options: schema.options.map(child) });
  if (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodPrefault ||
    schema instanceof z.ZodNullable
  )
    return z.clone(schema, { ...schema.def, innerType: child(schema.unwrap()) });
  if (!(schema instanceof z.ZodObject)) return schema;

  const fields: Record<string, z.ZodType> = {};
  for (const [key, value] of Object.entries<z.ZodType>(schema.shape)) {
    fields[key] = strictInput(value, action, path ? path + "." + key : key);
  }
  const expansion = contextExpansionForAction(action);
  const optional = (key: string) => {
    if (fields[key]) fields[key] = fields[key].optional();
  };
  if (!path) {
    if (action === "script_data") fields.index = z.number().int().positive().optional();
    if (
      expansion?.trackGuard ||
      expansion?.trackLocator ||
      expansion?.groupLocator
    )
      optional("trackIndex");
    if (expansion?.referenceGuard) optional("referenceFingerprint");
    if (expansion?.sharedGroupContent)
      Object.assign(fields, sharedContentOptions.shape);
    const roles = contextRolesForAction(action);
    if (roles) {
      for (const [role, target] of Object.entries(roles)) {
        fields[role + "ContextId"] = z.string().min(1).optional();
        for (const key of Object.values(target.fields)) optional(key);
      }
    }
    if (action === "transform_notes") {
      fields.target = z.literal("contextNotes").optional();
      optional("notes");
    }
    if (action === "apply_expression_preset")
      fields.parameter = z.string().optional();
  }
  if (action === "apply_group_tuning" && path === "automations")
    optional("expectedFingerprint");

  if (
    path === expansion?.noteArrayField ||
    path === expansion?.pitchArrayField ||
    (!path && expansion?.retakeGuard) ||
    (action === "apply_group_tuning" &&
      (path === "pitchControls.edits" || path === "pitchControls.deletes"))
  ) {
    fields.index = z.number().int().positive().optional();
    optional("noteIndex");
    optional("pitchControlIndex");
    // Guard presence is checked after Context expansion.
    if (action === "set_note_phoneme_properties") return z.strictObject(fields);
  }
  return schema.clone({ ...schema.def, shape: fields, catchall: z.never() });
}

const schemas = new WeakMap<ActionDefinition, z.ZodType>();

export function validateActionInput(
  definition: ActionDefinition | undefined,
  action: string,
  args: JsonRecord,
): void {
  if (!definition) return; // Routing owns unknown actions.
  let schema = schemas.get(definition);
  if (!schema) {
    schema = strictInput(definition.inputSchema, action);
    schemas.set(definition, schema);
  }
  const parsed = schema.safeParse(args);
  if (!parsed.success) throw invalidInput(action, parsed.error, schema, ["args"]);
  if (action === "script_data" && args.index !== undefined) {
    const guard = metadataTargetFor(args.objectType)?.guard;
    if ((guard !== "noteIndex" && guard !== "pitchControlIndex") ||
        (guard === "noteIndex" && args.pitchControlIndex !== undefined) ||
        (guard === "pitchControlIndex" && args.noteIndex !== undefined))
      throw new BridgeError("Index does not match metadata target", "INVALID_ARGUMENT", {
        action, issues: [schemaIssue("custom", ["args", "index"])],
      });
  }
  // Do not apply defaults or replace args until projection and Context binding.
}
