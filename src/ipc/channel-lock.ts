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

/** Install ownership in one rename. A crash before it leaves only an inert
 * staging directory, never an ownerless lock or a second recovery mutex. */
export async function acquireChannelLock(
  config: BridgeConfig,
  requestId: string,
  budget: IpcBudget,
) {
  const path = config.paths.lockFile;
  const marker = `${process.pid}.${requestId}`;
  const stage = `${path}.${requestId}.tmp`;
  const deadline = Date.now() + config.lockWaitMs;
  const unavailable = () =>
    new BridgeUnavailableError("Unable to acquire the bridge IPC lock.", {
      failurePhase: "ipcQueued",
    });
  budget.check();
  try {
    await fs.mkdir(stage, { mode: 0o700 });
  } catch {
    throw unavailable();
  }
  let acquired = false;
  try {
    await fs
      .writeFile(join(stage, marker), "", { flag: "wx", mode: 0o600 })
      .catch(() => {
        throw unavailable();
      });
    for (;;) {
      budget.check();
      try {
        await fs.rename(stage, path);
        acquired = true;
        return () => release(path, marker);
      } catch (error) {
        // POSIX and Windows report different errors for a populated target.
        const code = (error as NodeJS.ErrnoException).code;
        if (
          !code ||
          ![
            "ENOTEMPTY",
            "EEXIST",
            "ENOTDIR",
            "EISDIR",
            "EPERM",
            "EACCES",
            "EBUSY",
          ].includes(code)
        ) {
          throw unavailable();
        }
      }
      const stat = await fs
        .lstat(path)
        .catch((error: NodeJS.ErrnoException) => {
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
          {
            ageMs,
            waitedMs: config.lockWaitMs,
          },
        );
      }
      await budget.wait(
        Math.min(Math.max(config.pollIntervalMs, 20), remaining),
      );
    }
  } finally {
    if (!acquired) {
      await fs.unlink(join(stage, marker)).catch(() => undefined);
      await fs.rmdir(stage).catch(() => undefined);
    }
  }
}
