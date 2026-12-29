import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

for (const suite of ["collections", "ranges", "edits"]) {
  test(`Lua host-call budgets and correctness for ${suite}`, (context) => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "synthv-lua-perf-"));
    try {
      for (const lua of [
        process.env.SYNTHV_AGENT_LUA54,
        "lua54",
        "lua5.4",
        "lua",
      ]) {
        if (!lua) continue;
        const run = spawnSync(lua, ["scripts/mock-synthv-smoke.lua", suite], {
          encoding: "utf8",
          env: {
            ...process.env,
            SYNTHV_AGENT_BRIDGE_DIR: directory,
            BRIDGE_SCRIPT: path.resolve("tests/lua-performance.lua"),
          },
        });
        if (
          (run.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
        ) {
          continue;
        }
        assert.ifError(run.error);
        assert.equal(run.status, 0, run.stdout + run.stderr);
        assert.equal(run.stdout.trim(), suite);
        return;
      }
      context.skip("Lua 5.4 interpreter not found");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}
