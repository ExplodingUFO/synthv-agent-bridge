import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

test("project transitions retire selection events and fence stale previews", (t) => {
  const lua = [process.env.SYNTHV_AGENT_LUA54, "lua54", "lua5.4", "lua"].find(
    (name) => name && spawnSync(name, ["-v"]).status === 0,
  );
  if (!lua) return t.skip("Lua interpreter unavailable");
  const dir = mkdtempSync(join(tmpdir(), "sv-project-lifecycle-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = spawnSync(
    lua,
    ["scripts/mock-synthv-smoke.lua", "project-lifecycle"],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        SYNTHV_AGENT_BRIDGE_DIR: dir,
        BRIDGE_SCRIPT: resolve("synthv/SynthVAgentBridge.lua"),
      },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /CASE:project-lifecycle/u);
});
