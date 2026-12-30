import { randomBytes } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { BridgeError, BridgeTimeoutError } from "../errors.js";
import { verifyWaveWindow } from "./wave.js";

export interface RenderTarget {
  folder: string;
  prefix: string;
  paths: string[];
}

export interface RenderFile {
  filePath: string;
  fileFingerprint: string;
  sampleRate: number;
  totalFrames: number;
  channels: number;
  bitsPerSample: number;
}

// Only an unmodified plan whose paths were checked for absence can authorize reads.
const directories = new WeakMap<RenderTarget, string>();

function invalidTarget(): never {
  throw new BridgeError(
    "Supply an existing absolute local render directory and distinct safe output names.",
    "INVALID_RENDER_TARGET",
  );
}

function changed(): never {
  throw new BridgeError(
    "The render source changed during verification.",
    "AUDIO_FILE_CHANGED",
  );
}

function safePart(part: string): boolean {
  return (
    !!part &&
    part.trim() === part &&
    !part.endsWith(".") &&
    !/[<>:"/\\|?*\p{Cc}\p{Cs}]/u.test(part) &&
    !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/iu.test(part)
  );
}

function identity(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.birthtimeNs].join(":");
}

async function directoryId(folder: string): Promise<string> {
  let current = path.parse(folder).root;
  // Check each component before descending, including Windows junctions.
  for (const part of folder.slice(current.length).split(path.sep)) {
    current = path.join(current, part);
    const stat = await lstat(current, { bigint: true }).catch(invalidTarget);
    if (!stat.isDirectory()) invalidTarget();
    if (current === folder) return identity(stat);
  }
  return invalidTarget();
}

async function inspect(filePath: string) {
  const stat = await lstat(filePath, { bigint: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    },
  );
  if (stat && (!stat.isFile() || stat.nlink !== 1n)) invalidTarget();
  return stat;
}

export async function prepareRender(
  folder: string,
  suffixes: readonly string[],
): Promise<RenderTarget> {
  if (
    typeof folder !== "string" ||
    !path.isAbsolute(folder) ||
    /^[\\/]{2}/u.test(folder) ||
    (process.platform === "win32" && !/^[a-z]:[\\/]/iu.test(folder)) ||
    !Array.isArray(suffixes) ||
    !suffixes.length
  )
    invalidTarget();
  const parts = folder
    .slice(path.parse(folder).root.length)
    .split(process.platform === "win32" ? /[\\/]/u : "/");
  if (parts.some((part) => part && !safePart(part))) invalidTarget();
  folder = path.resolve(folder);
  const prefix = "sv" + randomBytes(16).toString("hex");
  const paths: string[] = [];
  const names = new Set<string>();
  for (const suffix of suffixes) {
    if (typeof suffix !== "string" || !safePart(suffix)) invalidTarget();
    const name = `${prefix}_${suffix}.wav`;
    const key = name.normalize("NFC").toUpperCase();
    const filePath = path.join(folder, name);
    if (
      names.has(key) ||
      Buffer.byteLength(name) > 255 ||
      filePath.length > 32767
    )
      invalidTarget();
    names.add(key);
    paths.push(filePath);
  }
  const id = await directoryId(folder);
  for (const filePath of paths) {
    if (await inspect(filePath).catch(invalidTarget)) {
      throw new BridgeError(
        "A render output already exists.",
        "RENDER_FILE_EXISTS",
      );
    }
  }
  Object.freeze(paths);
  const target = Object.freeze({ folder, prefix, paths });
  directories.set(target, id);
  return target;
}

interface Stem {
  filePath: string;
  id?: string;
  version?: string;
  since: number;
  result?: RenderFile | BridgeError;
}

