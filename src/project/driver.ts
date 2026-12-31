import childProcess from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { BridgeError } from "../errors.js";

const operation = z.enum(["inspect", "open", "new", "save", "saveAs", "close"]);
const pid = z.int().positive().max(0x7fffffff);
const text = z
  .string()
  .refine((s) => s.trim() !== "" && !/[\0\p{Cs}]/u.test(s));
const requestSchema = z.strictObject({
  operation,
  pid: pid.optional(),
  expectedTitle: text.optional(),
  filePath: text.optional(),
});
const failureCode = z.enum([
  "PROJECT_DRIVER_UNAVAILABLE",
  "PROJECT_TARGET_MISMATCH",
  "PROJECT_DIALOG_PENDING",
  "PROJECT_ACTION_FAILED",
  "INVALID_ARGUMENT",
]);
const capabilities: z.ZodType<string[]> = z.array(operation);
const inspectionSchema = z.strictObject({
  ok: z.literal(true),
  triggered: z.boolean(),
  pid,
  title: text,
  dirty: z.boolean().nullable(),
  modal: z.boolean(),
  capabilities,
});
const responseSchema = z.discriminatedUnion("ok", [
  inspectionSchema,
  z.strictObject({
    ok: z.literal(false),
    code: failureCode,
    triggered: z.boolean(),
  }),
]);

export type ProjectRequest = z.infer<typeof requestSchema>;
export type ProjectInspection = z.infer<typeof inspectionSchema>;
export type ProjectDriver = (
  request: ProjectRequest,
  signal: AbortSignal,
) => Promise<ProjectInspection>;

function failure(
  code: z.infer<typeof failureCode>,
  triggered = false,
  outcomeUnknown = triggered,
) {
  return new BridgeError("SynthV project operation failed.", code, {
    triggered,
    outcomeUnknown,
  });
}

function command(): [string, string[]] {
  const source = new URL(import.meta.url).pathname.endsWith(".ts");
  const root = fileURLToPath(
    new URL(source ? "../../" : "../../../", import.meta.url),
  );
  switch (process.platform) {
    case "darwin":
      return [path.join(root, "dist/native/project-macos"), []];
    case "win32":
      return [
        path.win32.join(
          process.env.SystemRoot ?? "C:\\Windows",
          "System32\\WindowsPowerShell\\v1.0\\powershell.exe",
        ),
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          path.join(root, "scripts/native/project-windows.ps1"),
        ],
      ];
    case "linux":
      return [
        "/usr/bin/python3",
        ["-I", path.join(root, "scripts/native/project-linux.py")],
      ];
    default:
      throw failure("PROJECT_DRIVER_UNAVAILABLE");
  }
}

async function validate(request: ProjectRequest) {
  const { operation, pid, expectedTitle, filePath } = request;
  if (operation !== "inspect" && (!pid || !expectedTitle)) return false;
  if (operation !== "open" && operation !== "saveAs")
    return filePath === undefined;
  if (
    !filePath ||
    !path.isAbsolute(filePath) ||
    !filePath.toLowerCase().endsWith(".svp") ||
    path.basename(filePath).length <= 4
  )
    return false;
  if (process.platform === "win32") {
    if (!/^[a-z]:[\\/]/i.test(filePath) || filePath.slice(2).includes(":"))
      return false;
  } else if (filePath.startsWith("//")) return false;

  // Inspect metadata only. Even a dangling symlink occupies a save destination.
  try {
    const entry = await fs.lstat(filePath);
    return operation === "open" && entry.isFile();
  } catch (error) {
    if (
      operation !== "saveAs" ||
      (error as NodeJS.ErrnoException).code !== "ENOENT"
    )
      return false;
    return (await fs.stat(path.dirname(filePath))).isDirectory();
  }
}

