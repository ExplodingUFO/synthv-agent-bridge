import type { Stats } from "node:fs";
import * as fs from "node:fs/promises";
import { join } from "node:path";

import type { BridgeConfig } from "../config.js";
import { BridgeBusyError, BridgeUnavailableError } from "../errors.js";
import type { IpcBudget } from "./request-context.js";

function ownerExited(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

// Never recursively delete a lock. A delayed reaper can only unlink the
// observed generation's marker. rmdir cannot remove a new nonempty owner.
async function release(directory: string, marker: string) {
  await fs.unlink(join(directory, marker));
  await fs.rmdir(directory);
}

async function recover(
  path: string,
  stat: Stats,
  stale: boolean,
): Promise<boolean> {
  try {
    if (stat.isDirectory()) {
      const names = await fs.readdir(path);
      if (names.length === 0) {
        // A crash between unlink and rmdir. Windows needs an absent target.
        await fs.rmdir(path);
        return true;
      }
      const marker = names[0];
      if (!stale || names.length !== 1 || !marker) return false;
      const owner = /^(\d+)\.[\w-]{16}$/u.exec(marker);
      if (!owner || !ownerExited(Number(owner[1]))) return false;
      await release(path, marker);
      return true;
    }
    // Older publishers used a JSON file. unlink cannot remove a replacement
    // directory, even if another client recovered this file while we paused.
    if (!stale || !stat.isFile()) return false;
    const owner = JSON.parse(await fs.readFile(path, "utf8"));
    if (!owner.requestId || !ownerExited(owner.pid)) return false;
    await fs.unlink(path);
    return true;
  } catch {
    return false;
  }
}

// mkdir is exclusive across platforms. In particular, a directory rename
// can replace a live regular-file lock on Windows.
async function claim(path: string, marker: string): Promise<boolean> {
  try {
    await fs.mkdir(path, { mode: 0o700 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST" || code === "EPERM" || code === "EACCES")
      return false;
    throw error;
  }

  // A competing client can reclaim an empty directory between mkdir and
  // marker creation. Only enter if our marker is the sole generation present.
  const file = join(path, marker);
  let created = false;
  try {
    await fs.writeFile(file, "", { flag: "wx", mode: 0o600 });
    created = true;
    const names = await fs.readdir(path);
    if (names.length === 1 && names[0] === marker) return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      if (created) await release(path, marker).catch(() => undefined);
      throw error;
    }
  }
  if (created) await release(path, marker).catch(() => undefined);
  return false;
}

export async function acquireChannelLock(
  config: BridgeConfig,
  requestId: string,
  budget: IpcBudget,
) {
  const path = config.paths.lockFile;
  const marker = `${process.pid}.${requestId}`;
  const deadline = Date.now() + config.lockWaitMs;
  const unavailable = () =>
    new BridgeUnavailableError("Unable to acquire the bridge IPC lock.", {
      failurePhase: "ipcQueued",
    });
  for (;;) {
    budget.check();
    if (
      await claim(path, marker).catch(() => {
        throw unavailable();
      })
    )
      return () => release(path, marker);
    const stat = await fs.lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw unavailable();
      return undefined;
    });
    const ageMs = stat ? Math.max(0, Date.now() - stat.mtimeMs) : 0;
    if (stat && (await recover(path, stat, ageMs > config.staleRequestMs)))
      continue;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new BridgeBusyError(
        "Another SynthV Agent Bridge request is already in progress.",
        { ageMs, waitedMs: config.lockWaitMs },
      );
    }
    await budget.wait(Math.min(Math.max(config.pollIntervalMs, 20), remaining));
  }
}
