import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { editProfile } from "./profile-edits.mjs";

const stat = (file) => lstatSync(file, { throwIfNoEntry: false });
const digest = (data) => (data === null ? null : createHash("sha256").update(data).digest("hex"));
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const fail = () => {
  throw new Error("Unsafe or changed file");
};

function directory(dir, create = false) {
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const meta = stat(dir);
  if (meta && !meta.isDirectory()) fail();
}

function snapshot(file) {
  directory(path.dirname(file));
  const meta = stat(file);
  if (!meta) return { data: null, hash: null, mode: 0o600 };
  if (
    !meta.isFile() ||
    meta.nlink !== 1 ||
    meta.size > 16 * 1024 * 1024 ||
    (process.getuid && meta.uid !== process.getuid())
  )
    fail();
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd);
    if (opened.ino !== meta.ino || opened.dev !== meta.dev || opened.size !== meta.size) fail();
    const data = readFileSync(fd);
    if (data.length !== meta.size) fail();
    return { data, hash: digest(data), mode: meta.mode & 0o777 };
  } finally {
    closeSync(fd);
  }
}

function publish(file, expected, data, mode) {
  const parent = path.dirname(file);
  directory(parent, true);
  const temp = mkdtempSync(path.join(parent, ".synthv-"));
  const staged = path.join(temp, "file");
  try {
    if (data !== null) {
      writeFileSync(staged, data, { mode: 0o600, flag: "wx", flush: true });
      if (process.platform !== "win32") chmodSync(staged, mode);
    }
    if (snapshot(file).hash !== expected) fail();
    if (data === null) unlinkSync(file);
    else if (expected === null) linkSync(staged, file);
    else renameSync(staged, file);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function backup(root, old) {
  if (old.data === null) return null;
  const dir = path.join(root, "backups");
  directory(dir, true);
  const id = randomUUID() + ".bak";
  writeFileSync(path.join(dir, id), old.data, { flag: "wx", mode: 0o600, flush: true });
  return id;
}

function original(root, record) {
  if (record.before === null) return null;
  if (!/^[a-f0-9-]{36}\.bak$/u.test(record.backup)) fail();
  const saved = snapshot(path.join(root, "backups", record.backup));
  if (saved.hash !== record.before) fail();
  return saved.data;
}

// A journal contains paths, hashes and backup identifiers only. Never log profile
// contents or parse errors: a client may store credentials alongside its servers.
export function updateClients({ root, clients, action, entry }) {
  const journal = path.join(root, "clients.json");
  const metadata = snapshot(journal);
  let checkpoint = metadata.hash;
  const records = new Map(metadata.data ? JSON.parse(decoder.decode(metadata.data)) : []);
  const reports = [];
  const plans = [];
  const disconnect = action === "disconnect" || action === "uninstall";
  let blocked = false;

  for (const { file, label, detected, format } of clients) {
    const record = records.get(file);
    if (!detected && !record) continue;
    const report = { label, file, status: "unmanaged" };
    reports.push(report);
    try {
      const old = snapshot(file);
      const text = old.data === null ? "" : decoder.decode(old.data);
      const edit = editProfile(format, text, entry, disconnect && (record || {}));
      report.status = edit.status;
      if (disconnect && !record) {
        if (edit.status === "removed") {
          report.status = "unmanaged";
          blocked = true;
        }
        continue;
      }
      if (edit.status === "preserved") {
        if (record) blocked = true;
        continue;
      }
      if (edit.status === "absent") {
        records.delete(file);
        continue;
      }
      if (edit.status === "present") {
        report.status = record ? "connected" : "unmanaged";
        continue;
      }
      if (action === "status") {
        report.status = "available";
        continue;
      }
      const after =
        disconnect && old.hash === record.after ? original(root, record) : Buffer.from(edit.text);
      plans.push({ file, report, old, after, edit });
    } catch {
      report.status = "skipped";
      blocked = true;
    }
  }
  if (action === "status") return { reports, blocked };

  // Finish every backup before committing the first edit.
  for (const plan of plans) {
    plan.report.backup = backup(root, plan.old);
  }
  const save = () => {
    const data = Buffer.from(JSON.stringify([...records], null, 2) + "\n");
    if (checkpoint === digest(data)) return;
    publish(journal, checkpoint, data, 0o600);
    checkpoint = digest(data);
  };
  for (const { file, old, after, edit, report } of plans) {
    try {
      publish(file, old.hash, after, old.mode);
    } catch {
      report.status = "skipped";
      blocked = true;
      continue;
    }
    if (disconnect) records.delete(file);
    else
      records.set(file, {
        before: old.hash,
        after: digest(after),
        backup: report.backup,
        createdContainer: edit.createdContainer === true,
      });
    try {
      save();
    } catch (error) {
      publish(file, digest(after), old.data, old.mode);
      throw error;
    }
  }
  if (metadata.data) save();
  if (disconnect && records.size) blocked = true;
  return { reports, blocked };
}
