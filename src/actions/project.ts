import { z } from "zod";
import type { ActionDependencies } from "./index.js";
import { BridgeError, BridgeProtocolError } from "../errors.js";
import { nativeProject } from "../project/driver.js";
import { projectState } from "../project/state.js";
import {
  localProjectPath,
  runProjectCommand,
  type ProjectCommand,
} from "../project/lifecycle.js";

const filePath = z
  .string()
  .refine(localProjectPath, "Provide an absolute local .svp path.");
const timeoutMs = z.int().min(250).max(120000).default(15000);
const guard = {
  expectedProjectId: z
    .string()
    .min(1)
    .describe(
      "Fresh projectId returned by get_project_state or wait_project_ready.",
    ),
  timeoutMs,
};
const commands = {
  open_project:
    "Open an existing local project in SynthV. Requires a clean current project.",
  new_project: "Switch from a clean project to a blank project.",
  close_project:
    "Leave a clean project for a blank project. Keeps Studio running.",
  save_project: "Save changes to the current named project in place.",
  save_project_as:
    "Save the active work to a new file and switch to it. Never replaces an existing file.",
  create_trial_project:
    "Save a clean named project as a new independent trial. Remain in the trial and check that source metadata is unchanged.",
} satisfies Record<ProjectCommand, string>;

function configuredPid() {
  const value = process.env.SYNTHV_AGENT_PROJECT_PID;
  if (value === undefined) return {};
  if (!process.env.SYNTHV_AGENT_BRIDGE_DIR?.trim())
    throw new BridgeError(
      "Pair an explicit Studio PID with its isolated Bridge directory.",
      "INVALID_ARGUMENT",
    );
  if (!/^[1-9]\d*$/.test(value) || Number(value) > 0x7fffffff)
    throw new BridgeError(
      "Invalid configured Studio process ID.",
      "INVALID_ARGUMENT",
    );
  return { pid: Number(value) };
}

export function registerProject({ actions, client }: ActionDependencies) {
  const state = (
    signal: AbortSignal,
    options: Parameters<typeof projectState>[3],
  ) => projectState(client, nativeProject, signal, options);
  for (const name of ["get_project_state", "wait_project_ready"] as const) {
    const wait = name === "wait_project_ready";
    actions.define(
      name,
      {
        title: wait
          ? "Wait for a stable SynthV project"
          : "Read active project and native capabilities",
        description:
          "Check the Bridge, native document identity, save state, dialogs and transport. Use the returned projectId for project commands. No Context or edits." +
          (wait
            ? " Wait for distinct stable heartbeats and optionally match a file path."
            : ""),
        inputSchema: wait
          ? z.strictObject({ filePath: filePath.optional(), timeoutMs })
          : z.strictObject({}),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      (input, options) =>
        state(options?.signal ?? new AbortController().signal, {
          ...input,
          ...configuredPid(),
        }),
    );
  }
  for (const action of Object.keys(commands) as ProjectCommand[]) {
    const pathRequired =
      action === "open_project" ||
      action === "save_project_as" ||
      action === "create_trial_project";
    actions.define(
      action,
      {
        title: action.replaceAll("_", " "),
        description:
          commands[action] +
          " Use preview to verify the target. No project Undo. Re-read state after switching or any unconfirmed operation.",
        inputSchema: pathRequired
          ? z.strictObject({ ...guard, filePath })
          : z.strictObject(guard),
        annotations: {
          readOnlyHint: false,
          openWorldHint: false,
          destructiveHint: action === "save_project",
          idempotentHint: false,
        },
      },
      (input, options) => {
        if (!options)
          throw new BridgeProtocolError(
            "Project operations require a command execution mode.",
          );
        return runProjectCommand(action, input, options, {
          driver: nativeProject,
          directory: client.paths.directory,
          state,
          ...configuredPid(),
        });
      },
    );
  }
}
