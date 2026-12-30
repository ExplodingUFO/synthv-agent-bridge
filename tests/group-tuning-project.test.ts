import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

test("apply_group_tuning checks the saved project and stopped transport before preview, probe and restore", async (t) => {
  const lua = [process.env.SYNTHV_AGENT_LUA54, "lua54", "lua5.4", "lua"].find(
    (name) => name && spawnSync(name, ["-v"]).status === 0,
  );
  if (!lua) return t.skip("Lua interpreter unavailable");
  const dir = await mkdtemp(join(tmpdir(), "sv-tuning-"));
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
local action = "apply_group_tuning"
local group = project.tracks[1].refs[1].group
local note = makeNote()
note:setAttributes({phonemes={{strength=0.6}}})
group:addNote(note)
local expected, original = "/copy/song", "/original/song"
local active = expected
function project:getFileName() return active end
local function edit(strength)
    local read = call("get_track_notes", '{"trackIndex":1,"groupIndex":1}')
    local fingerprint = escape(extractJsonString(read, "fingerprint"))
    return '{"trackIndex":1,"groupIndex":1,"groupUuid":"'..group:getUUID()..'","summary":"test",'..
        '"noteEdits":[{"noteIndex":1,"fingerprint":"'..fingerprint..'",'..
        '"phonemeChanges":{"phonemeAttributes":[{"strength":'..strength..'}]}}]'
end
local guard = ',"expectedProjectFile":"'..expected..'"'
local function reject(editBody, code, field)
    local undo, strength = project.undo, note.attrs.phonemes[1].strength
    for _, mode in ipairs({"", ',"_preview":true'}) do
        local response = callExpectError(action, editBody..(field or guard)..mode..'}', code)
        assert(not response:find(expected, 1, true) and not response:find(original, 1, true))
        assert(not response:find('"undoRequired":true', 1, true))
        assert(project.undo == undo and note.attrs.phonemes[1].strength == strength)
    end
end

local probe = edit(0.8)
local preview = call(action, probe..guard..',"_preview":true}')
assert(preview:find('"wouldChange":true', 1, true) and project.undo == 0)
assert(not preview:find('"postNoteGuards"', 1, true))
-- Only the active file changes. The session, Group UUID and note fingerprint still match.
active = original
reject(probe, "SYNTHV_SESSION_CHANGED")
active = ""
reject(probe, "SYNTHV_SESSION_CHANGED")
local getFileName = project.getFileName
function project:getFileName() error(original) end
reject(probe, "SYNTHV_SESSION_CHANGED")
project.getFileName = getFileName
active = expected
for _, invalid in ipairs({'""', 'null', 'false', '42'}) do
    reject(probe, "INVALID_ARGUMENT", ',"expectedProjectFile":'..invalid)
end
playback:play()
reject(probe, "TRANSPORT_NOT_STOPPED")
playback:stop()
local function guardedWrite(body)
    local receipt = callWrite(action, body..guard..'}')
    assert(receipt:find('"postNoteGuards":[{', 1, true))
    assert(receipt:find('"noteIndex":1', 1, true))
    local read = call("get_track_notes", '{"trackIndex":1,"groupIndex":1}')
    local post = extractJsonString(receipt, "fingerprint")
    assert(post == extractJsonString(read, "fingerprint"))
    assert(post ~= extractJsonString(body, "fingerprint"))
end
guardedWrite(probe)
assert(note.attrs.phonemes[1].strength == 0.8)

local restore = edit(0.6)
active = original
reject(restore, "SYNTHV_SESSION_CHANGED")
active = expected
playback.status = "looping"
reject(restore, "TRANSPORT_NOT_STOPPED")
local getStatus = playback.getStatus
function playback:getStatus() error(expected) end
reject(restore, "TRANSPORT_NOT_STOPPED")
playback.getStatus = getStatus
playback:stop()
guardedWrite(restore)
assert(project.undo == 2 and note.attrs.phonemes[1].strength == 0.6)

-- Omitting the optional guard preserves ordinary tuning behavior.
playback:play()
active = ""
assert(not callWrite(action, probe..'}'):find('"postNoteGuards"', 1, true))
`,
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
});

test("lost response publication survives heartbeat and a failed marker write without replay", async (t) => {
  const lua = [process.env.SYNTHV_AGENT_LUA54, "lua54", "lua5.4", "lua"].find(
    (name) => name && spawnSync(name, ["-v"]).status === 0,
  );
  if (!lua) return t.skip("Lua interpreter unavailable");
  const dir = await mkdtemp(join(tmpdir(), "sv-publication-"));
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
    input: harness.slice(0, end) + `
local marker = prefix .. ".response-failure.json"
local processing = prefix .. ".processing.json"
local write = assert(io.open(requestFile, "wb"))
write:write('{"v":3,"id":"0123456789abcdef","t":"tr_1234567890abcdef","b":"__SYNTHV_AGENT_EXECUTOR_BUILD_ID__","a":"add_track","p":{"name":"private-lyric"}}')
write:close()
local original, wall = os.rename, os.time()
os.time = function() return wall end
local function tick()
    wall = wall + 15
    assert(scheduled)()
end
local function read(file)
    local f = io.open(file, "rb")
    if not f then return nil end
    local text = f:read("*a")
    f:close()
    return text
end
os.rename = function(from, to)
    if to == responseFile or to == marker then return nil, "private-path" end
    return original(from, to)
end
local undo = project.undo
tick()
assert(project.undo == undo + 1 and read(processing) and not read(marker))
os.rename = original
tick()
tick()
assert(project.undo == undo + 1 and not read(processing) and not read(responseFile))
local evidence = assert(read(marker))
assert(evidence:find('"undoRequired":true',1,true))
assert(evidence:find('"t":"tr_1234567890abcdef"',1,true))
assert(not evidence:find('private',1,true))
assert(read(statusFile):find('"state":"running"',1,true))
`,
  });
  assert.equal(result.status, 0, result.stderr);
});
