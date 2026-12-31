import { trialCauseCodes, trialStages } from "./diction/trial-progress.js";
import { isPublicNoteField } from "./public-note-fields.js";

type Details = Record<string, unknown>;

const FAILURE_PHASES = new Set([
  "guarded", "ipcQueued", "ipcPublished", "ipcClaimed", "resolveDependencies",
  "dependentPreflight", "execute", "preflighted", "resolved", "mutated",
  "freshRead", "projected", "readback", "renderReadback", "projectReadback",
]);

export function isFailurePhase(value: unknown): value is string {
  return typeof value === "string" && FAILURE_PHASES.has(value);
}

// Only local schema traversal can authorize a path or a spelling suggestion.
// JSON from the host cannot carry this symbol.
const checkedPath = Symbol("checkedPath");

export function schemaIssue(code: string, path: (string | number)[], suggestedField?: string) {
  return { [checkedPath]: true, code, path, suggestedField };
}

function record(value: unknown): value is Details {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function publicIssue(issue: Details): Details {
  const code = typeof issue.code === "string" &&
    /^(?:invalid_(?:type|value|format|union|key|element|literal|enum_value|string)|too_small|too_big|unrecognized_keys|custom|not_multiple_of)$/u.test(issue.code)
    ? issue.code : "invalid_argument";
  const checked = Object.hasOwn(issue, checkedPath);
  const path = Array.isArray(issue.path)
    ? issue.path.slice(0, 16).map((part) =>
        checked || part === "notes" || isPublicNoteField(part) || Number.isSafeInteger(part)
          ? part : "[redacted]",
      )
    : [];
  const message = issue.message;
  const safe = typeof message === "string" && (
    /^Invalid input: expected (?:string|number|boolean|array|object|int|integer|null|undefined), received (?:string|number|boolean|array|object|int|integer|null|undefined|NaN)$/u.test(message) ||
    /^Too (?:small|big): expected (?:number|int|string|array) to (?:have |be )[<>]=?\d+(?: characters| items)?$/u.test(message) ||
    message === "Invalid input" || message === "Required"
  );
  return {
    code, path,
    ...(checked && issue.suggestedField ? { suggestedField: issue.suggestedField } : {}),
    message: safe ? message : "Check this field against the action schema.",
  };
}

const FLAGS = [
  "outcomeUnknown", "partialWritePossible", "undoRequired", "undoOpened", "restored",
  "triggered",
];
const COUNTS = [
  "trackIndex", "groupIndex", "noteIndex", "failedStepIndex", "completedStepCount",
  "changedStepCount", "referenceCount", "expectedReferenceCount", "completedFiles",
  "budgetCharacters", "budgetBytes", "responseCharacters", "responseBytes",
  "defaultLimit", "maximum", "minimum", "firstNoteIndex", "secondNoteIndex",
];

export function publicErrorDetails(source: unknown): Details | undefined {
  if (!record(source)) return undefined;
  const result: Details = {};
  for (const key of FLAGS) {
    if (typeof source[key] === "boolean") result[key] = source[key];
  }
  for (const key of COUNTS) {
    if (Number.isSafeInteger(source[key])) result[key] = source[key];
  }
  if (trialStages.some(stage => stage === source.stage)) {
    result.stage = source.stage;
    if (typeof source.residual === "string" &&
        ["none", "unknown", "probeNotRestored"].includes(source.residual)) result.residual = source.residual;
    for (const field of ["cause", "recoveryCause"]) {
      const code = source[field];
      if (typeof code === "string" && trialCauseCodes.has(code)) result[field] = code;
    }
  }
  if (isFailurePhase(source.failurePhase)) result.failurePhase = source.failurePhase;
  for (const key of ["action", "failedAction"]) {
    const name = source[key];
    if (typeof name === "string" && /^(?!ng_|ag_|rc_|ctx_)[a-z][a-z0-9_]{0,79}$/u.test(name))
      result[key] = name;
  }
  if (typeof source.tool === "string" && /^sv_(?:query|ui|command|describe|status|review)$/u.test(source.tool))
    result.tool = source.tool;
  if (typeof source.delivery === "string" && /^(?:withdrawn|claimed|published)$/u.test(source.delivery))
    result.delivery = source.delivery;
  if (typeof source.requiredAction === "string" &&
      /^(?:reinstall_or_reload_bridge|read_target_again|request_narrower_query_scope)$/u.test(source.requiredAction))
    result.requiredAction = source.requiredAction;
  if (typeof source.prefix === "string" && /^sv[a-f0-9]{1,64}$/u.test(source.prefix))
    result.prefix = source.prefix;
  if (typeof source.field === "string" && source.field.length <= 128 &&
      /^[a-z][a-zA-Z0-9]*(?:\[\d+\]|\.[a-z][a-zA-Z0-9]*)*$/u.test(source.field))
    result.field = source.field;
  if (Array.isArray(source.issues))
    result.issues = source.issues.slice(0, 16).filter(record).map(publicIssue);
  if (Array.isArray(source.availableNoteFields))
    result.availableNoteFields = source.availableNoteFields.slice(0, 64).filter(isPublicNoteField);
  if (Array.isArray(source.unmatchedNoteFieldIndices))
    result.unmatchedNoteFieldIndices = source.unmatchedNoteFieldIndices.slice(0, 64)
      .filter((index) => Number.isInteger(index) && index >= 1 && index <= 64);
  return Object.keys(result).length ? result : undefined;
}
