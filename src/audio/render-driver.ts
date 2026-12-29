import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { z } from "zod";
import { BridgeError } from "../errors.js";

export interface PanelRequest {
  projectFile: string;
  folder: string;
  prefix: string;
  mode: "inspect" | "render";
}
const reply = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    triggered: z.boolean(),
    bypassGain: z.boolean().nullable(),
    bypassEffects: z.boolean().nullable(),
  }),
  z.object({
    ok: z.literal(false),
    triggered: z.boolean(),
    code: z.enum([
      "RENDER_DRIVER_UNAVAILABLE",
      "RENDER_TARGET_MISMATCH",
      "RENDER_PANEL_UNAVAILABLE",
      "RENDER_TRIGGER_FAILED",
      "INVALID_ARGUMENT",
    ]),
  }),
]);
const unavailable = () =>
  new BridgeError(
    "Native rendering is unavailable. Check local accessibility access or use desktop handoff.",
    "RENDER_DRIVER_UNAVAILABLE",
  );

function helper() {
  if (process.platform === "darwin")
    return {
      binary: fileURLToPath(
        new URL("../../native/render-macos", import.meta.url),
      ),
      args: [],
    };
  if (process.platform === "win32" && process.env.SystemRoot)
    return {
      binary: path.join(
        process.env.SystemRoot,
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      ),
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-File",
        fileURLToPath(
          new URL(
            "../../../scripts/native/render-windows.ps1",
            import.meta.url,
          ),
        ),
      ],
    };
  throw unavailable();
}

/** No shell, no runtime-configurable executable or UI selector. */
export async function nativePanel(request: PanelRequest, signal: AbortSignal) {
  if (signal.aborted)
    throw new BridgeError("Render cancelled.", "BRIDGE_CANCELLED");
  const { binary, args } = helper();
  const raw = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      binary,
      args,
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: 10000,
        maxBuffer: 8192,
        signal,
      },
      (error, stdout) => {
        if (!error) return resolve(stdout);
        if (error.code === "ENOENT" || error.code === "EACCES")
          return reject(unavailable());
        reject(
          new BridgeError(
            "The render driver did not return a verified result.",
            "RENDER_TRIGGER_FAILED",
            { outcomeUnknown: request.mode === "render" },
          ),
        );
      },
    );
    child.stdin?.on("error", () => {}); // Early driver exits are handled above.
    child.stdin?.end(JSON.stringify(request));
  });
  const response = reply.safeParse(parseJson(raw));
  if (
    !response.success ||
    (response.data.ok &&
      response.data.triggered !== (request.mode === "render"))
  )
    throw new BridgeError(
      "Unexpected render helper response.",
      "RENDER_TRIGGER_FAILED",
      { outcomeUnknown: request.mode === "render" },
    );
  if (!response.data.ok) {
    if (
      response.data.code === "RENDER_DRIVER_UNAVAILABLE" &&
      !response.data.triggered
    )
      throw unavailable();
    throw new BridgeError(
      "Verify the active project, visible Render panel and destination folder.",
      response.data.code,
      { outcomeUnknown: response.data.triggered },
    );
  }
  return response.data;
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw.trim());
  } catch {
    return null;
  }
}
