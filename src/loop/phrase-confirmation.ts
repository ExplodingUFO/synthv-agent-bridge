import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { digest } from "../diction/phrase.js";
import { requireState } from "./contract.js";

// The public candidate ID also identifies previews/checkpoints. Possession alone
// never grants a commit. Library callers normally stay in the same process.
const memory = new Map<string, readonly string[]>();

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

async function privateEntry(file: string, directory = false) {
  const meta = await lstat(file);
  requireState(
    (directory ? meta.isDirectory() : meta.isFile() && meta.nlink === 1) &&
      (!process.getuid ||
        (meta.uid === process.getuid() && (meta.mode & 0o077) === 0)),
    "Unsafe phrase confirmation storage.",
  );
  return meta;
}

async function readPrivate(file: string, size: number) {
  const before = await privateEntry(file);
  requireState(before.size === size, "Invalid phrase confirmation size.");
  const fd = await open(file, "r");
  try {
    const current = await fd.stat();
    requireState(
      current.ino === before.ino &&
        current.dev === before.dev &&
        current.size === size,
      "Phrase confirmation changed.",
    );
    const data = Buffer.alloc(size);
    const { bytesRead } = await fd.read(data, 0, size, 0);
    requireState(bytesRead === size, "Incomplete phrase confirmation.");
    return data;
  } finally {
    await fd.close();
  }
}

async function writePrivate(file: string, data: Buffer) {
  const fd = await open(file, "wx", 0o600);
  try {
    await fd.writeFile(data);
    await fd.sync();
  } finally {
    await fd.close();
  }
}

// One live set per experiment. The CLI holds the tuning lease across the
// whole operation. A new trial invalidates the previous set even on failure.
export function phraseConfirmations(identity: string, directory?: string) {
  const scope = digest({ purpose: "phrase-commit-v1", identity });
  const file = path.join(directory ?? "", scope + ".proof");
  const secret = path.join(directory ?? "", scope + ".key");
  async function prepare() {
    if (!directory) return;
    requireState(
      path.isAbsolute(directory),
      "Use a private confirmation directory.",
    );
    try {
      await mkdir(directory, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    await privateEntry(directory, true);
  }
  function sign(data: Buffer, key: Buffer) {
    return createHmac("sha256", key).update(scope).update(data).digest();
  }
  return {
    async clear() {
      if (!directory) {
        memory.delete(scope);
        return;
      }
      await prepare();
      for (const entry of [secret, file]) {
        try {
          await privateEntry(entry);
          await unlink(entry);
        } catch (error) {
          if (!missing(error)) throw error;
        }
      }
    },
    async issue(bindings: string[]) {
      if (!bindings.length) return;
      if (!directory) {
        memory.set(scope, bindings);
        return;
      }
      await prepare();
      const data = Buffer.from(bindings.join(""), "hex");
      const key = randomBytes(32);
      await writePrivate(secret, key);
      const signature = sign(data, key);
      const tmp = path.join(
        directory,
        randomBytes(24).toString("hex") + ".tmp",
      );
      await writePrivate(tmp, Buffer.concat([signature, data]));
      await rename(tmp, file);
    },
    async has(binding: string, consume = false) {
      if (!directory) {
        if (!memory.get(scope)?.includes(binding)) return false;
        if (consume) memory.delete(scope);
        return true;
      }
      try {
        await privateEntry(directory, true);
        const { size } = await privateEntry(file);
        if (size < 64 || size > 32 * 9 || size % 32 !== 0) return false;
        const record = await readPrivate(file, size);
        const signature = sign(
          record.subarray(32),
          await readPrivate(secret, 32),
        );
        if (!timingSafeEqual(signature, record.subarray(0, 32))) return false;
        for (let i = 32; i < size; i += 32) {
          if (record.toString("hex", i, i + 32) !== binding) continue;
          if (!consume) return true;
          // Burn all choices before sending a possibly ambiguous host write.
          await unlink(secret);
          await unlink(file);
          return true;
        }
        return false;
      } catch (error) {
        if (missing(error)) return false;
        throw error;
      }
    },
    consume(binding: string) {
      return this.has(binding, true);
    },
  };
}

export function canConfirm(evaluation: {
  feedback: unknown;
  improvement: number | null;
  timbrePassed: boolean | null;
  holdoutsPassed: boolean | null;
}) {
  return (
    evaluation.timbrePassed !== false &&
    evaluation.holdoutsPassed !== false &&
    (evaluation.feedback === null ||
      (evaluation.improvement !== null &&
        Number.isFinite(evaluation.improvement)))
  );
}
