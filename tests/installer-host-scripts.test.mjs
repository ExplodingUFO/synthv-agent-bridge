import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { removeHostScripts, withHostScripts } from "../installer/host-scripts.mjs";

const folder = "SynthV Agent Bridge";
const main = "SynthVAgentBridge.lua";
const stop = "StopSynthVAgentBridge.lua";
const sidebar = "SynthVAgentSidebar.lua";

function fixture(t) {
  const home = mkdtempSync(path.join(tmpdir(), "host-scripts-"));
  const root = path.join(home, "private");
  const current = path.join(root, "current");
  const target = path.join(home, "host scripts");
  const dir = path.join(target, folder);
  const state = path.join(root, "host-scripts.json");
  const env = process.env;
  process.env = {
    ...env,
    HOME: home,
    USERPROFILE: home,
    SYNTHV_SCRIPTS_DIR: target,
    SYNTHV_AGENT_BRIDGE_DIR: home,
  };
  t.after(() => {
    process.env = env;
    rmSync(home, { recursive: true, force: true });
  });
  mkdirSync(path.join(current, "scripts"), { recursive: true });
  const install = (setup) => withHostScripts({ root, current, command: process.execPath }, setup);
  const remove = () => removeHostScripts({ root });
  const file = (name) => path.join(dir, name);
  return { home, root, current, target, dir, state, file, install, remove };
}

function writeScripts(dir, scripts) {
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(scripts)) writeFileSync(path.join(dir, name), content);
}

test("reruns and upgrades keep the original bytes, ignore unchanged files and leave stale manifests alone", (t) => {
  const { home, root, current, dir, state, file, install, remove } = fixture(t);
  const original = Buffer.from([0, 255, 13, 10]);
  writeScripts(dir, { [main]: original, [sidebar]: "same", "other.lua": "mine" });
  const other = path.join(home, "other", folder);
  writeScripts(other, { [main]: "v2" });
  const manifest = path.join(home, "synthv-agent-bridge.install.json");
  const stale = JSON.stringify({ schemaVersion: 2, scriptFile: path.join(other, main) });
  writeFileSync(manifest, stale);
  remove();
  const setup = (version) =>
    install(() => writeScripts(dir, { [main]: version, [stop]: version, [sidebar]: "same" }));
  setup("v1");
  setup("v1");
  rmSync(current, { recursive: true });
  mkdirSync(current);
  setup("v2");
  assert.ok(existsSync(state));
  if (process.platform !== "win32") assert.equal(lstatSync(state).mode & 0o077, 0);
  assert.ok(existsSync(path.join(root, "backups")));
  remove();
  remove();
  assert.deepEqual(readFileSync(file(main)), original);
  assert.equal(existsSync(file(stop)), false);
  assert.equal(readFileSync(file(sidebar), "utf8"), "same");
  assert.equal(readFileSync(file("other.lua"), "utf8"), "mine");
  assert.equal(readFileSync(manifest, "utf8"), stale);
  assert.equal(readFileSync(path.join(other, main), "utf8"), "v2");
  assert.equal(existsSync(state), false);
});

test("uninstall preserves later edits and deletions, including a user version replaced on upgrade", (t) => {
  const { dir, file, install, remove } = fixture(t);
  const setup = (version) =>
    install(() => writeScripts(dir, { [main]: version, [stop]: version, [sidebar]: version }));
  setup("old");
  writeFileSync(file(main), "customized");
  setup("new");
  writeFileSync(file(sidebar), "newer edit");
  rmSync(file(stop));
  remove();
  assert.equal(readFileSync(file(main), "utf8"), "customized");
  assert.equal(readFileSync(file(sidebar), "utf8"), "newer edit");
  assert.equal(existsSync(file(stop)), false);
});

test("a no-op claims nothing and a late Setup failure leaves actual changes recoverable", (t) => {
  const { dir, file, install, remove, state } = fixture(t);
  writeScripts(dir, { [main]: "mine" });
  if (process.platform !== "win32") chmodSync(file(main), 0o640);
  install(() => writeScripts(dir, { [main]: "mine" }));
  assert.equal(existsSync(state), false);
  assert.throws(
    () =>
      install(() => {
        writeScripts(dir, { [main]: "installed", [stop]: "new" });
        throw new Error("manifest failed");
      }),
    /manifest failed/u,
  );
  remove();
  assert.equal(readFileSync(file(main), "utf8"), "mine");
  if (process.platform !== "win32") assert.equal(lstatSync(file(main)).mode & 0o777, 0o640);
  assert.equal(existsSync(file(stop)), false);
});

