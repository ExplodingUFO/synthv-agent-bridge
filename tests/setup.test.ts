import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

const bridge = "SynthVAgentBridge.lua";
const stop = "StopSynthVAgentBridge.lua";
const sidebar = "SynthVAgentSidebar.lua";

// A tiny, dependency-free ZIP with the real setup, component IDs and atomic installer.
function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), "setup test "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "source ZIP");
  const target = path.join(root, "SynthV scripts");
  const installed = path.join(target, "SynthV Agent Bridge");
  const state = path.join(root, "test state");
  const env = {
    ...process.env,
    CI: "", HOME: root, USERPROFILE: root, APPDATA: path.join(root, "Roaming"),
    XDG_DATA_HOME: path.join(root, "data"), XDG_CONFIG_HOME: path.join(root, "config"),
    GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1",
    npm_config_cache: path.join(root, "cache"), npm_config_offline: "true",
    npm_config_userconfig: path.join(root, "npmrc"),
    SYNTHV_AGENT_BRIDGE_DIR: state, SYNTHV_SCRIPTS_DIR: "",
  };
  mkdirSync(path.join(repo, "scripts"), { recursive: true });
  for (const file of ["setup.mjs", "component-build-identity.mjs", "install-synthv-bridge.mjs"]) {
    copyFileSync(path.resolve("scripts", file), path.join(repo, "scripts", file));
  }
  mkdirSync(path.join(repo, "synthv"));
  writeFileSync(path.join(repo, "synthv", bridge), "-- __SYNTHV_AGENT_EXECUTOR_BUILD_ID__\n");
  writeFileSync(path.join(repo, "synthv", sidebar), "-- __SYNTHV_AGENT_SIDEBAR_BUILD_ID__\n");
  writeFileSync(path.join(repo, "synthv", stop), "-- stop\n");

  const pkg = { name: "setup-test", version: "1.0.0" };
  writeFileSync(path.join(repo, "package.json"), JSON.stringify({
    ...pkg, private: true, type: "module", scripts: { build: "node build.mjs" },
  }));
  writeFileSync(path.join(repo, "package-lock.json"), JSON.stringify({
    ...pkg, lockfileVersion: 3, packages: { "": pkg },
  }));
  writeFileSync(path.join(repo, ".gitignore"), "dist/\nnode_modules/\n");
  writeFileSync(path.join(repo, "build.mjs"), `
    import { mkdirSync, writeFileSync } from "node:fs";
    import { readComponentBuildIdentity } from "./scripts/component-build-identity.mjs";
    const ids = await readComponentBuildIdentity(process.cwd());
    const build = { version: ids.version, protocolVersion: 3,
      executor: { buildId: ids.executorBuildId }, sidebar: { buildId: ids.sidebarBuildId } };
    mkdirSync("dist/src", { recursive: true });
    writeFileSync("dist/src/cli.js", "// fixture");
    writeFileSync("dist/src/build-info.js", "export const BUILD_IDENTITY = " + JSON.stringify(build));
  `);

  function setup(...args: string[]) {
    return spawnSync(process.execPath, [path.join(repo, "scripts", "setup.mjs"), "--no-reload", ...args],
      { cwd: root, env, encoding: "utf8" });
  }
  function git(cwd: string, ...args: string[]) {
    const result = spawnSync("git", [
      "-c", "user.name=Setup Test", "-c", "user.email=setup@example.invalid", ...args,
    ], { cwd, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }
  return { root, repo, target, installed, state, env, setup, git };
}

test("setup only discovers existing SynthV 2 directories and dry runs have no side effects", (t) => {
  const { root, repo, state, env, setup } = fixture(t);
  const missing = setup("--dry-run");
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /Open Scripts Folder.*--target/u);
  const base = process.platform === "darwin" ? path.join(root, "Library", "Application Support")
    : process.platform === "win32" ? env.APPDATA : env.XDG_DATA_HOME;
  const scripts = path.join(base, "Dreamtonics", "Synthesizer V Studio 2", "scripts");
  mkdirSync(scripts, { recursive: true });
  const detected = setup("--dry-run", "--without-sidebar");
  assert.equal(detected.status, 0, detected.stderr);
  assert.ok(detected.stdout.includes(scripts));
  assert.match(detected.stdout, /without Sidebar.*without reload/u);
  assert.deepEqual(readdirSync(scripts), []);
  env.SYNTHV_SCRIPTS_DIR = path.join(root, "environment target");
  assert.ok(setup("--dry-run").stdout.includes(env.SYNTHV_SCRIPTS_DIR));
  const override = setup("--dry-run", "--target", "relative target");
  assert.ok(override.stdout.includes(path.join(root, "relative target")));
  assert.notEqual(setup("--target", "--dry-run").status, 0);
  assert.notEqual(setup("--dry-rnu").status, 0);
  for (const file of [state, env.SYNTHV_SCRIPTS_DIR, path.join(root, "relative target"),
    path.join(repo, "node_modules"), path.join(repo, "dist")]) assert.equal(existsSync(file), false);
});

