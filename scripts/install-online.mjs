#!/usr/bin/env node

// Runs with the verified package's Node.js. Only the two launchers need network access.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverProjectProfiles } from "./project-profiles.mjs";
import { withHostScripts } from "../installer/host-scripts.mjs";
import { treeHash } from "../installer/tree.mjs";

const name = "synthv-agent-bridge";
const source = fileURLToPath(new URL("../", import.meta.url));
const home = homedir();
const data = {
  darwin: path.join(home, "Library", "Application Support"),
  win32: process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"),
  linux: process.env.XDG_DATA_HOME || path.join(home, ".local", "share"),
}[process.platform];
const root = path.resolve(process.env.SYNTHV_AGENT_HOME || path.join(data, name));
const current = path.join(root, "current");
const command = path.join(current, "runtime", process.platform === "win32" ? "node.exe" : "node");
const args = [path.join(current, "dist", "src", "cli.js")];
const info = (file) => lstatSync(file, { throwIfNoEntry: false });

function setup() {
  const flags = process.env.SYNTHV_AGENT_NO_RELOAD === "1" ? ["--no-reload"] : [];
  withHostScripts({ root, current, command }, () =>
    execFileSync(command, [path.join(current, "scripts", "setup.mjs"), ...flags], { stdio: "inherit" }),
  );
}

function activate(bundle, version, checksum) {
  const pkg = JSON.parse(readFileSync(path.join(bundle, "package.json"), "utf8"));
  if (
    pkg.name !== name ||
    pkg.version !== version ||
    pkg.bundledRuntime?.platform !== process.platform ||
    pkg.bundledRuntime?.arch !== process.arch ||
    !/^[a-f0-9]{64}$/u.test(checksum)
  ) {
    throw new Error("The package does not match the selected release.");
  }
  const marker = ".online-install.json";
  const tools = path.join(source, "installer");
  const manager = treeHash(tools);
  const existing = info(current);
  if (existing) {
    const receipt = path.join(current, marker);
    if (!existing.isDirectory() || !info(receipt)?.isFile()) {
      throw new Error(
        `An unmanaged installation exists at ${current}. Choose another SYNTHV_AGENT_HOME.`,
      );
    }
    const installed = JSON.parse(readFileSync(receipt, "utf8"));
    if (installed.checksum === checksum && installed.manager === manager) return setup();
  }

  // Keep the previous version runnable until Setup has checked the new build.
  const staging = mkdtempSync(path.join(root, ".incoming-"));
  const stage = path.join(staging, "app");
  const backup = existing ? path.join(root, "previous-" + randomUUID()) : null;
  try {
    cpSync(bundle, stage, { recursive: true, force: false, errorOnExist: true });
    cpSync(tools, path.join(stage, "installer"), { recursive: true });
    if (backup) renameSync(current, backup);
    try {
      renameSync(stage, current);
      setup();
      const contents = treeHash(current);
      // Some stdio launchers omit TMPDIR. Record the same IPC path used by Setup.
      const ipcDirectory = path.resolve(current, process.env.SYNTHV_AGENT_BRIDGE_DIR?.trim() || tmpdir());
      writeFileSync(
        path.join(current, marker),
        JSON.stringify({ version, checksum, manager, contents, ipcDirectory }),
        {
          flag: "wx",
          mode: 0o600,
        },
      );
    } catch (error) {
      if (info(current)) renameSync(current, stage);
      if (backup) renameSync(backup, current);
      throw error;
    }
    if (backup) console.log(`Previous installation saved in ${backup}`);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function projectDirectory() {
  const directory = path.resolve(
    process.env.SYNTHV_AGENT_PROJECT || path.join(home, "SynthV Agent Bridge"),
  );
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const project = realpathSync(directory);
  if (
    project === realpathSync(home) ||
    project === path.parse(project).root ||
    !info(directory).isDirectory()
  ) {
    throw new Error("Choose a project folder with SYNTHV_AGENT_PROJECT.");
  }
  return project;
}

function addServer(id, text) {
  const template = readFileSync(path.join(source, id), "utf8");
  if (id.endsWith(".toml")) {
    // Preserve comments and client-specific settings. Only append a new table.
    if (text.includes(name) || /"""|'''|^\s*(mcp_servers|mcpServers|servers)\s*=/mu.test(text)) return;
    const block = template
      .replace(/^command\s*=.*$/mu, () => `command = ${JSON.stringify(command)}`)
      .replace(/^args\s*=.*$/mu, () => `args = ${JSON.stringify(args)}`);
    return (text ? text + "\n\n" : "") + block;
  }
  const defaults = JSON.parse(template);
  const keys = ["mcpServers", "mcp_servers", "servers"];
  const profile = JSON.parse(text || "{}");
  if (!profile || typeof profile !== "object" || Array.isArray(profile)) return;
  const existing = keys.filter((k) => Object.hasOwn(profile, k));
  if (existing.length > 1) return;
  const key = existing[0] ?? keys.find((k) => defaults[k]?.[name]);
  if (!key) return;
  if (!Object.hasOwn(profile, key)) profile[key] = {};
  const servers = profile[key];
  if (!servers || typeof servers !== "object" || Array.isArray(servers) || Object.hasOwn(servers, name))
    return;
  const templateServer = keys.map((k) => defaults[k]?.[name]).find(Boolean);
  servers[name] = { ...templateServer, command, args };
  return JSON.stringify(profile, null, 2) + "\n";
}

function configure(project, id) {
  const file = path.join(project, id);
  const parent = path.dirname(file);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (!info(parent).isDirectory()) return false;
  const old = info(file);
  if (old && (!old.isFile() || old.size > 1024 * 1024 || old.nlink !== 1)) return false;
  const original = old ? readFileSync(file, "utf8") : "";
  const updated = addServer(id, original);
  if (!updated) return false;
  if (!old) {
    writeFileSync(file, updated, { flag: "wx", mode: 0o600 });
  } else {
    const temp = mkdtempSync(path.join(parent, ".bridge-"));
    try {
      const staged = path.join(temp, "profile");
      writeFileSync(staged, updated, { mode: old.mode & 0o777 });
      if (!info(file)?.isFile() || readFileSync(file, "utf8") !== original) return false;
      renameSync(staged, file);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
  return true;
}

async function main() {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!info(root).isDirectory()) throw new Error("Expected a local installation directory.");
  const lock = path.join(root, ".install-lock");
  mkdirSync(lock);
  try {
    activate(...process.argv.slice(2));
    if (process.env.SYNTHV_AGENT_SKIP_PROJECT === "1") return;
    const profiles = await discoverProjectProfiles(source, name);
    const project = projectDirectory();
    for (const { id, launches } of profiles) {
      if (!launches) continue;
      try {
        console.log(`${configure(project, id) ? "Configured" : "Kept existing"} ${id}`);
      } catch (error) {
        console.warn(
          `Could not configure ${id} (${error.code || error.name}). Use ${path.join(current, "mcp-config.json")}`,
        );
      }
    }
    console.log(`Open this project in your MCP client: ${project}`);
  } finally {
    rmdirSync(lock);
  }
}

main().catch((error) => {
  console.error(`Installation failed: ${error.message}`);
  process.exitCode = 1;
});
