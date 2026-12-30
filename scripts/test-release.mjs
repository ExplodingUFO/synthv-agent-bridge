#!/usr/bin/env node
// Exercise the actual archive from a clean directory, away from the checkout.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const archive = path.resolve(process.argv[2]);
const scratch = realpathSync(
  mkdtempSync(path.join(os.tmpdir(), "Bridge release ")),
);
const name = "synthv-agent-bridge";
const root = path.join(scratch, name);
const state = path.join(scratch, "state");
const target = path.join(scratch, "SynthV scripts");
const config = path.join(root, "mcp-config.json");
const windows = process.platform === "win32";
const env = {
  ...process.env,
  SYNTHV_AGENT_BRIDGE_DIR: state,
  SYNTHV_SCRIPTS_DIR: target,
  npm_config_offline: "true",
  PATH: windows
    ? path.join(process.env.SystemRoot, "System32")
    : "/usr/bin:/bin",
};
const system = windows ? path.join(process.env.SystemRoot, "System32") : "";
const launcher = windows
  ? "Setup.cmd"
  : process.platform === "darwin"
    ? "Setup.command"
    : "Setup.sh";
function setup(...args) {
  const executable = windows
    ? path.join(system, "cmd.exe")
    : path.join(root, launcher);
  const flags = windows ? ["/d", "/c", launcher] : [];
  return execFileSync(executable, [...flags, "--no-reload", ...args], {
    cwd: root,
    env,
    encoding: "utf8",
    timeout: 30000,
  });
}

try {
  execFileSync(windows ? path.join(system, "tar.exe") : "tar", [
    "-xf",
    archive,
    "-C",
    scratch,
  ]);
  mkdirSync(state);
  const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  const runtime = path.join(root, "runtime", windows ? "node.exe" : "node");
  assert.equal(pkg.bundledRuntime.platform, process.platform);
  assert.equal(
    execFileSync(runtime, ["-p", "process.versions.node"], {
      encoding: "utf8",
    }).trim(),
    pkg.bundledRuntime.version,
  );
  assert.ok(existsSync(path.join(root, "runtime", "LICENSE")));
  assert.ok(!existsSync(path.join(root, "node_modules", "typescript")));
  assert.match(execFileSync(runtime, ["scripts/try-phrase.mjs", "--help"], {
    cwd: root, encoding: "utf8",
  }), /--candidate/u);
  assert.ok(existsSync(path.join(root, "docs", "phrase.example.json")));
  if (windows)
    assert.ok(
      existsSync(path.join(root, "scripts", "native", "render-windows.ps1")),
    );
  if (process.platform === "darwin")
    assert.ok(existsSync(path.join(root, "dist/native/render-macos")));
  setup("--dry-run");
  assert.ok(!existsSync(target) && !existsSync(config));
  setup();
  const settings = JSON.parse(readFileSync(config, "utf8")).mcpServers[name];
  assert.equal(settings.command, runtime);
  assert.deepEqual(settings.args, [path.join(root, "dist", "src", "cli.js")]);
  const installed = path.join(target, "SynthV Agent Bridge");
  for (const script of [
    "SynthVAgentBridge.lua",
    "StopSynthVAgentBridge.lua",
    "SynthVAgentSidebar.lua",
  ]) {
    assert.ok(existsSync(path.join(installed, script)));
  }
  const bridge = path.join(installed, "SynthVAgentBridge.lua");
  const original = readFileSync(bridge);
  writeFileSync(bridge, "-- previous install\n");
  assert.match(setup(), /Saved previous scripts/);
  assert.deepEqual(readFileSync(bridge), original);
  assert.match(setup(), /Installed scripts are current/);

  const transport = new StdioClientTransport({
    ...settings,
    cwd: scratch,
    env: { SYNTHV_AGENT_BRIDGE_DIR: state },
    stderr: "inherit",
  });
  const client = new Client({ name: "release-smoke", version: pkg.version });
  try {
    await client.connect(transport);
    assert.equal(client.getServerVersion().version, pkg.version);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), [
      "sv_command",
      "sv_describe",
      "sv_query",
      "sv_review",
      "sv_status",
      "sv_ui",
    ]);
    const result = await client.callTool({
      name: "sv_describe",
      arguments: { action: "render_audio" },
    });
    assert.ok(!result.isError);
  } finally {
    await client.close();
  }
  const diagnostic = execFileSync(runtime, ["scripts/doctor.mjs", "--json"], {
    cwd: root,
    env,
    encoding: "utf8",
  });
  assert.equal(
    JSON.parse(diagnostic).checks.find((c) => c.name === "mcp-build").status,
    "ok",
  );
  console.log(
    "Install, upgrade, reconnect and MCP checks passed for " +
      path.basename(archive),
  );
} finally {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
}
