import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

const folder = "SynthV Agent Bridge";
const names = ["SynthVAgentBridge.lua", "StopSynthVAgentBridge.lua", "SynthVAgentSidebar.lua"];
const info = (file) => lstatSync(file, { throwIfNoEntry: false });
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const isHash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const stateFile = (root) => path.join(root, "host-scripts.json");
const backupFile = (root, hash) => path.join(root, "backups", `host-script-${hash}.bak`);

function scriptsDirectory(current, command) {
  const explicit = process.env.SYNTHV_SCRIPTS_DIR?.trim();
  if (explicit) return path.resolve(explicit);
  const output = execFileSync(command, [path.join(current, "scripts/setup.mjs"), "--dry-run"], {
    encoding: "utf8",
  });
  const matches = [...output.matchAll(/^SynthV scripts directory: (.+)$/gmu)];
  if (matches.length !== 1 || !path.isAbsolute(matches[0][1])) {
    throw new Error("Could not identify the SynthV scripts directory from Setup.");
  }
  return matches[0][1];
}

function checkDirectory(dir) {
  const stat = info(dir);
  if (stat && !stat.isDirectory()) throw new Error(`Expected an unlinked directory at ${dir}`);
}

function read(file, skipLinks = false) {
  const stat = info(file);
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1) {
    if (skipLinks) return;
    throw new Error(`Expected an unlinked regular file at ${file}`);
  }
  const bytes = readFileSync(file);
  return { bytes, hash: sha256(bytes), mode: stat.mode & 0o777 };
}

function replace(file, bytes, mode = 0o600) {
  const temp = path.join(path.dirname(file), `.${randomUUID()}.tmp`);
  writeFileSync(temp, bytes, { flag: "wx", mode: 0o600 });
  try {
    chmodSync(temp, mode);
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

function load(root) {
  checkDirectory(root);
  const saved = read(stateFile(root));
  const records = new Map();
  const originals = new Map();
  if (!saved) return { records, originals };
  const { version, files, checksum } = JSON.parse(saved.bytes.toString("utf8"));
  if (version !== 1 || !Array.isArray(files) || checksum !== sha256(JSON.stringify(files))) {
    throw new Error("Invalid host script tracking data.");
  }
  // Validate every recovery file before allowing Setup or uninstall to make changes.
  checkDirectory(path.join(root, "backups"));
  for (const record of files) {
    const { file, installed, original } = record;
    if (
      typeof file !== "string" ||
      path.resolve(file) !== file ||
      records.has(file) ||
      path.basename(path.dirname(file)) !== folder ||
      !names.includes(path.basename(file)) ||
      !isHash(installed)
    ) {
      throw new Error("Invalid host script record.");
    }
    if (original !== null) {
      if (
        !isHash(original?.hash) ||
        !Number.isInteger(original.mode) ||
        original.mode < 0 ||
        original.mode > 0o777
      ) {
        throw new Error("Invalid host script backup record.");
      }
      const backup = read(backupFile(root, original.hash));
      if (backup?.hash !== original.hash) throw new Error(`Missing or damaged backup for ${file}`);
      originals.set(file, backup.bytes);
    }
    records.set(file, record);
  }
  return { records, originals };
}

function backup(root, before) {
  if (!before) return null;
  checkDirectory(path.join(root, "backups"));
  const { bytes, hash, mode } = before;
  const file = backupFile(root, hash);
  const existing = read(file);
  if (!existing) writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
  else if (existing.hash !== hash) throw new Error(`Invalid script backup at ${file}`);
  return { hash, mode };
}

function snapshot(directory) {
  checkDirectory(path.dirname(directory));
  checkDirectory(directory);
  return names.map((name) => read(path.join(directory, name)));
}

function recordChanges(root, records, directory, before) {
  const after = snapshot(directory);
  let changed = false;
  for (const [i, script] of after.entries()) {
    if (!script || script.hash === before[i]?.hash) continue;
    const file = path.join(realpathSync(directory), names[i]);
    const prior = records.get(file);
    // Carry the first backup through upgrades. A later user edit starts a new baseline.
    const original =
      prior && prior.installed === before[i]?.hash ? prior.original : backup(root, before[i]);
    records.set(file, { file, installed: script.hash, original });
    changed = true;
  }
  if (changed) {
    const files = [...records.values()];
    const state = { version: 1, files, checksum: sha256(JSON.stringify(files)) };
    replace(stateFile(root), JSON.stringify(state, null, 2) + "\n");
  }
}

export function withHostScripts({ root, current, command }, setup) {
  const { records } = load(root);
  const directory = path.join(scriptsDirectory(current, command), folder);
  const backups = path.join(root, "backups");
  checkDirectory(backups);
  mkdirSync(backups, { recursive: true, mode: 0o700 });
  const before = snapshot(directory);
  try {
    return setup();
  } finally {
    // Setup can fail after activating the scripts, e.g. while writing its IPC manifest.
    recordChanges(root, records, directory, before);
  }
}

export function removeHostScripts({ root }) {
  const { records, originals } = load(root);
  if (!records.size) return;
  for (const { file, installed, original } of records.values()) {
    const dir = path.dirname(file);
    if (!info(dir)?.isDirectory() || realpathSync(dir) !== dir) continue;
    if (read(file, true)?.hash !== installed) continue;
    if (original) replace(file, originals.get(file), original.mode);
    else rmSync(file);
  }
  rmSync(stateFile(root));
}