async function observe(stem: Stem, verifying = false) {
  const stat = await inspect(stem.filePath);
  if (!stat) {
    if (stem.id) changed();
    return;
  }
  const id = identity(stat);
  if (stem.id && stem.id !== id) changed();
  stem.id = id;
  const version = [stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
  if (version !== stem.version) {
    if (verifying) changed();
    stem.version = version;
    stem.since = performance.now();
    delete stem.result;
  }
}

async function verify(
  filePath: string,
  start: number,
  end: number,
  check: () => void,
): Promise<RenderFile | BridgeError> {
  try {
    const { fileFingerprint, sampleRate, totalFrames, channels, bitsPerSample } =
      await verifyWaveWindow(filePath, start, end, check);
    return {
      filePath,
      fileFingerprint,
      sampleRate,
      totalFrames,
      channels,
      bitsPerSample,
    };
  } catch (error) {
    // A writer may pause between payload chunks or before patching the RIFF sizes.
    if (
      error instanceof BridgeError &&
      [
        "MALFORMED_WAV",
        "INVALID_AUDIO_WINDOW",
        "UNSUPPORTED_WAV_FORMAT",
        "AUDIO_FILE_READ_FAILED",
      ].includes(error.code)
    )
      return error;
    throw error;
  }
}

export async function waitForRender(
  target: RenderTarget,
  { startSeconds, endSeconds }: { startSeconds: number; endSeconds: number },
  {
    timeoutMs,
    signal,
    settleMs = 300,
    pollMs = 100,
  }: {
    timeoutMs: number;
    signal: AbortSignal;
    settleMs?: number;
    pollMs?: number;
  },
): Promise<RenderFile[]> {
  const id = directories.get(target);
  if (!id) invalidTarget();
  if (
    ![timeoutMs, settleMs, pollMs].every(
      (ms) => Number.isFinite(ms) && ms >= 0 && ms <= 2147483647,
    )
  )
    throw new BridgeError("Invalid render timing.", "INVALID_ARGUMENT");
  if (
    !Number.isFinite(startSeconds) ||
    !Number.isFinite(endSeconds) ||
    startSeconds < 0 ||
    endSeconds <= startSeconds ||
    endSeconds > startSeconds + 30
  )
    throw new BridgeError("Invalid render selection.", "INVALID_AUDIO_WINDOW");

  const deadline = performance.now() + timeoutMs;
  const stems: Stem[] = target.paths.map((filePath) => ({
    filePath,
    since: 0,
  }));
  function check() {
    if (signal.aborted)
      throw new BridgeError(
        "Render verification cancelled.",
        "BRIDGE_CANCELLED",
      );
    if (performance.now() >= deadline) {
      for (const stem of stems)
        if (stem.result instanceof BridgeError) throw stem.result;
      throw new BridgeTimeoutError("The render did not settle in time.");
    }
  }
  try {
    for (;;) {
      check();
      if ((await directoryId(target.folder)) !== id) changed();
      const identities = new Set<string>();
      let ready = true;
      for (const stem of stems) {
        check();
        await observe(stem);
        if (stem.id) {
          if (identities.has(stem.id)) invalidTarget();
          identities.add(stem.id);
        }
        if (!stem.id || performance.now() - stem.since < settleMs)
          ready = false;
      }
      if (ready) {
        const files: RenderFile[] = [];
        for (const stem of stems) {
          check();
          // Cache both success and format failures until this file changes.
          if (
            !stem.result ||
            (stem.result instanceof BridgeError &&
              stem.result.code === "AUDIO_FILE_READ_FAILED")
          ) {
            await observe(stem, true);
            check();
            stem.result = await verify(
              stem.filePath,
              startSeconds,
              endSeconds,
              check,
            );
          }
          if (stem.result instanceof BridgeError) break;
          files.push(stem.result);
        }
        if (files.length === stems.length) {
          // Recheck the whole set, including stems read before the last hash.
          if ((await directoryId(target.folder)) !== id) changed();
          for (const stem of stems) await observe(stem, true);
          check();
          return files;
        }
      }
      check();
      await sleep(
        Math.min(Math.max(5, pollMs), deadline - performance.now()),
        undefined,
        { signal },
      );
    }
  } catch (error) {
    check();
    if (error instanceof BridgeError) throw error;
    throw new BridgeError(
      "Could not inspect render outputs.",
      "AUDIO_FILE_READ_FAILED",
    );
  }
}
