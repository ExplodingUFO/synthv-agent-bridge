import { open, unlink } from "node:fs/promises";
import path from "node:path";
import type { LocalCommandOptions } from "../action-registry.js";
import {
  BridgeError,
  BridgeBusyError,
  UnverifiedRenderError,
} from "../errors.js";
import type { nativePanel } from "./render-driver.js";
import { prepareRender, waitForRender } from "./render-files.js";

interface RenderInput {
  projectFile: string;
  outputDirectory: string;
  suffixes: string[];
  startSeconds: number;
  endSeconds: number;
  timeoutMs: number;
}
interface RenderServices {
  lockFile: string;
  readHost: (phase: "preflight" | "readback") => Promise<{
    fileName?: string;
    playback?: { status?: string };
  }>;
  panel: typeof nativePanel;
}

/** Different stdio clients share the same panel. Never steal another
 * client's live render, including while the host is writing a file. */
export async function withLease<T>(
  lockFile: string,
  run: () => Promise<T>,
): Promise<T> {
  const file = await open(lockFile, "wx", 0o600).catch(
    (e: NodeJS.ErrnoException) => {
      if (e.code === "EEXIST")
        throw new BridgeBusyError(
          "Another operation holds this lock. Check the owner before removing a stale lock.",
          { lockFile },
        );
      throw e;
    },
  );
  try {
    await file.writeFile(String(process.pid));
    return await run();
  } finally {
    await file.close();
    await unlink(lockFile);
  }
}

export async function renderAudio(
  input: RenderInput,
  options: LocalCommandOptions,
  services: RenderServices,
) {
  const {
    outputDirectory,
    suffixes,
    projectFile,
    startSeconds,
    endSeconds,
    timeoutMs,
  } = input;
  const { signal, preview } = options;
  if (
    !path.isAbsolute(projectFile) ||
    endSeconds <= startSeconds ||
    endSeconds > startSeconds + 30
  )
    throw new BridgeError(
      "Provide an absolute project identity and a valid analysis window of up to 30 seconds.",
      "INVALID_ARGUMENT",
    );
  const checkHost = async (phase: "preflight" | "readback") => {
    if (signal.aborted)
      throw new BridgeError("Render cancelled.", "BRIDGE_CANCELLED");
    const state = await services.readHost(phase);
    if (!state.fileName || path.relative(projectFile, state.fileName) !== "")
      throw new BridgeError(
        "The current project differs from the expected project.",
        "RENDER_TARGET_MISMATCH",
      );
    if (state.playback?.status !== "stopped")
      throw new BridgeError(
        "The host must be stopped before rendering.",
        "TRANSPORT_NOT_STOPPED",
      );
  };
  const target = await prepareRender(outputDirectory, suffixes);
  const perform = async () => {
    await checkHost("preflight");
    const panel = await services
      .panel(
        {
          mode: preview ? "inspect" : "render",
          folder: target.folder,
          prefix: target.prefix,
          projectFile,
        },
        signal,
      )
      .catch((error: unknown) => {
        if (
          !preview &&
          error instanceof BridgeError &&
          (error.details as { outcomeUnknown?: boolean } | undefined)
            ?.outcomeUnknown
        )
          throw new UnverifiedRenderError(error, target.prefix);
        throw error;
      });
    const receipt = {
      action: "render_audio",
      projectChanged: false,
      undoRecords: 0,
      playback: "stopped",
      bypassGain: panel.bypassGain,
      bypassEffects: panel.bypassEffects,
    };
    if (preview)
      return {
        ...receipt,
        outcome: "preview",
        wrote: false,
        wouldChange: true,
        plannedOutputs: target.paths.length,
      };
    try {
      const files = await waitForRender(
        target,
        { startSeconds, endSeconds },
        { timeoutMs, signal },
      );
      await checkHost("readback");
      return {
        ...receipt,
        outcome: "changed",
        changedCount: files.length,
        verified: true,
        prefix: target.prefix,
        renderId: target.prefix,
        renderStrategy: "fullThenCrop",
        verifiedWindow: { startSeconds, endSeconds },
        files: files.map((file, i) => ({
          ...file,
          sourceFingerprint: file.fileFingerprint,
          renderId: target.prefix,
          suffix: suffixes[i],
          sourceKind: "panelOutput",
          trackIdentity: "unverified",
          effects: panel.bypassEffects === true ? "bypassed" : "unknown",
          clock: {
            fileZeroProjectSeconds: 0,
            trimFrames: 0,
            sampleRate: file.sampleRate,
          },
          verifiedFrames: [
            Math.round(startSeconds * file.sampleRate),
            Math.round(endSeconds * file.sampleRate),
          ],
        })),
      };
    } catch (error) {
      throw new UnverifiedRenderError(error, target.prefix);
    }
  };
  return preview ? perform() : withLease(services.lockFile, perform);
}
