import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("patch and minor bumps keep both host revisions and the lockfile synchronized", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "Bridge versions "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scripts = ["synthv/SynthVAgentBridge.lua", "synthv/SynthVAgentSidebar.lua"];
  for (const dir of ["scripts", "synthv"]) await mkdir(path.join(root, dir));
  for (const name of ["scripts/bump-version.mjs", "package.json", "package-lock.json", ...scripts])
    await copyFile(name, path.join(root, name));
  const read = (name) => readFile(path.join(root, name), "utf8");
  const manifest = JSON.parse(await read("package.json"));
  const [major, minor, patch] = manifest.version.split(".").map(Number);
  const revisions = await Promise.all(scripts.map(async (file) =>
    Number((await read(file)).match(/versionNumber = (\d+),/u)[1])));
  for (const [step, version, increment] of [
    ["patch", [major, minor, patch + 1].join("."), 1],
    ["minor", [major, minor + 1, 0].join("."), 2],
    ["check", [major, minor + 1, 0].join("."), 2],
  ]) {
    execFileSync(process.execPath, ["scripts/bump-version.mjs", step], { cwd: root });
    const lock = JSON.parse(await read("package-lock.json"));
    assert.equal(lock.version, version);
    assert.equal(lock.packages[""].version, version);
    assert.equal(JSON.parse(await read("package.json")).version, version);
    for (const [index, file] of scripts.entries()) {
      const source = await read(file);
      assert.ok(source.includes('_VERSION = "' + version + '"'));
      assert.ok(source.includes("versionNumber = " + (revisions[index] + increment) + ","));
    }
  }
});
