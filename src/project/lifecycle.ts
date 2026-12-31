import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { withLease } from "../audio/render.js";
import { loadConfig } from "../config.js";
import { BridgeError } from "../errors.js";
import { withProjectTransition } from "../ipc/project-transition.js";
import type { ProjectDriver, ProjectRequest } from "./driver.js";
import { samePath, type ProjectState } from "./state.js";

const operations = {
  open_project: "open",
  save_project_as: "saveAs",
  create_trial_project: "saveAs",
  save_project: "save",
  new_project: "new",
  close_project: "close",
} as const satisfies Record<string, ProjectRequest["operation"]>;

export type ProjectCommand = keyof typeof operations;

interface Input {
  expectedProjectId: string;
  filePath?: string;
  timeoutMs: number;
}
interface Services {
  directory: string;
  driver: ProjectDriver;
  pid?: number;
  state: (
    signal: AbortSignal,
    options: { pid?: number; filePath?: string; timeoutMs?: number },
  ) => Promise<ProjectState>;
}

export function localProjectPath(file: string) {
  return (
    path.isAbsolute(file) &&
    !file.startsWith("//") &&
    path.basename(file).length > 4 &&
    file.toLowerCase().endsWith(".svp") &&
    !/[\x00-\x1f\x7f]/.test(file) &&
    !file.split(path.sep).includes("..") &&
    (process.platform !== "win32" ||
      (/^[a-z]:[\\/]/i.test(file) &&
        !file.slice(2).includes(":") &&
        !file.split("/").includes("..")))
  );
}

// SynthV alone reads and writes document contents. Metadata distinguishes
// absent save destinations, regular files, and changes to the trial source.
async function metadata(file: string, mustExist: boolean) {
  if (!localProjectPath(file))
    throw new BridgeError(
      "Use an absolute local .svp path.",
      "INVALID_ARGUMENT",
    );
  try {
    // Do not follow directory links or junctions into unrelated trees.
    const directory = path.dirname(path.normalize(file));
    let parent = path.parse(directory).root;
    for (const part of directory
      .slice(parent.length)
      .split(path.sep)
      .filter(Boolean)) {
      const next = path.join(parent, part);
      const entry = await lstat(next);
      if (entry.isDirectory()) parent = next;
      else if (
        process.platform === "darwin" &&
        entry.isSymbolicLink() &&
        ["/var", "/tmp", "/etc"].includes(next) &&
        (await realpath(next)) === "/private" + next
      )
        parent = "/private" + next;
      else
        throw new BridgeError(
          "Use the actual local project directory.",
          "INVALID_ARGUMENT",
        );
    }
    const entry = await lstat(file, { bigint: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      },
    );
    if (!mustExist && entry)
      throw new BridgeError(
        "Choose a new project path.",
        "PROJECT_FILE_EXISTS",
      );
    if (mustExist && !entry?.isFile())
      throw new BridgeError(
        "Expected an existing regular project.",
        "PROJECT_FILE_NOT_FOUND",
      );
    return {
      file: path.join(parent, path.basename(file)),
      stamp:
        entry && [entry.dev, entry.ino, entry.size, entry.mtimeNs].join("/"),
    };
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError(
      "Cannot verify the local project path.",
      "INVALID_ARGUMENT",
    );
  }
}

function mismatch(): never {
  throw new BridgeError(
    "Read get_project_state again and verify the intended project.",
    "PROJECT_TARGET_MISMATCH",
  );
}