function decode(
  output: Buffer[],
  request: ProjectRequest,
  exit: number | null,
) {
  const reply = responseSchema.parse(
    JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(output)),
    ),
  );
  if (!reply.ok)
    throw failure(reply.code, reply.triggered, reply.triggered || exit !== 0);
  const action = request.operation !== "inspect";
  if (exit !== 0 || reply.triggered !== action) {
    throw failure(
      "PROJECT_ACTION_FAILED",
      reply.triggered,
      reply.triggered || action,
    );
  }
  // A successful action can change the title. Its precondition is checked in the helper.
  if (
    (request.pid !== undefined && reply.pid !== request.pid) ||
    (!action &&
      request.expectedTitle !== undefined &&
      reply.title !== request.expectedTitle)
  )
    throw failure("PROJECT_TARGET_MISMATCH", reply.triggered);
  if (action && reply.modal) throw failure("PROJECT_DIALOG_PENDING", true);
  return reply;
}

export const nativeProject: ProjectDriver = async (input, signal) => {
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) throw failure("INVALID_ARGUMENT");
  const request = parsed.data;
  const [file, args] = command();
  const stop = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
  return new Promise<ProjectInspection>((resolve, reject) => {
    let child: ReturnType<typeof childProcess.spawn> | undefined;
    let dispatched = false;
    let exited = false;
    let pendingFailure: BridgeError | undefined;
    let settled = false;
    function finish(result: ProjectInspection | BridgeError) {
      if (settled) return;
      settled = true;
      stop.removeEventListener("abort", cancel);
      if (result instanceof BridgeError) reject(result);
      else resolve(result);
    }
    function interrupted() {
      const unknown = dispatched && request.operation !== "inspect";
      return failure("PROJECT_ACTION_FAILED", false, unknown);
    }
    function terminateHelper() {
      // Only the handle we spawned. A signal request, even a successful one,
      // is not proof of exit. Keep the caller's lock until close.
      if (!child || exited || settled) return;
      try {
        child.kill("SIGKILL");
      } catch {
        // A failed signal must also wait for the helper to close.
      }
    }
    function cancel() {
      if (!child) return finish(interrupted());
      pendingFailure = interrupted();
      // Before the spawn event, defer termination and never send the request.
      if (dispatched) terminateHelper();
    }
    if (stop.aborted) return cancel();
    stop.addEventListener("abort", cancel, { once: true });

    function launch(valid: boolean) {
      if (settled) return;
      if (!valid) return finish(failure("INVALID_ARGUMENT"));
      const output: Buffer[] = [];
      let bytes = 0;
      let helper;
      try {
        helper = childProcess.spawn(file, args, {
          shell: false,
          windowsHide: true,
          stdio: ["pipe", "pipe", "ignore"],
        });
      } catch {
        return finish(failure("PROJECT_DRIVER_UNAVAILABLE"));
      }
      child = helper;
      helper.once("exit", () => {
        exited = true;
      });
      helper.on("error", () => {
        pendingFailure ??= dispatched
          ? interrupted()
          : failure("PROJECT_DRIVER_UNAVAILABLE");
      });
      function ioFailed() {
        pendingFailure ??= interrupted();
      }
      helper.stdin.on("error", ioFailed);
      helper.stdout.on("error", ioFailed);
      helper.stdout.on("data", (chunk: Buffer) => {
        if (settled || pendingFailure) return;
        bytes += chunk.length;
        if (bytes > 64 * 1024) return ioFailed();
        output.push(chunk);
      });
      helper.once("close", (exit) => {
        if (settled) return;
        if (pendingFailure) return finish(pendingFailure);
        try {
          finish(decode(output, request, exit));
        } catch (error) {
          finish(error instanceof BridgeError ? error : interrupted());
        }
      });
      helper.once("spawn", () => {
        if (settled) return;
        if (stop.aborted) return terminateHelper();
        dispatched = true;
        try {
          helper.stdin.end(JSON.stringify(request) + "\n");
        } catch {
          ioFailed();
        }
      });
    }
    validate(request).then(launch, () => finish(failure("INVALID_ARGUMENT")));
  });
};
