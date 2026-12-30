import type { JsonRecord } from "./records.js";

/** Project the same bounded evidence for an immediate reply and a late receipt. */
export function readVerifiedEffect(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const {
    changedCount,
    undoRecordCount,
    verified,
    verificationScope,
    activationVerified,
  } = value as JsonRecord;
  if (
    verified !== true ||
    typeof changedCount !== "number" ||
    !Number.isSafeInteger(changedCount) ||
    changedCount < 0 ||
    typeof undoRecordCount !== "number" ||
    undoRecordCount !== (changedCount === 0 ? 0 : 1)
  )
    return undefined;
  return {
    outcome: changedCount === 0 ? "alreadySatisfied" : "changed",
    changedCount,
    undoRecords: undoRecordCount,
    verified,
    ...(typeof verificationScope === "string" && verificationScope.length <= 128
      ? { verificationScope }
      : {}),
    ...(typeof activationVerified === "boolean" ? { activationVerified } : {}),
  } as const;
}
