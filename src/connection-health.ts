import { BRIDGE_ACTIONS } from "./protocol.js";
import { queryProjectionActionNames } from "./v3-query-projector.js";
import type { SessionAccess } from "./access-policy.js";
import { EXECUTOR_BUILD_ID } from "./build-info.js";
import type { JsonRecord } from "./records.js";
import { LOCAL_ACTIONS } from "./local-actions.js";
import { isProjectStateQuery, optionalCommandPolicy } from "./v3-command-policy.js";

export interface SidebarBuildIdentity {
  readonly state: "absent" | "stale" | "matched" | "mismatch";
  readonly buildId?: string;
  readonly version?: string;
  readonly ageMs?: number;
}

// Advisory snapshot. Command admission still checks the live session and target.
export function connectionHealth(
  heartbeat: JsonRecord,
  sidebar: SidebarBuildIdentity,
  access: SessionAccess,
  matched: boolean,
  active: boolean,
  unverifiedReload = false,
) {
  const status = heartbeat.status as JsonRecord | null;
  const channel = heartbeat.channel ?? "unknown";
  const busy = channel === "claimed" || channel === "pending";
  const unavailable = channel === "unavailable";
  const canRead = queryProjectionActionNames().some(
    (name) =>
      (isProjectStateQuery(name) || BRIDGE_ACTIONS.some((action) => action === name)) &&
      access.allows(name),
  );
  const transportReady =
    !unverifiedReload && active && matched && !busy && !unavailable;
  const readyForHostReads = transportReady && canRead;
  const readyForOfflineAnalysis = LOCAL_ACTIONS.some(
    (name) => !isProjectStateQuery(name) && !optionalCommandPolicy(name) && access.allows(name),
  );
  const mismatches = [];
  if (status && status.executorBuildId !== EXECUTOR_BUILD_ID)
    mismatches.push("executor");
  if (sidebar.state === "mismatch") mismatches.push("sidebar");
  const canReload =
    !unverifiedReload &&
    active &&
    !busy &&
    !unavailable &&
    !!status?.executorBuildId &&
    access.allows("reload_bridge");
  const nextAction = unverifiedReload
    ? "rescan_and_start_matching_bridge"
    : unavailable || heartbeat.errorCode
      ? "check_ipc_directory_and_permissions"
      : status?.state === "stopped" || !status
        ? "start_bridge_in_synthv"
        : status.state === "error"
          ? status.message === "PROJECT_UNAVAILABLE" && heartbeat.fresh
            ? "wait_for_project_then_recheck"
            : "inspect_host_then_restart_bridge"
          : !active
            ? "check_host_then_rescan_and_start_bridge"
            : busy
              ? "wait_for_channel_then_recheck"
              : !matched
                ? canReload
                  ? "reload_installed_bridge_then_recheck"
                  : "rescan_and_start_matching_bridge"
                : !canRead
                  ? "check_client_read_policy"
                  : !access.writesAllowed
                    ? "check_client_write_policy"
                    : "ready";
  return {
    readyForHostReads,
    readyForWrites: transportReady && access.writesAllowed,
    readyForOfflineAnalysis,
    connection: {
      state: unverifiedReload
        ? "reloadUnverified"
        : !active
          ? status?.state === "running"
            ? "stale"
            : (status?.state ?? "absent")
          : !matched
            ? "buildMismatch"
            : busy
              ? "busy"
              : unavailable
                ? "unavailable"
                : "ready",
      executorVersion: status?.bridgeVersion ?? null,
      sidebarVersion: sidebar.version ?? null,
      heartbeatAgeMs: heartbeat.ageMs ?? null,
      hostProcessId:
        (status?.host as JsonRecord | undefined)?.processId ?? null,
      channel,
      mismatches,
      canReload,
      nextAction,
      ...(readyForHostReads
        ? {}
        : {
            recheck: {
              tool: "sv_status",
              arguments: { operation: "bridge", waitForReadyMs: 3000 },
            },
          }),
    },
  };
}