test("each platform selects its own existing scripts folder and rejects ambiguous results", (t) => {
  const { root, repo, env } = fixture(t);
  // Simulate only the platform selector in a short-lived dry-run process.
  function detect(platform: string) {
    const preload = `Object.defineProperty(process, "platform", { value: "${platform}" });`;
    return spawnSync(process.execPath, [
      "--import", `data:text/javascript,${encodeURIComponent(preload)}`,
      "scripts/setup.mjs", "--dry-run",
    ], { cwd: repo, env, encoding: "utf8" });
  }
  function createScripts(base: string) {
    const scripts = path.join(base, "Dreamtonics", "Synthesizer V Studio 2", "scripts");
    mkdirSync(scripts, { recursive: true });
    return scripts;
  }
  const directories = {
    darwin: createScripts(path.join(root, "Library", "Application Support")),
    win32: createScripts(env.APPDATA),
    linux: createScripts(env.XDG_DATA_HOME),
  };
  for (const [platform, expected] of Object.entries(directories)) {
    const result = detect(platform);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(expected), result.stdout);
  }
  createScripts(env.XDG_CONFIG_HOME);
  assert.match(detect("linux").stderr, /--target/u);
});

test("the shell launcher forwards options and paths with spaces from a different directory", {
  skip: process.platform === "win32",
}, (t) => {
  const { root, repo, target, env } = fixture(t);
  const launcher = path.join(repo, "Setup.command");
  copyFileSync(path.resolve("Setup.command"), launcher);
  const result = spawnSync(launcher, ["--dry-run", "--target", target, "--no-reload"], {
    cwd: root, env, encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(target));
  assert.match(result.stdout, /without reload/u);
  assert.equal(existsSync(target), false);
});

test("ZIP setup installs, preserves an omitted sidebar, backs up changed files once and reuses the last target", (t) => {
  const { repo, installed, target, setup } = fixture(t);
  const start = setup("--target", target);
  assert.equal(start.status, 0, start.stdout + start.stderr);
  assert.match(start.stdout, /local source/u);
  assert.doesNotMatch(start.stdout, /not currently connected/u);
  const executor = path.join(installed, bridge);
  assert.match(readFileSync(executor, "utf8"), /sv3-lua-1\.0\.0/u);
  assert.match(readFileSync(path.join(installed, sidebar), "utf8"), /sv3-sidebar-/u);
  writeFileSync(path.join(installed, sidebar), "custom sidebar");
  writeFileSync(path.join(installed, "keep.lua"), "unrelated");
  writeFileSync(path.join(repo, "synthv", stop), "-- new stop");
  const upgrade = setup("--without-sidebar");
  assert.equal(upgrade.status, 0, upgrade.stdout + upgrade.stderr);
  assert.equal(readFileSync(path.join(installed, stop), "utf8"), "-- new stop");
  const repeat = setup();
  assert.equal(repeat.status, 0, repeat.stdout + repeat.stderr);
  assert.match(repeat.stdout, /scripts are current/u);
  const backups = readdirSync(installed).filter((file) => file.startsWith(".backup-"));
  assert.equal(backups.length, 1);
  const backup = path.join(installed, backups[0]!);
  assert.deepEqual(readdirSync(backup), [`${stop}.bak`]);
  assert.equal(readFileSync(path.join(backup, `${stop}.bak`), "utf8"), "-- stop\n");
  assert.equal(readFileSync(path.join(installed, sidebar), "utf8"), "custom sidebar");
  assert.equal(readFileSync(path.join(installed, "keep.lua"), "utf8"), "unrelated");
});

test("setup stops before installation for a mismatched build or linked dependencies", (t) => {
  const { root, repo, target, setup } = fixture(t);
  const build = path.join(repo, "build.mjs");
  writeFileSync(build, readFileSync(build, "utf8").replace("ids.executorBuildId", "'wrong'"));
  const failed = setup("--target", target);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /builds differ/u);
  assert.equal(existsSync(target), false);
  const link = path.join(repo, "node_modules");
  rmSync(link, { recursive: true, force: true });
  const dep = path.join(root, "dependencies");
  mkdirSync(dep);
  symlinkSync(dep, link, "junction");
  const refused = setup("--target", target);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /linked node_modules/u);
  assert.equal(existsSync(link), true);
});

