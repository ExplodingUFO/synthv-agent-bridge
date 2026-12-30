#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = fileURLToPath(new URL("../", import.meta.url));
const bundle = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).bundledRuntime;
const folder = "SynthV Agent Bridge";
const executor = "SynthVAgentBridge.lua";
const sidebar = "SynthVAgentSidebar.lua";
const usage = "node scripts/setup.mjs [--target <SynthV scripts directory>] [--dry-run] [--no-reload] [--without-sidebar]";
const stat = (file) => statSync(file, { throwIfNoEntry: false });
const lstat = (file) => lstatSync(file, { throwIfNoEntry: false });

function lastInstall() {
  const directory = process.env.SYNTHV_AGENT_BRIDGE_DIR?.trim() || os.tmpdir();
  try {
    const manifest = path.resolve(root, directory, "synthv-agent-bridge.install.json");
    const record = JSON.parse(readFileSync(manifest, "utf8"));
    const file = record.scriptFile;
    if (
      record.schemaVersion === 2 && path.isAbsolute(file) &&
      path.basename(file) === executor && path.basename(path.dirname(file)) === folder &&
      lstat(file)?.isFile()
    ) {
      return record;
    }
  } catch {
    // A temporary install record may be absent or stale.
  }
}

function detectTarget() {
  const home = os.homedir();
  const directories = {
    darwin: [path.join(home, "Library", "Application Support")],
    win32: [process.env.APPDATA || path.join(home, "AppData", "Roaming")],
    linux: [
      process.env.XDG_DATA_HOME || path.join(home, ".local", "share"),
      process.env.XDG_CONFIG_HOME || path.join(home, ".config"),
    ],
  };
  const candidates = [...new Set(directories[process.platform])]
    .filter((directory) => path.isAbsolute(directory))
    .map((directory) => path.join(directory, "Dreamtonics", "Synthesizer V Studio 2", "scripts"))
    .filter((directory) => stat(directory)?.isDirectory());
  if (candidates.length !== 1) {
    throw new Error("Cannot identify a unique scripts directory. Choose Scripts → Open Scripts Folder in SynthV and pass that directory with --target.");
  }
  return candidates[0];
}

