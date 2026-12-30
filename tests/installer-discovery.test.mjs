import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { discoverClients } from "../installer/discover.mjs";

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "bridge discovery "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "User Home");
  const target = path.join(root, "Target");
  const env = { HOME: home, USERPROFILE: home, PATH: "", SYNTHV_SCRIPTS_DIR: target };
  const dir = (name) => {
    const file = path.join(home, name);
    mkdirSync(file, { recursive: true });
    return file;
  };
  dir(".");
  mkdirSync(target);
  function put(name, mode = 0o600) {
    dir(path.dirname(name));
    const file = path.join(home, name);
    writeFileSync(file, "Deliberately invalid config or executable", { mode });
    return file;
  }
  function discover(platform = "linux") {
    return discoverClients({ home, env, platform });
  }
  const detected = (platform) =>
    discover(platform)
      .filter((c) => c.detected)
      .map((c) => c.label)
      .sort();
  return { home, env, dir, put, discover, detected };
}

test("stale directories leave all three uninstall targets available and undetected", (t) => {
  const { home, dir, discover } = fixture(t);
  dir(".claude");
  dir(".codex");
  dir(".cursor");
  const clients = discover();
  assert.deepEqual(clients, [
    { label: "Claude Code", file: path.join(home, ".claude.json"), format: "json", detected: false },
    { label: "Codex", file: path.join(home, ".codex/config.toml"), format: "toml", detected: false },
    { label: "Cursor", file: path.join(home, ".cursor/mcp.json"), format: "json", detected: false },
  ]);
  for (const { file } of clients) dir(path.relative(home, file));
  assert.deepEqual(discover(), clients);
});

test("existing config files suffice regardless of contents, and removal refreshes detection", (t) => {
  const { put, discover, detected } = fixture(t);
  const before = discover();
  const files = [put(".claude.json"), put(".codex/config.toml"), put(".cursor/mcp.json")];
  assert.deepEqual(detected(), ["Claude Code", "Codex", "Cursor"]);
  for (const file of files) rmSync(file);
  assert.deepEqual(discover(), before);
});

test("empty custom directories never fall back to normal configs or state", (t) => {
  const { env, dir, put, discover, detected } = fixture(t);
  put(".claude.json");
  put(".claude/settings.json");
  put(".codex/config.toml");
  put(".codex/auth.json");
  env.CLAUDE_CONFIG_DIR = dir("custom A");
  env.CODEX_HOME = dir("custom B");
  assert.deepEqual(detected(), []);
  const files = [put("custom A/.claude.json"), put("custom B/config.toml")];
  assert.deepEqual(
    discover()
      .filter((c) => c.detected)
      .map((c) => c.file),
    files,
  );
  for (const file of files) rmSync(file);
  assert.deepEqual(
    discover()
      .slice(0, 2)
      .map((c) => c.file),
    files,
  );
  assert.deepEqual(detected(), []);
});

test("installed clients without MCP configs still target their custom directories", (t) => {
  const { home, env, dir, put, discover } = fixture(t);
  env.CLAUDE_CONFIG_DIR = dir("custom A");
  env.CODEX_HOME = dir("custom B");
  env.XDG_CONFIG_HOME = dir("custom C");
  put(".local/bin/claude", 0o755);
  put("custom B/auth.json");
  put("custom C/Cursor/User/settings.json");
  assert.deepEqual(
    discover()
      .filter((c) => c.detected)
      .map((c) => c.file),
    [
      path.join(env.CLAUDE_CONFIG_DIR, ".claude.json"),
      path.join(env.CODEX_HOME, "config.toml"),
      path.join(home, ".cursor/mcp.json"),
    ],
  );
});

test("POSIX PATH requires executable files and ignores directories and empty entries", (t) => {
  const { env, put, dir, detected } = fixture(t);
  env.PATH = ["", dir("empty"), dir("command bin")].join(path.delimiter);
  dir("command bin/cursor");
  put("command bin/claude", 0o755);
  if (process.platform !== "win32") put("command bin/codex");
  assert.deepEqual(detected(), ["Claude Code"]);
});

test("per-user macOS apps and installed state are platform specific", (t) => {
  const { dir, put, detected } = fixture(t);
  dir("Applications/Codex.app");
  dir("Applications/Cursor.app");
  put(".claude/settings.json");
  assert.deepEqual(detected("darwin"), ["Claude Code", "Codex", "Cursor"]);
  assert.deepEqual(detected("linux"), ["Claude Code"]);
  put(".config/Cursor/User/settings.json");
  assert.deepEqual(detected("linux"), ["Claude Code", "Cursor"]);
});

test("Windows detects PATH shims and a per-user app outside PATH", (t) => {
  const { env, dir, put, detected } = fixture(t);
  delete env.PATH;
  env.Path = `;${dir("empty")};"${dir("command bin")}"`;
  env.LOCALAPPDATA = dir("Local Data");
  put("command bin/codex.cmd");
  put("command bin/claude.exe");
  put("Local Data/Programs/cursor/Cursor.exe");
  assert.deepEqual(detected("win32"), ["Claude Code", "Codex", "Cursor"]);
});