export async function runProjectCommand(
  action: ProjectCommand,
  input: Input,
  { preview, signal }: { preview: boolean; signal: AbortSignal },
  services: Services,
) {
  const operation = operations[action];
  const trial = action === "create_trial_project";
  const blank = operation === "new" || operation === "close";
  const { directory, driver, state, pid } = services;
  return withProjectTransition(directory, signal, async () => {
    const before = await state(signal, pid === undefined ? {} : { pid });
    if (!before.ready)
      throw new BridgeError(
        "The current project is not ready.",
        before.reason ?? "PROJECT_NOT_READY",
      );
    const host = before.native;
    if (
      !host ||
      (pid !== undefined && host.pid !== pid) ||
      before.projectId !== input.expectedProjectId
    )
      mismatch();
    if (host.modal)
      throw new BridgeError(
        "Resolve the active dialog first.",
        "PROJECT_DIALOG_PENDING",
      );
    if (!host.capabilities.includes(operation))
      throw new BridgeError(
        "This host does not support the requested operation.",
        "PROJECT_DRIVER_UNAVAILABLE",
      );
    if ((trial || blank || operation === "open") && before.dirty !== false)
      throw new BridgeError(
        "Save the active project before switching.",
        "PROJECT_UNSAVED_CHANGES",
      );
    if ((trial || operation === "save") && !before.fileName)
      throw new BridgeError(
        "Use save_project_as to name this project first.",
        "PROJECT_PATH_REQUIRED",
      );
    const source =
      trial || operation === "save"
        ? await metadata(before.fileName, true)
        : undefined;
    const file =
      operation === "open" || operation === "saveAs"
        ? (await metadata(input.filePath ?? "", operation === "open")).file
        : undefined;
    const expected = file ?? (blank ? "" : before.fileName);
    const already =
      operation === "save"
        ? before.dirty === false
        : operation !== "saveAs" && samePath(expected, before.fileName);
    const plan = {
      action,
      fileName: expected,
      ...(trial && { sourceFile: before.fileName }),
      ...(blank && { destination: "blankProject" }),
      undoRecords: 0,
      undoRequired: false,
    };
    if (preview)
      return { ...plan, preview: true, wouldChange: !already, wrote: false };
    if (already)
      return {
        ...plan,
        outcome: "alreadySatisfied",
        wrote: false,
        verified: true,
        state: before,
      };
    const lock = loadConfig({}, directory).paths.lockFile + ".render";
    return withLease(lock, async () => {
      if (signal.aborted)
        throw new BridgeError(
          "Project operation cancelled.",
          "BRIDGE_CANCELLED",
        );
      let dispatched = false;
      try {
        const reply = await driver(
          {
            operation,
            pid: host.pid,
            expectedTitle: host.title,
            ...(file && { filePath: file }),
          },
          signal,
        );
        dispatched = true;
        if (!reply.triggered || reply.pid !== host.pid || reply.modal)
          mismatch();
        const after = await state(signal, {
          pid: host.pid,
          filePath: expected,
          timeoutMs: input.timeoutMs,
        });
        if (
          !after.ready ||
          after.native?.pid !== host.pid ||
          after.dirty !== false ||
          !samePath(after.fileName, expected)
        )
          mismatch();
        if (expected) {
          const result = await metadata(expected, true);
          if (operation === "save" && result.stamp === source?.stamp)
            throw new BridgeError(
              "No saved file change could be verified.",
              "PROJECT_SAVE_UNVERIFIED",
            );
        }
        if (
          trial &&
          (await metadata(before.fileName, true)).stamp !== source?.stamp
        )
          throw new BridgeError(
            "Trial source metadata changed.",
            "PROJECT_SOURCE_CHANGED",
          );
        return {
          ...plan,
          outcome: "changed",
          verified: true,
          wrote: true,
          state: after,
        };
      } catch (error) {
        const details =
          error instanceof BridgeError
            ? (error.details as
                | { triggered?: boolean; outcomeUnknown?: boolean }
                | undefined)
            : undefined;
        if (
          !dispatched &&
          details?.triggered === false &&
          !details.outcomeUnknown
        )
          throw error;
        throw new BridgeError(
          "Project operation unconfirmed. Inspect get_project_state before continuing.",
          error instanceof BridgeError ? error.code : "PROJECT_ACTION_FAILED",
          {
            triggered: dispatched || details?.triggered === true,
            outcomeUnknown: true,
            partialWritePossible: true,
            undoRequired: false,
          },
        );
      }
    });
  });
}