test("dry-run resolves the target before setup and changing targets keeps both installations removable", (t) => {
  const { home, current, target, dir, file, install, remove } = fixture(t);
  delete process.env.SYNTHV_SCRIPTS_DIR;
  const script = path.join(current, "scripts", "setup.mjs");
  const output = `Other output\r\nSynthV scripts directory: ${target}\r\nMore output\r\n`;
  writeFileSync(
    script,
    `if (process.argv[2] !== "--dry-run") process.exit(1);
    process.stdout.write(${JSON.stringify(output)});`,
  );
  install(() => writeScripts(dir, { [main]: "new" }));
  writeFileSync(script, 'console.log("No directory detected")');
  let ran = false;
  assert.throws(() =>
    install(() => {
      ran = true;
    }),
  );
  assert.equal(ran, false);
  process.env.SYNTHV_SCRIPTS_DIR = path.join(home, "second");
  const second = path.join(process.env.SYNTHV_SCRIPTS_DIR, folder);
  install(() => writeScripts(second, { [stop]: "new" }));
  remove();
  assert.equal(existsSync(file(main)), false);
  assert.equal(existsSync(path.join(second, stop)), false);
});

test("linked folders and files are rejected before setup and skipped during uninstall", (t) => {
  const { home, target, dir, file, install, remove } = fixture(t);
  const elsewhere = path.join(home, "elsewhere");
  writeScripts(elsewhere, { [main]: "same" });
  mkdirSync(target);
  symlinkSync(elsewhere, dir, "junction");
  let ran = false;
  assert.throws(() =>
    install(() => {
      ran = true;
    }),
  );
  assert.equal(ran, false);
  rmSync(dir);
  install(() => writeScripts(dir, { [main]: "same", [stop]: "installed" }));
  rmSync(file(main));
  const external = path.join(elsewhere, main);
  if (process.platform === "win32") linkSync(external, file(main));
  else symlinkSync(external, file(main));
  assert.throws(() =>
    install(() => {
      ran = true;
    }),
  );
  assert.equal(ran, false);
  remove();
  assert.equal(readFileSync(external, "utf8"), "same");
  assert.ok(existsSync(file(main)));
  assert.equal(existsSync(file(stop)), false);
  rmSync(file(main));
  install(() => writeScripts(dir, { [main]: "same" }));
  renameSync(dir, path.join(home, "moved"));
  symlinkSync(elsewhere, dir, "junction");
  remove();
  assert.equal(readFileSync(external, "utf8"), "same");
});

test("altered tracking data or backup bytes cannot redirect removal or restore corrupt content", (t) => {
  const { home, root, dir, file, state, install, remove } = fixture(t);
  writeScripts(dir, { [main]: "previous" });
  install(() => writeScripts(dir, { [main]: "installed" }));
  const other = path.join(home, "other scripts", folder);
  writeScripts(other, { [main]: "installed" });
  const saved = readFileSync(state, "utf8");
  writeFileSync(state, saved.replaceAll("host scripts", "other scripts"));
  assert.throws(remove);
  assert.equal(readFileSync(path.join(other, main), "utf8"), "installed");
  writeFileSync(state, saved);
  const backups = path.join(root, "backups");
  const [backup] = readdirSync(backups);
  if (process.platform !== "win32") {
    assert.equal(lstatSync(backups).mode & 0o077, 0);
    assert.equal(lstatSync(path.join(backups, backup)).mode & 0o077, 0);
  }
  writeFileSync(path.join(backups, backup), "corrupt");
  assert.throws(remove);
  let ran = false;
  assert.throws(() =>
    install(() => {
      ran = true;
    }),
  );
  assert.equal(ran, false);
  assert.equal(readFileSync(file(main), "utf8"), "installed");
});

test("a linked backup directory cannot route a save or restore outside the private root", (t) => {
  const { root, home, dir, file, install, remove } = fixture(t);
  writeScripts(dir, { [main]: "mine" });
  const backups = path.join(root, "backups");
  const outside = path.join(home, "outside");
  mkdirSync(outside);
  symlinkSync(outside, backups, "junction");
  const setup = () => install(() => writeScripts(dir, { [main]: "installed" }));
  assert.throws(setup);
  assert.equal(readFileSync(file(main), "utf8"), "mine");
  assert.deepEqual(readdirSync(outside), []);
  rmSync(backups);
  setup();
  const moved = path.join(home, "moved");
  renameSync(backups, moved);
  symlinkSync(moved, backups, "junction");
  assert.throws(remove);
  assert.equal(readFileSync(file(main), "utf8"), "installed");
});
