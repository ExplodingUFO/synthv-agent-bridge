// Exercise the public bootstrap with the native release archive. Only substitute
// the network transfer. Keep the real shell, digest tools, extractor and Setup.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { discoverProjectProfiles } from "./project-profiles.mjs";
import { discoverClients } from "../installer/discover.mjs";

const name = "synthv-agent-bridge";
const windows = process.platform === "win32";
const system = windows ? path.join(process.env.SystemRoot, "System32") : "";
const filename = path.basename(process.argv[2]);
const archive = path.resolve(process.argv[2]);
const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "Bridge online ")));
const project = path.join(scratch, "Project A");
const root = path.join(scratch, "Data directory");
const target = path.join(scratch, "SynthV scripts");
const current = path.join(root, "current");
const state = path.join(scratch, "ipc");
const scripts = path.join(target, "SynthV Agent Bridge");
const settings = path.join(project, ".mcp.json");
const source = path.join(scratch, name + "-main");
const sums = path.join(scratch, "SHA256SUMS.txt");
const read = (file) => readFileSync(file, "utf8");
const env = {
  ...process.env,
  SYNTHV_AGENT_BRIDGE_DIR: state,
  SYNTHV_SCRIPTS_DIR: target,
  SYNTHV_AGENT_HOME: root,
  SYNTHV_AGENT_PROJECT: project,
  TEST_ARCHIVE: archive,
  TEST_FIXTURE: scratch,
  TEST_NAME: filename,
};
const posix = `
curl() {
  while [ "$1" != --output ]; do shift || exit 1; done
  case "$3" in
    */latest/download/SHA256SUMS.txt) cp "$TEST_FIXTURE/SHA256SUMS.txt" "$2" ;;
    */download/v*/"$TEST_NAME") cp "$TEST_ARCHIVE" "$2" ;;
    https://codeload.github.com/*) cp "$TEST_FIXTURE/source.tar.gz" "$2" ;;
    *) exit 1 ;;
  esac
}
`;
const powershell = `
function Copy-Download {
  $url, $destination = $args[-1], $args[-2]
  $file = switch -Wildcard ($url) {
    '*/latest/download/SHA256SUMS.txt' { "$env:TEST_FIXTURE\\SHA256SUMS.txt" }
    "*/download/v*/$env:TEST_NAME" { $env:TEST_ARCHIVE }
    'https://codeload.github.com/*' { "$env:TEST_FIXTURE\\source.tar.gz" }
    default { throw "Unexpected URL" }
  }
  [IO.File]::Copy($file, $destination)
  $global:LASTEXITCODE = 0
}
`;

function install(success = true) {
  const exe = windows ? path.join(system, "WindowsPowerShell", "v1.0", "powershell.exe") : "/bin/sh";
  const body = windows
    ? powershell + read("install.ps1").replace('& "$env:SystemRoot\\System32\\curl.exe"', "Copy-Download")
    : posix + read("install.sh");
  const args = windows
    ? [
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(body, "utf16le").toString("base64"),
      ]
    : [];
  const result = spawnSync(exe, args, {
    env,
    cwd: scratch,
    input: windows ? undefined : body,
    encoding: "utf8",
    timeout: 120000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status === 0, success, result.stdout + result.stderr);
  return result.stdout + result.stderr;
}

function checkManager() {
  const home = path.join(scratch, "Isolated user");
  // Never pass real config overrides or an actual user's home to management.
  const sandbox = {
    HOME: home,
    USERPROFILE: home,
    SYNTHV_AGENT_HOME: root,
    APPDATA: path.join(home, "Roaming"),
    LOCALAPPDATA: path.join(home, "Local"),
    TEMP: scratch,
    TMP: scratch,
    TMPDIR: scratch,
    ...(windows
      ? {
          SystemRoot: process.env.SystemRoot,
          WINDIR: process.env.WINDIR,
          ComSpec: process.env.ComSpec,
          PATHEXT: process.env.PATHEXT,
          PROCESSOR_ARCHITECTURE: process.env.PROCESSOR_ARCHITECTURE,
          PATH: system,
        }
      : { PATH: "/usr/bin:/bin" }),
  };
  const installed = path.join(current, "installer");
  const invoke = (mode) => {
    const exe = windows ? path.join(system, "WindowsPowerShell", "v1.0", "powershell.exe") : "/bin/sh";
    const args = windows
      ? [
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          Buffer.from(
            "& {\n" + read(path.join(installed, "connect.ps1")) + "\n} " + mode,
            "utf16le",
          ).toString("base64"),
        ]
      : [path.join(installed, "connect.sh"), mode];
    return execFileSync(exe, args, { cwd: scratch, env: sandbox, encoding: "utf8", timeout: 90000 });
  };
  const profiles = discoverClients({ home, env: sandbox });
  const originals = new Map();
  for (const { file, format } of profiles) {
    assert.ok(file.startsWith(home + path.sep));
    const original = format === "toml" ? "# keep\n" : '{"other":"keep"}\n';
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, original);
    originals.set(file, original);
  }
  assert.ok(profiles.length > 0);
  assert.match(invoke("status"), /available/);
  assert.match(invoke("connect"), /added/);
  for (const { file } of profiles) {
    const text = read(file);
    assert.ok(text.includes(name));
    assert.ok(text.includes("SYNTHV_AGENT_BRIDGE_DIR") && text.includes(JSON.stringify(state)));
  }
  assert.match(invoke("connect"), /connected/);
  assert.match(invoke("disconnect"), /removed/);
  for (const [file, text] of originals) assert.equal(read(file), text);
  invoke("connect");
  invoke("uninstall");
  assert.ok(!existsSync(current));
  assert.ok(!existsSync(path.join(scripts, "SynthVAgentBridge.lua")));
  for (const [file, text] of originals) assert.equal(read(file), text);
  assert.ok(readdirSync(path.join(root, "backups")).length >= profiles.length);
}

