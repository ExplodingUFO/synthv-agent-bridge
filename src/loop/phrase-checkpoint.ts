import path from "node:path";
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
} from "node:fs/promises";
import { z } from "zod";
import { verifyWaveWindow } from "../audio/wave.js";
import { digest } from "../diction/phrase.js";
import { requireState } from "./contract.js";

export interface TrialCheckpoint {
  resume: boolean;
  // Caller-provided identity for the singer, bank revision, take and renderer.
  evidence: string;
}
interface Audio {
  filePath: string;
  fileFingerprint: string;
  channels: number;
  sampleRate: number;
}
const item = z.strictObject({
  name: z
    .string()
    .min(1)
    .max(255)
    .refine((v) => !/[\\/:\0]/u.test(v) && /\.wav$/iu.test(v)),
  hash: z.string().regex(/^[a-f0-9]{64}$/u),
  candidateId: z.string().min(1),
});

// A started record without a matching restored record is a recovery barrier.
// Never infer an undo or replay a candidate after an ambiguous interruption.
export async function openCheckpoint(
  options: TrialCheckpoint,
  plan: { outputDirectory: string; startSeconds: number; endSeconds: number },
  baselineId: string,
  controls: unknown,
  ids: readonly string[],
  active: () => void,
) {
  requireState(
    options.evidence.trim().length > 0,
    "Provide voice, take and export evidence.",
  );
  const folder = await realpath(plan.outputDirectory);
  const id = digest({
    version: 1,
    plan,
    baselineId,
    controls,
    evidence: options.evidence,
  });
  const dir = path.join(folder, ".trial-" + id);
  if (!options.resume) await mkdir(dir, { mode: 0o700 });
  const st = await lstat(dir);
  requireState(st.isDirectory(), "Invalid trial checkpoint.");
  async function check() {
    active();
    const current = await lstat(dir);
    requireState(
      current.isDirectory() &&
        current.dev === st.dev &&
        current.ino === st.ino &&
        (await realpath(plan.outputDirectory)) === folder,
      "Checkpoint directory changed.",
    );
  }
  async function save(name: string, value: unknown) {
    await check();
    const fd = await open(path.join(dir, name), "wx", 0o600);
    try {
      await fd.writeFile(JSON.stringify(value));
      await fd.sync();
    } finally {
      await fd.close();
    }
  }
  async function load(name: string) {
    await check();
    const file = path.join(dir, name);
    const meta = await lstat(file);
    requireState(
      meta.isFile() && meta.size <= 4096,
      "Invalid checkpoint record.",
    );
    return JSON.parse(await readFile(file, "utf8")) as unknown;
  }
  const cached: Audio[] = [];
  let expected: unknown;
  if (options.resume) {
    const names = new Set(await readdir(dir));
    requireState(names.delete("baseline.json"), "Missing checkpoint baseline.");
    expected = await load("baseline.json");
    for (let i = 0; i < ids.length && names.size; i++) {
      requireState(
        names.delete(i + ".started") &&
          names.delete(i + ".restored") &&
          (await load(i + ".started")) === ids[i],
        "Unconfirmed trial. Inspect the write receipt and experiment before starting a new run.",
      );
      const row = item.parse(await load(i + ".restored"));
      requireState(row.candidateId === ids[i], "Checkpoint candidate changed.");
      const filePath = path.join(folder, row.name);
      const { fileFingerprint, channels, sampleRate, hasSignal } =
        await verifyWaveWindow(
          filePath,
          plan.startSeconds,
          plan.endSeconds,
          active,
        );
      requireState(
        hasSignal &&
          row.hash === fileFingerprint &&
          cached.every((c) => c.filePath !== filePath),
        "Missing or changed trial audio.",
      );
      cached.push({ filePath, fileFingerprint, channels, sampleRate });
    }
    requireState(!names.size, "Unexpected checkpoint records.");
  }
  return {
    id,
    cached,
    async baseline(file: Audio) {
      if (!options.resume) return save("baseline.json", file.fileFingerprint);
      requireState(
        file.fileFingerprint === expected &&
          cached.every(
            (c) =>
              c.channels === file.channels &&
              c.sampleRate === file.sampleRate &&
              c.filePath !== file.filePath,
          ),
        "The new baseline did not reproduce the original render.",
      );
    },
    start: (i: number) => save(i + ".started", ids[i]),
    async restored(i: number, file: Audio) {
      const name = path.basename(file.filePath);
      requireState(
        (await realpath(file.filePath)) === path.join(folder, name),
        "Checkpoint audio must be in the render folder.",
      );
      await save(
        i + ".restored",
        item.parse({ name, hash: file.fileFingerprint, candidateId: ids[i] }),
      );
    },
  };
}
