import { createHash } from "node:crypto";
import { mkdtemp, open, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import type { LocalCommandOptions } from "../action-registry.js";
import { BridgeError } from "../errors.js";
import { readWaveWindow } from "./wave.js";

interface Source {
  filePath: string;
  fileStartSeconds: number;
  expectedFileFingerprint: string;
}

function ensureActive(signal: AbortSignal) {
  if (signal.aborted)
    throw new BridgeError("Audio export cancelled.", "BRIDGE_CANCELLED");
}

/** Read every stem before creating any files. Keep only each bounded PCM window. */
export async function exportWindows(
  sources: readonly Source[],
  start: number,
  end: number,
  { preview, signal }: LocalCommandOptions,
) {
  const clips = [];
  const seen = new Set<string>();
  for (const {
    filePath,
    fileStartSeconds,
    expectedFileFingerprint,
  } of sources) {
    ensureActive(signal);
    const key = path.normalize(filePath);
    if (seen.has(key))
      throw new BridgeError("Supply each WAV only once.", "INVALID_ARGUMENT");
    seen.add(key);
    const { wav, startFrame, endFrame, sampleRate, pcm } = await readWaveWindow(
      filePath,
      start - fileStartSeconds,
      end - fileStartSeconds,
      expectedFileFingerprint,
    );
    clips.push({
      wav,
      name: "track-" + String(clips.length + 1).padStart(2, "0") + ".wav",
      frames: endFrame - startFrame,
      channels: pcm.length,
      sourceFingerprint: expectedFileFingerprint,
      sourceFrames: [startFrame, endFrame],
      fileFingerprint: createHash("sha256").update(wav).digest("hex"),
      clock: {
        fileZeroProjectSeconds: fileStartSeconds + startFrame / sampleRate,
        trimFrames: 0,
        sampleRate,
      },
      sampleRate,
    });
  }
  ensureActive(signal);
  const summary = {
    action: "export_audio_window",
    undoRecords: 0,
    projectChanged: false,
    renderStrategy: "existingWav",
    parentSourceIndex: 1,
    startSeconds: start,
    endSeconds: end,
    files: clips.map(({ wav: _wav, ...file }) => file),
  };
  if (preview)
    return {
      ...summary,
      outcome: "preview",
      wrote: false,
      wouldChange: true,
      plannedChanges: clips.length,
    };

  let folder: string | undefined;
  const created: string[] = [];
  try {
    // Never accept an arbitrary output path or overwrite a previous run.
    folder = await mkdtemp(
      path.join(path.dirname(sources[0]!.filePath), "sv-clips-"),
    );
    for (const { wav, name } of clips) {
      ensureActive(signal);
      const file = path.join(folder, name);
      const handle = await open(file, "wx+", 0o600);
      created.push(file);
      try {
        await handle.writeFile(wav, { signal });
        await handle.sync();
        const check = Buffer.alloc(wav.length);
        let offset = 0;
        while (offset < check.length) {
          const read = await handle.read(
            check,
            offset,
            check.length - offset,
            offset,
          );
          if (!read.bytesRead) throw new Error("Short clip");
          offset += read.bytesRead;
        }
        if (!check.equals(wav) || (await handle.stat()).size !== wav.length)
          throw new Error("Clip verification failed");
      } finally {
        await handle.close();
      }
    }
    ensureActive(signal);
    return {
      ...summary,
      outcome: "changed",
      changedCount: clips.length,
      verified: true,
      outputFolder: path.basename(folder),
    };
  } catch {
    // Remove only files this invocation exclusively created, never unrelated entries.
    await Promise.allSettled(created.map((file) => unlink(file)));
    if (folder) {
      try {
        await rmdir(folder);
      } catch {
        throw new BridgeError(
          "Inspect the new clips directory. Cleanup was incomplete.",
          "AUDIO_CLEANUP_INCOMPLETE",
          {
            outputFolder: path.basename(folder),
            partialWritePossible: true,
            undoRequired: false,
          },
        );
      }
    }
    ensureActive(signal);
    throw new BridgeError(
      "Could not save and verify the clips beside the first WAV.",
      "AUDIO_EXPORT_FAILED",
    );
  }
}