function run(command, args, shell = false) {
  const result = spawnSync(command, args, {
    cwd: root, stdio: "inherit", shell,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed.`);
}

function npm(...args) {
  console.log(`> npm ${args.join(" ")}`);
  const cli = process.env.npm_execpath;
  if (cli?.endsWith(".js")) return run(process.execPath, [cli, ...args]);
  // Only constant npm arguments go through cmd.exe. Paths go directly to Node.
  run("npm", args, process.platform === "win32");
}

function git(...args) {
  const result = spawnSync("git", ["--no-optional-locks", ...args], { cwd: root, encoding: "utf8" });
  if (result.error) throw result.error;
  return result.status === 0 ? result.stdout.trim() : null;
}

function updateCheckout(dryRun) {
  // An extracted ZIP can itself be inside an unrelated Git checkout.
  if (!lstat(path.join(root, ".git"))) {
    console.log("Using local source. For upgrades, extract a newer ZIP and run Setup there.");
    return;
  }
  if (process.env.CI || git("symbolic-ref", "--quiet", "HEAD") !== "refs/heads/main") {
    console.log("Using the checked-out revision. Automatic updates apply only to main outside CI.");
    return;
  }
  const upstream = git("rev-parse", "--symbolic-full-name", "@{upstream}");
  if (!upstream?.match(/^refs\/remotes\/[^/]+\/main$/u)) {
    console.log("Using local main without a matching remote tracking branch.");
    return;
  }
  if (git("status", "--porcelain", "--untracked-files=normal") !== "") {
    throw new Error("Cannot update until the checkout is clean. Check git status for uncommitted changes.");
  }
  console.log(`${dryRun ? "Would fast-forward" : "Fast-forwarding"} main from ${upstream} (git pull --ff-only).`);
  if (!dryRun) run("git", ["pull", "--ff-only", "--no-rebase", "--no-autostash"]);
}

async function verifyBuild() {
  run(process.execPath, ["--check", "dist/src/cli.js"]);
  if (bundle) await import("../dist/src/server.js");
  const { readComponentBuildIdentity } = await import("./component-build-identity.mjs");
  const source = await readComponentBuildIdentity(root);
  const { BUILD_IDENTITY } = await import("../dist/src/build-info.js");
  if (
    (bundle && BUILD_IDENTITY.node.buildFingerprint !== bundle.buildFingerprint) ||
    BUILD_IDENTITY.version !== source.version || BUILD_IDENTITY.protocolVersion !== 3 ||
    BUILD_IDENTITY.executor.buildId !== source.executorBuildId ||
    BUILD_IDENTITY.sidebar.buildId !== source.sidebarBuildId
  ) {
    throw new Error("Compiled server and Lua builds differ. Installation stopped.");
  }
  return source;
}

function printConnection() {
  const command = path.join(root, "runtime", process.platform === "win32" ? "node.exe" : "node");
  const args = [path.join(root, "dist", "src", "cli.js")];
  const config = JSON.stringify({ mcpServers: { "synthv-agent-bridge": { command, args } } }, null, 2) + "\n";
  const destination = path.join(root, "mcp-config.json");
  // Leave any user-edited settings intact. The console always shows the current paths.
  try {
    writeFileSync(destination, config, { flag: "wx", mode: 0o600 });
    console.log(`MCP connection settings saved to ${destination}`);
  } catch (error) {
    if (error.code !== "EEXIST") console.warn(`Could not save ${destination} (${error.code}).`);
  }
  console.log("In SynthV, choose Scripts > SynthV Agent Bridge > Start SynthV Agent Bridge.");
  console.log("Connect a local stdio MCP client with these settings:");
  console.log(config);
}

function install(target, source, withoutSidebar, noReload) {
  const destination = path.join(target, folder);
  const expected = new Map([
    [executor, source.prepareExecutorSource()],
    ["StopSynthVAgentBridge.lua", readFileSync(path.join(root, "synthv", "StopSynthVAgentBridge.lua"), "utf8")],
  ]);
  if (!withoutSidebar) expected.set(sidebar, source.prepareSidebarSource());

  // Keep changed originals after a successful upgrade, outside the Lua scanner.
  const changed = new Map();
  let missing = false;
  if (lstat(destination)?.isSymbolicLink()) throw new Error(`Refusing linked directory ${destination}`);
  for (const [name, text] of expected) {
    const file = path.join(destination, name);
    const info = lstat(file);
    if (!info) {
      missing = true;
      continue;
    }
    if (!info.isFile()) throw new Error(`Expected a regular file at ${file}`);
    const original = readFileSync(file);
    if (!original.equals(Buffer.from(text))) changed.set(name, original);
  }
  if (changed.size) {
    const backup = mkdtempSync(path.join(destination, ".backup-"));
    for (const [name, original] of changed) {
      writeFileSync(path.join(backup, `${name}.bak`), original, { flag: "wx" });
    }
    console.log(`Saved previous scripts in ${backup}`);
  } else if (!missing) {
    const record = lastInstall();
    if (record?.scriptFile === path.join(destination, executor) &&
        record.executorBuildId === source.executorBuildId &&
        record.sidebarBuildId === (withoutSidebar ? null : source.sidebarBuildId)) {
      console.log("Installed scripts are current.");
      return;
    }
  }
  // The installer stages, verifies and rolls back the managed files as a set.
  run(process.execPath, [
    "scripts/install-synthv-bridge.mjs", "--target", target,
    ...(withoutSidebar ? ["--without-sidebar"] : []),
    ...(noReload ? ["--no-reload"] : []),
  ]);
}

async function setup() {
  const { values } = parseArgs({
    options: {
      target: { type: "string" },
      "dry-run": { type: "boolean" },
      "without-sidebar": { type: "boolean" },
      "no-reload": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return console.log(usage);
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 20 || (major === 20 && minor < 10)) {
    throw new Error("Install Node.js 20.10 or later with npm and run Setup again.");
  }
  if (values.target !== undefined && !values.target.trim()) throw new Error(usage);
  const explicit = values.target ?? (process.env.SYNTHV_SCRIPTS_DIR?.trim() || undefined);
  const previous = explicit ? undefined : lastInstall();
  const target = explicit ? path.resolve(explicit)
    : previous ? path.dirname(path.dirname(previous.scriptFile)) : detectTarget();
  const withoutSidebar = values["without-sidebar"] || previous?.sidebarBuildId === null;
  const existing = stat(target);
  if (existing && !existing.isDirectory()) throw new Error(`Expected a scripts directory at ${target}`);
  console.log(`SynthV scripts directory: ${target}`);
  const dryRun = values["dry-run"];
  if (!dryRun && lstat(path.join(root, "node_modules"))?.isSymbolicLink()) {
    throw new Error("Setup cannot replace linked node_modules. Run Setup in a standalone copy.");
  }
  if (bundle && (process.platform !== bundle.platform || process.arch !== bundle.arch)) {
    throw new Error(`Open Setup from the ${bundle.platform} ${bundle.arch} package using its included Node.js runtime.`);
  }
  if (!bundle) updateCheckout(dryRun);
  if (dryRun) {
    console.log(bundle
      ? "Would verify the bundled server and back up changed scripts."
      : "Would run npm ci --ignore-scripts and npm run build, then verify the server and back up changed scripts.");
    console.log(`Would install the Bridge ${withoutSidebar ? "without" : "with"} Sidebar${values["no-reload"] ? " without reload" : " and request reload if running"}.`);
    return;
  }
  if (!bundle) {
    npm("ci", "--ignore-scripts", "--include=dev", "--no-audit", "--no-fund");
    npm("run", "build");
  }
  const source = await verifyBuild();
  install(target, source, withoutSidebar, values["no-reload"]);
  console.log(`Setup complete (${source.version}). Follow any restart instructions above, then reconnect your MCP host.`);
  if (bundle) return printConnection();
  console.log(`For stdio, configure your host to run node dist/src/cli.js from ${root}`);
  console.log("Use npm run doctor to check the connection.");
}

setup().catch((error) => {
  console.error(`Setup failed: ${error.message}`);
  process.exitCode = 1;
});