try {
  const profiles = await discoverProjectProfiles(process.cwd(), name);
  const files = [
    "scripts/install-online.mjs",
    "scripts/project-profiles.mjs",
    ...profiles.filter((p) => p.launches).map((p) => p.id),
  ];
  for (const file of files) cpSync(file, path.join(source, file));
  cpSync("installer", path.join(source, "installer"), { recursive: true });
  execFileSync(
    windows ? path.join(system, "tar.exe") : "tar",
    ["-czf", path.join(scratch, "source.tar.gz"), "-C", scratch, path.basename(source)],
    { env: { ...env, COPYFILE_DISABLE: "1" } },
  );
  const hash = createHash("sha256").update(readFileSync(archive)).digest("hex");
  const sum = hash + "  " + filename + "\n";

  writeFileSync(sums, "0".repeat(64) + "  " + filename + "\n");
  assert.match(install(false), /SHA-256 mismatch/);
  writeFileSync(sums, sum + sum);
  assert.match(install(false), /Expected one/);
  assert.ok(!existsSync(current) && !existsSync(scripts) && !existsSync(project));

  writeFileSync(sums, sum);
  mkdirSync(project);
  writeFileSync(settings, '{"mcpServers":{"other":{"command":"other"}}}');
  // Simulate an active session in the private fixture. A deferred upgrade
  // must leave the running editor alone even when its heartbeat is fresh.
  mkdirSync(state, { recursive: true });
  const heartbeat = path.join(state, name + ".status.json");
  writeFileSync(heartbeat, JSON.stringify({ state: "running", updatedAtEpochMs: Date.now() }));
  env.SYNTHV_AGENT_NO_RELOAD = "1";
  install();
  assert.ok(!existsSync(path.join(state, name + ".reload")));
  rmSync(heartbeat);
  delete env.SYNTHV_AGENT_NO_RELOAD;
  const config = JSON.parse(read(settings));
  const entry = config.mcpServers[name];
  assert.equal(config.mcpServers.other.command, "other");
  assert.equal(entry.command, path.join(current, "runtime", windows ? "node.exe" : "node"));
  assert.deepEqual(entry.args, [path.join(current, "dist", "src", "cli.js")]);
  assert.ok(existsSync(path.join(scripts, "SynthVAgentBridge.lua")));
  for (const { id, launches } of profiles) {
    if (launches) assert.ok(read(path.join(project, id)).includes(JSON.stringify(entry.command)));
  }
  const client = new Client({ name: "online-install-smoke", version: "1" });
  try {
    await client.connect(
      new StdioClientTransport({ ...entry, cwd: project, env: { SYNTHV_AGENT_BRIDGE_DIR: state } }),
    );
    assert.equal((await client.listTools()).tools.length, 6);
  } finally {
    await client.close();
  }
  entry.env = { EXAMPLE: "keep" };
  const customized = JSON.stringify(config);
  writeFileSync(settings, customized);
  install();
  assert.equal(read(settings), customized);
  const installedFiles = readdirSync(root).sort();
  assert.deepEqual(installedFiles, ["backups", "current", "host-scripts.json"]);

  // Simulate an earlier installation, then make Setup fail after staging.
  const marker = path.join(current, ".online-install.json");
  const previous = JSON.stringify({ version: "0.0.1", checksum: "1".repeat(64) });
  writeFileSync(marker, previous);
  env.SYNTHV_SCRIPTS_DIR = settings;
  assert.match(install(false), /Expected an unlinked directory|Expected a scripts directory/);
  assert.equal(read(marker), previous);
  assert.deepEqual(readdirSync(root).sort(), installedFiles);
  env.SYNTHV_SCRIPTS_DIR = target;
  install();
  assert.equal(JSON.parse(read(marker)).checksum, hash);
  assert.equal(read(settings), customized);
  assert.equal(readdirSync(root).filter((f) => f.startsWith("previous-")).length, 1);
  checkManager();
  console.log(
    "Verified platform selection, checksums, project setup, MCP, rollback and upgrade for " + filename,
  );
} finally {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
}
