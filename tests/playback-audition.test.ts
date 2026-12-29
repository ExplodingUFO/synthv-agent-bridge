import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../src/config.js";
import { createServer } from "../src/server.js";

test("sv_describe exposes audition and its restore handle on playback", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sv-playback-schema-"));
  const server = createServer(loadConfig({}, dir));
  const client = new Client({ name: "playback-test", version: "1" });
  t.after(async () => {
    await client.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  const result = await client.callTool({
    name: "sv_describe",
    arguments: { action: "playback" },
  });
  const text = (result.content as { text: string }[])[0]!.text;
  const { inputSchema, description } = JSON.parse(text).actions[0];
  assert.ok(inputSchema.properties.operation.enum.includes("audition"));
  assert.ok(inputSchema.properties.operation.enum.includes("restore"));
  assert.equal(inputSchema.properties.auditionId.type, "string");
  assert.match(description, /undetectable/);
});

test("audition restores observed playback once and yields to interference and session changes", async (t) => {
  const lua = [process.env.SYNTHV_AGENT_LUA54, "lua54", "lua5.4", "lua"].find(
    (name) => name && spawnSync(name, ["-v"]).status === 0,
  );
  if (!lua) return t.skip("Lua interpreter unavailable");
  const dir = await mkdtemp(join(tmpdir(), "sv-playback-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const harness = await readFile("scripts/mock-synthv-smoke.lua", "utf8");
  const end = harness.indexOf("do\n    for legacyVersion=1,2 do");
  assert.ok(end > 0);
  const result = spawnSync(lua, ["-"], {
    encoding: "utf8",
    env: {
      ...process.env,
      SYNTHV_AGENT_BRIDGE_DIR: dir,
      BRIDGE_SCRIPT: resolve("synthv/SynthVAgentBridge.lua"),
    },
    input:
      harness.slice(0, end) +
      `
local window = '{"operation":"audition","timeSeconds":1,"endSeconds":2}'
local function start()
    local response = call("playback", window)
    assert(playback.status == "looping" and playback.head == 1)
    return extractJsonString(response, "auditionId")
end
local function restore(id, extra)
    return '{"operation":"restore","auditionId":"'..id..'"'..(extra or "")..'}'
end
local function reject(payload, code)
    local status, head = playback.status, playback.head
    callExpectError("playback", payload, code)
    assert(playback.status == status and playback.head == head)
end

playback:seek(7.5)
reject('{"operation":"audition","timeSeconds":1,"endSeconds":1}', "INVALID_ARGUMENT")
local loop = playback.loop
playback.loop = function() end
reject(window, "AUDITION_UNCONFIRMED")
playback.loop = loop
local first = start()
reject(window, "AUDITION_UNAVAILABLE")
reject(restore("wrong"), "STALE_AUDITION")
reject(restore(first, ',"timeSeconds":1,"endSeconds":3'), "INVALID_ARGUMENT")
reject('{"operation":"restore"}', "INVALID_ARGUMENT")
playback.head = 1.5
call("playback", '{"operation":"status"}')
local restored = call("playback", restore(first, ',"timeSeconds":1,"endSeconds":2'))
assert(extractJsonString(restored, "status") == "stopped" and playback.head == 7.5)
reject(restore(first), "STALE_AUDITION")

playback:play()
local second = start()
assert(first ~= second)
reject(restore(first), "STALE_AUDITION")
call("playback", restore(second))
assert(playback.status == "playing" and playback.head == 7.5)

local interrupted = start()
playback:pause()
reject(restore(interrupted), "AUDITION_INTERRUPTED")
playback:loop(1, 2)
reject(restore(interrupted), "STALE_AUDITION")
playback:stop()
local outside = start()
playback:seek(3)
reject(restore(outside), "AUDITION_INTERRUPTED")
playback:stop()
local observed = start()
playback:seek(3)
call("playback", '{"operation":"status"}')
playback:seek(1.5)
reject(restore(observed), "STALE_AUDITION")

playback:stop()
local replaced = start()
call("playback", '{"operation":"loop","timeSeconds":1,"endSeconds":2}')
reject(restore(replaced), "STALE_AUDITION")
playback:stop()
local moved = start()
call("playback", '{"operation":"seek","timeSeconds":1.5}')
reject(restore(moved), "STALE_AUDITION")
playback.status = "unknown"
reject(window, "AUDITION_UNAVAILABLE")
playback.status = "stopped"
playback.head = nil
reject(window, "AUDITION_UNAVAILABLE")

playback:stop()
local failed = start()
local seek = playback.seek
playback.seek = function() end
callExpectError("playback", restore(failed), "RESTORE_FAILED")
playback.seek = seek
reject(restore(failed), "STALE_AUDITION")
local old = start()
dofile(assert(os.getenv("BRIDGE_SCRIPT")))
main()
reject(restore(old), "STALE_AUDITION")
playback:stop()
local displaced = start()
local file = assert(io.open(prefix .. ".session.json", "wb"))
file:write('{"token":"new-owner"}')
file:close()
-- The retired executor may no longer claim or reply on the shared channel.
local before = playback.head
local ok = pcall(callRaw, "playback", restore(displaced))
assert(not ok and not io.open(responseFile,"rb"))
local pending = assert(io.open(requestFile, "rb"))
assert(pending:read("*a"):find(displaced, 1, true))
pending:close()
assert(playback.head == before and playback.status == "looping")
assert(project.undo == 0)
`,
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
});
