import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const lua = [process.env.SYNTHV_AGENT_LUA54, "lua54", "lua5.4", "lua"].find(
  (name) => name && spawnSync(name, ["-v"]).status === 0,
);

const fixture = String.raw`
local scenario = assert(os.getenv("TUNING_SCENARIO"))
local action = "apply_group_tuning"
local group = project.tracks[1].refs[1].group
local names = {
    "vocalMode_Airy", "vocalMode_Firm", "vocalMode_Soft", "vocalMode_PrivateStyle",
    "tension", "breathiness", "mouthOpening"
}
local curves, lanes, generations = {}, {}, {}
local getParameter = group.getParameter
local undo, adds, removes = project.undo, 0, 0
local function value(i, j) return (j - 7) * i / 64 end
for i, name in ipairs(names) do
    local curve = getParameter(group, name)
    curves[i], generations[name] = curve, 0
    assert(next(curve.points) == nil)
    if scenario == "outside" then curve.points[1] = 0.125 end
    local read = call("get_automation", '{"trackIndex":1,"groupIndex":1,"parameter":"'..name..'"}')
    local points, range = {}, curve:getDefinition().range
    for j = 1, 12 do
        local v = value(i, j)
        assert(v >= range[1] and v <= range[2])
        if scenario == "invalid" and i == 7 and j == 12 then v = range[2] + 1 end
        points[j] = '{"position":'..(j * 100)..',"value":'..v..'}'
    end
    local clear = scenario == "all" and '"clearMode":"all"'
        or '"clearMode":"range","rangeBegin":100,"rangeEnd":1200'
    lanes[i] = '{"parameter":"'..name..'","expectedFingerprint":"'..
        escape(extractJsonString(read, "fingerprint"))..'",'..clear..
        ',"points":['..table.concat(points, ",")..']}'
end
local body = '{"trackIndex":1,"groupIndex":1,"groupUuid":"'..group:getUUID()..
    '","summary":"private-lifecycle-summary","automations":['..table.concat(lanes, ",")..']'

-- Each lookup returns a new handle over the same persistent point storage.
-- Test the two invalidation boundaries separately so one cannot mask the other.
function group:getParameter(name)
    local curve = getParameter(self, name)
    local opened, generation = project.undo, generations[name]
    return setmetatable({}, { __index = function(_, key)
        local method = curve[key]
        if type(method) ~= "function" then return method end
        return function(_, ...)
            if scenario == "undo" then
                assert(opened == project.undo, "Automation handle crossed Undo")
            elseif scenario == "sibling" then
                assert(generation == generations[name], "Automation handle crossed another lane's add")
            end
            if key == "remove" or key == "removeAll" then removes = removes + 1 end
            if key == "add" then
                assert(project.undo == undo + 1, "add outside the single Undo record")
                assert(name == names[adds // 12 + 1], "unexpected lane order")
                if name == names[4] and scenario == "crash" then os.exit(91) end
                local result = method(curve, ...)
                adds = adds + 1
                for _, other in ipairs(names) do
                    if name ~= other then generations[other] = generations[other] + 1 end
                end
                return result
            end
            return method(curve, ...)
        end
    end })
end

local function checkPoints(completed)
    assert(adds == completed * 12)
    for i, curve in ipairs(curves) do
        local expected = i <= completed and 12 or 0
        if scenario == "outside" then
            assert(curve.points[1] == 0.125)
            expected = expected + 1
        end
        assert(#curve:getAllPoints() == expected, "wrong count on lane "..i)
        if i <= completed then
            for j = 1, 12 do assert(curve.points[j * 100] == value(i, j)) end
        end
    end
end

if scenario == "invalid" then
    for _, suffix in ipairs({',"_preview":true}', '}'}) do
        local err = callExpectError(action, body..suffix, "INVALID_ARGUMENT")
        assert(not err:find('"undoRequired":true', 1, true))
        assert(project.undo == undo and removes == 0)
        checkPoints(0)
    end
    return
end

local preview = call(action, body..',"_preview":true}')
assert(preview:find('"wouldChange":true', 1, true) and preview:find('"automations":7', 1, true))
assert(preview:find('"undoRecordCount":0', 1, true) and project.undo == undo and removes == 0)
checkPoints(0)
if scenario == "preview" then return end
if scenario == "failure" then
    automationAddFailureParameter = names[4]
    local err = callExpectError(action, body..'}', "INTERNAL_ERROR")
    assert(project.undo == undo + 1 and automationAddFailureParameter == nil)
    assert(err:find('"undoRequired":true', 1, true) and err:find('"partialWritePossible":true', 1, true))
    checkPoints(3)
    return
end

local result = callWrite(action, body..'}')
assertWriteOutcome(result, 7)
assert(result:find('"automationChangedCount":7', 1, true))
checkPoints(7)
if scenario == "range" or scenario == "all" or scenario == "outside" then
    assert(removes == 0, "unexpected delete calls: "..removes)
end
`;

const cases = {
  preview: "previews seven empty lanes without mutations",
  undo: "reacquires handles invalidated by Undo and writes 84 points in one record",
  sibling: "reacquires sibling handles invalidated by each add",
  invalid: "rejects an out-of-range final point before Undo",
  failure: "reports partial writes when the fourth lane fails",
  range: "skips range removal on empty curves",
  all: "skips removeAll on empty curves",
  outside: "preserves points outside a range with no hits without deleting",
  crash: "leaves only checkpoint metadata on abrupt exit during add on lane four",
};

for (const [scenario, description] of Object.entries(cases)) {
  test(`apply_group_tuning ${description}`, async (t) => {
    if (!lua) return t.skip("Lua interpreter unavailable");
    const dir = await mkdtemp(join(tmpdir(), "sv-tuning-lifecycle-"));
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
        TUNING_SCENARIO: scenario,
      },
      input: harness.slice(0, end) + fixture,
    });
    assert.equal(
      result.status,
      scenario === "crash" ? 91 : 0,
      result.stderr + result.stdout,
    );
    if (scenario !== "crash") return;
    const raw = await readFile(
      join(dir, "synthv-agent-bridge.crash-breadcrumb.json"),
      "utf8",
    );
    const breadcrumb = JSON.parse(raw);
    assert.deepEqual(Object.keys(breadcrumb).sort(), [
      "action",
      "checkpoint",
      "executorBuildId",
      "schemaVersion",
      "sessionToken",
      "traceId",
      "updatedAtEpochMs",
    ]);
    assert.equal(breadcrumb.schemaVersion, 1);
    assert.equal(breadcrumb.action, "apply_group_tuning");
    assert.equal(breadcrumb.checkpoint, "automation.4.add.before");
    assert.match(breadcrumb.traceId, /^trace-\d{12}$/u);
    assert.doesNotMatch(
      raw,
      /vocalMode_|PrivateStyle|tension|breathiness|mouthOpening|private-lifecycle-summary|fingerprint|position|points|lyrics|value/iu,
    );
  });
}
