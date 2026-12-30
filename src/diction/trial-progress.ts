// Keep nested causes finite. Never forward arbitrary host diagnostics or
// post-write guards in trial errors, even to an internal receipt consumer.
export const trialCauseCodes = new Set([
  "ACCESS_DENIED", "BRIDGE_BUSY", "BRIDGE_CANCELLED", "BRIDGE_ERROR",
  "BRIDGE_PROTOCOL_ERROR", "BRIDGE_TIMEOUT", "BRIDGE_UNAVAILABLE",
  "CONTEXT_SCOPE_MISMATCH", "HOST_POSTCONDITION_FAILED", "HOST_WRITE_FAILED",
  "LOCKED_FIELD_CHANGED", "RENDER_STALE", "RENDER_TARGET_MISMATCH",
  "RENDER_TRIGGER_FAILED", "RESTORE_UNVERIFIED", "SHARED_GROUP_WRITE",
  "SOURCE_MISMATCH", "STALE_GROUP", "STALE_NOTE", "SYNTHV_SESSION_CHANGED",
  "TRANSPORT_NOT_STOPPED", "TRIAL_FAILED",
]);

export const trialStages = ["probe", "probeConfirmed", "candidateVerified", "restoreAttempted", "restoreConfirmed", "baselineFound", "restored"] as const;
