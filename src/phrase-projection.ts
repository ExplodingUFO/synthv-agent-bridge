import { type JsonRecord } from "./records.js";
import { BridgeProtocolError } from "./errors.js";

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

export type V3IncludeValue = (typeof V3_INCLUDE_VALUES)[number];

const DEFAULT_PHRASE_INCLUDE: readonly V3IncludeValue[] = [
  "notes",
  "voice",
  "analysis",
];

const V3_INCLUDE_VALUE_SET = new Set<string>(V3_INCLUDE_VALUES);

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

export function normalizePhraseReadInclude(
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