test("only a clean tracking main fast-forwards, never a feature branch or diverged checkout", {
  skip: spawnSync("git", ["--version"]).status !== 0,
}, (t) => {
  const { root, repo, target, installed, git, setup, env } = fixture(t);
  const remote = path.join(root, "local remote");
  git(repo, "init", "-b", "main");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "Initial");
  git(root, "clone", repo, remote);
  git(repo, "remote", "add", "origin", remote);
  git(repo, "fetch", "origin");
  const plan = () => setup("--target", target, "--dry-run");
  assert.match(plan().stdout, /without a matching remote tracking branch/u);
  git(repo, "branch", "--set-upstream-to=origin/main");
  env.CI = "true";
  assert.match(plan().stdout, /checked-out revision/u);
  env.CI = "";
  const head = () => git(repo, "rev-parse", "HEAD");
  const initial = head();
  writeFileSync(path.join(remote, "synthv", stop), "-- upgraded");
  git(remote, "commit", "-am", "Upgrade");

  git(repo, "switch", "--track", "-c", "feature", "origin/main");
  const feature = setup("--target", target);
  assert.equal(feature.status, 0, feature.stdout + feature.stderr);
  assert.equal(head(), initial);
  assert.equal(readFileSync(path.join(installed, stop), "utf8"), "-- stop\n");
  git(repo, "switch", "main");
  assert.match(plan().stdout, /Would fast-forward/u);
  assert.equal(head(), initial);
  const tracked = path.join(repo, "synthv", stop);
  writeFileSync(tracked, "-- local");
  assert.match(plan().stderr, /uncommitted changes/u);
  assert.equal(readFileSync(tracked, "utf8"), "-- local");
  writeFileSync(tracked, "-- stop\n");
  const local = path.join(repo, "local changes");
  writeFileSync(local, "preserve");
  const dirty = setup("--target", target);
  assert.notEqual(dirty.status, 0);
  assert.match(dirty.stderr, /uncommitted changes/u);
  assert.equal(readFileSync(local, "utf8"), "preserve");
  assert.equal(head(), initial);
  rmSync(local);
  const updated = setup("--target", target);
  assert.equal(updated.status, 0, updated.stdout + updated.stderr);
  assert.equal(head(), git(remote, "rev-parse", "HEAD"));
  assert.equal(readFileSync(path.join(installed, stop), "utf8"), "-- upgraded");

  git(repo, "commit", "--allow-empty", "-m", "Local");
  const diverged = head();
  git(remote, "commit", "--allow-empty", "-m", "Remote");
  const conflict = setup("--target", target);
  assert.notEqual(conflict.status, 0);
  assert.equal(head(), diverged);
  assert.equal(git(repo, "status", "--porcelain"), "");
});
