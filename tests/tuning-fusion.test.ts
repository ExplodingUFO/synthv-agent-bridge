import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { ActionRegistry } from "../src/action-registry.js";
import type { ActionDependencies } from "../src/actions/index.js";
import { registerTuning } from "../src/actions/tuning.js";
import { validateActionInput } from "../src/v3-input.js";

test("fusion uses the existing guarded closed range contract", async () => {
  const actions = new ActionRegistry();
  registerTuning({
    actions,
    client: { send: async (_name: string, payload: unknown) => payload },
  } as unknown as ActionDependencies);
  const name = "apply_group_tuning";
  const action = actions.definitions.get(name)!;
  const input = {
    parameter: "tension",
    rangeBegin: 0,
    rangeEnd: 200,
    clearMode: "range",
    points: [{ position: 100, value: -0.5 }],
    fusion: { mode: "blend", weight: 0.25, fadeIn: 10, maxError: 0.01 },
  };
  const args = {
    summary: "test",
    fusionRevision: "example",
    automations: [input],
  };
  validateActionInput(action, name, args);
  const plain = { ...input, fusion: undefined };
  assert.throws(() =>
    validateActionInput(action, name, { ...args, automations: [input, plain] }),
  );
  const { rangeBegin, rangeEnd, ...unbounded } = input;
  assert.ok(rangeBegin < rangeEnd);
  validateActionInput(action, name, {
    ...args,
    automations: [{ ...unbounded, fusion: { mode: "replace", noteIndex: 1 } }],
  });
  assert.throws(() =>
    validateActionInput(action, name, { ...args, automations: [unbounded] }),
  );
  for (const override of [
    { clearMode: "all" },
    { points: [] },
    { fusion: { mode: "blend" } },
    { fusion: { mode: "replace", weight: 0.3 } },
    { fusion: { mode: "add", phonemeIndex: 1 } },
    { fusion: { mode: "add", maxRatePerSecond: 0 } },
    { fusion: { mode: "add", typo: 1 } },
  ]) {
    assert.throws(() =>
      validateActionInput(action, name, {
        ...args,
        automations: [{ ...input, ...override }],
      }),
    );
  }
  const expanded = {
    ...args,
    trackIndex: 1,
    groupUuid: "mock",
    groupIndex: 1,
    requireCurrentEditorGroup: false,
    automations: [{ ...input, expectedFingerprint: "private" }],
  };
  assert.deepEqual(await action.invoke(expanded), expanded);
});

test("mock fusion validates the entire plan before Undo and verifies native samples afterwards", async (t) => {
  const lua = [process.env.SYNTHV_AGENT_LUA54, "lua54", "lua5.4", "lua"].find(
    (name) => name && spawnSync(name, ["-v"]).status === 0,
  );
  if (!lua) return t.skip("Lua interpreter unavailable");
  const dir = await mkdtemp(join(tmpdir(), "sv-fusion-"));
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
local ref = project.tracks[1].refs[1]
local group = ref.group
local note = makeNote()
group:addNote(note)
ref.timeOffset = 705600000
local function lane(name, options, value)
    local read = call("get_automation", '{"trackIndex":1,"groupIndex":1,"parameter":"'..name..'"}')
    return '{"parameter":"'..name..'","expectedFingerprint":"'..escape(extractJsonString(read, "fingerprint"))..
        '","clearMode":"range","rangeBegin":141120000,"rangeEnd":564480000,"fusion":{'..options..
        '},"points":[{"position":352800000,"value":'..value..'}]}'
end
local function batch(lanes)
    return '{"trackIndex":1,"groupIndex":1,"groupUuid":"'..group:getUUID()..
        '","summary":"test","automations":['..lanes..']'
end
local function preview(body)
    local undo = project.undo
    local result = call(action,body..',"_preview":true}')
    assert(project.undo == undo)
    assert(result:find('"curveReports":[{',1,true))
    return body..',"fusionRevision":"'..extractJsonString(result, "fusionRevision")..'"}',result
end
local function reject(body,code)
    local undo = project.undo
    local result = callExpectError(action,body,code)
    assert(not result:find('"undoRequired":true',1,true) and project.undo == undo)
end
local add = '"mode":"add","fadeIn":70560000,"fadeOut":70560000'
local blend = '"mode":"blend","weight":0.25'
for _, locator in ipairs({'"noteIndex":1','"projectSeconds":{"start":0.5,"end":1}'}) do
    local implicit = lane("tension",add..','..locator,0.25):gsub('"rangeBegin":141120000,"rangeEnd":564480000,','')
    local _, converted = preview(batch(implicit))
    assert(converted:find('"rangeBegin":0',1,true) and converted:find('"rangeEnd":705600000',1,true))
end
local tension = group:getParameter("tension")
local air = group:getParameter("breathiness")
air.points = {[0]=0.25,[352800000]=0.5,[705600000]=0.25}
local prior = air:get(100000000)
local pair = batch(lane("breathiness",add..',"noteIndex":1,"phonemeIndex":2,"projectSeconds":{"start":0.6,"end":0.9}',0.25)..
    ','..lane("tension",blend,-1))
reject(pair..'}',"STALE_AUTOMATION")
local body, report = preview(pair)
assert(report:find('"noteIndices":[1]',1,true) and report:find('"boundarySource":"callerEstimate"',1,true))
assert(next(tension.points)==nil and air.points[352800000]==0.5)
note:setPitch(61)
reject(body,"STALE_AUTOMATION")
note:setPitch(60)
reject((body:gsub('"weight":0.25','"weight":0.4')),"STALE_AUTOMATION")
local outcome = callWrite(action, body)
assertWriteOutcome(outcome,2)
assert(outcome:find('"maxOutsideDelta":0',1,true) and outcome:find('"maxInsideDelta":0.25',1,true))
assert(air.points[352800000]==0.75 and tension.points[352800000]==-0.25)
assert(math.abs(air:get(100000000)-prior)<1e-9 and air.points[705600000]==0.25)
reject(body,"STALE_AUTOMATION")
local again = batch(lane("breathiness",add..',"noteIndex":1,"phonemeIndex":2,"projectSeconds":{"start":0.6,"end":0.9}',0.25)..
    ','..lane("tension",blend,-1))
local repeated, repeatedImpact = preview(again)
assert(repeatedImpact:find('"wouldChange":false',1,true), "fresh preview repeated an applied envelope")
assertWriteOutcome(call(action, repeated),0)
assert(air.points[352800000]==0.75 and tension.points[352800000]==-0.25)
-- Simulate undo of the first curve and a fresh read. The same delta must
-- be available again once the last verified post-state no longer matches.
local priorAir = air.points
air.points = {[0]=0.25,[352800000]=0.5,[705600000]=0.25}
local _, restored = preview(batch(lane("breathiness",add..',"noteIndex":1,"phonemeIndex":2,"projectSeconds":{"start":0.6,"end":0.9}',0.25)))
assert(restored:find('"wouldChange":true',1,true))
air.points = priorAir
local plain = lane("tension",add,0.1):gsub('"fusion":{[^}]+},','')
for _, mixed in ipairs({ plain..','..lane("gender",add,0.25), lane("gender",add,0.25)..','..plain }) do
    reject(batch(mixed)..',"_preview":true}',"INVALID_ARGUMENT")
end
local noop = preview(batch(lane("tension",add,0)))
assertWriteOutcome(call(action,noop),0)
reject(noop,"STALE_AUTOMATION")
for _, options in ipairs({ '"mode":"blend"',add..',"maxRatePerSecond":0.01',
    add..',"projectSeconds":{"start":0.7,"end":0.9}',add..',"noteIndex":1,"phonemeIndex":3' }) do
    reject(batch(lane("tension",options,0.25))..',"_preview":true}',
        options:find("projectSeconds") and "CONTEXT_SCOPE_MISMATCH" or "INVALID_ARGUMENT")
end
reject(batch(lane("tension",add,0.25)..','..lane("vocalMode_Firm",add,2))..',"_preview":true}',"INVALID_ARGUMENT")
local clamp = '"mode":"replace","clamp":{"min":-0.5,"max":0.5},"maxError":0.0001'
local limited, info = preview(batch(lane("vocalMode_Airy",clamp,3)..','..lane("vocalMode_Firm",clamp,-3)))
assert(info:find('"clampedCount":[1-9]'))
assertWriteOutcome(callWrite(action,limited),2)
assert(group:getParameter("vocalMode_Airy"):get(352800000)==0.5)
assert(group:getParameter("vocalMode_Firm"):get(352800000)==-0.5)
local afterOtherLanes = preview(again)
assertWriteOutcome(call(action,afterOtherLanes),0)

-- An increasing envelope times a fade needs more than just the input knots.
local ramp = lane("gender",add..',"maxError":0.0005,"maxRatePerSecond":40',0)
ramp = ramp:gsub('{"position":352800000,"value":0}',
    '{"position":141120000,"value":0},{"position":211680000,"value":0.8}')
local rampBody, rampImpact = preview(batch(ramp))
assert(tonumber(rampImpact:match('"plannedPointCount":(%d+)')) > 10)
local rampResult = callWrite(action,rampBody)
assert(tonumber(rampResult:match('"maxError":([%d.e+-]+)')) <= 0.0005)
assert(math.abs(group:getParameter("gender"):get(176400000)-0.2)<0.0005)

-- A second reference must be acknowledged. The same count with a moved
-- reference or a changed tempo map is also stale.
local second = makeReference(group, false)
project.tracks[1]:addGroupReference(second)
local shared = batch(lane("tension",add,0.25))
reject(shared..',"_preview":true}',"SHARED_GROUP_WRITE")
shared = shared..',"sharedGroupPolicy":"allowAllReferences","expectedReferenceCount":2'
local guarded, impact = preview(shared)
assert(impact:find('"references":[{',1,true) and impact:find('"referenceCount":2',1,true))
second:setTimeOffset(1)
reject(guarded,"STALE_AUTOMATION")
second:setTimeOffset(0)
local axis = project:getTimeAxis()
axis:addTempoMark(1058400000,90)
reject(guarded,"STALE_AUTOMATION")
assertWriteOutcome(callWrite(action,preview(shared)),1)
table.remove(project.tracks[1].refs)

-- Synthetic dense signal with a cached binary-search host sampler. A host
-- array fetch per verification sample would make this test prohibitively slow.
local dense = group:getParameter("pitchDelta")
for i=1,18619 do dense.points[i*691000]=(i%17)/8 end
local cached, generation, reads = nil, nil, 0
local all = dense.getAllPoints
function dense:getAllPoints()
    reads = reads + 1
    return all(self)
end
function dense:get(position)
    if generation~=project.undo then cached=self:getAllPoints(); generation=project.undo end
    local lo,hi=1,#cached
    while hi-lo>1 do
        local m=(hi+lo)//2
        if cached[m][1]>position then hi=m else lo=m end
    end
    local a,b=cached[lo],cached[hi]
    return a[2]+(b[2]-a[2])*((position-a[1])/(b[1]-a[1]))
end
local large = batch(lane("pitchDelta",add..',"maxError":0.00001',0.2))
automationQuantizeFloat32=true
local measured=callWrite(action,preview(large))
automationQuantizeFloat32=false
assert(measured:find('"beforeCount":18619',1,true) and reads<=8)
assert(dense.points[691000]==0.125 and dense.points[18619*691000]==(18619%17)/8)
local normalized = preview(batch(lane("pitchDelta",add..',"maxError":0.00001',0.2)))
assertWriteOutcome(call(action,normalized),0)

-- The midpoint of a symmetrically clipped ramp lies exactly on the chord.
local function short(name, options, points)
    local env = lane(name,options,0):gsub('141120000','100'):gsub('564480000','200')
    return batch((env:gsub('{"position":352800000,"value":0}',points)))
end
local clipped = short("toneShift", clamp,
    '{"position":110,"value":-2},{"position":190,"value":2}')
local clippedBody = preview(clipped)
local clipping = group:getParameter("toneShift")
assertWriteOutcome(callWrite(action,clippedBody),1)
assert(clipping.points[140]==-0.5 and clipping.points[160]==0.5)
for x=110,190 do
    assert(math.abs(clipping:get(x)-math.max(-0.5,math.min(0.5,(x-150)/20)))<=0.0001)
end
-- Fractional threshold crossings need controls on both sides of the break.
local fraction = short("toneShift", clamp,
    '{"position":110,"value":-2},{"position":189,"value":2}')
assertWriteOutcome(callWrite(action,preview(fraction)),1)
for x=110,189 do
    assert(math.abs(clipping:get(x)-math.max(-0.5,math.min(0.5,-2+4*(x-110)/79)))<=0.0001)
end

-- Cubic interpolation can change the segment beyond the nearest knot.
local cubic = group:getParameter("voicing")
local sample = cubic.get
function cubic:getInterpolationMethod() return "cubic" end
for _, position in ipairs({50,250,125}) do
    cubic.points = {[0]=0,[99]=0,[150]=0,[201]=0,[300]=0}
    local before = project.undo
    function cubic:get(x)
        if project.undo > before and x == position then return 0.125 end
        return sample(self,x)
    end
    local request, info = preview(short("voicing",'"mode":"replace","maxError":0.001',
        '{"position":150,"value":0.25}'))
    assert(info:find('"possibleImpact":{"rangeBegin":0,"rangeEnd":300}',1,true))
    local failure = callExpectError(action,request,"HOST_POSTCONDITION_FAILED")
    assert(failure:find('"undoRequired":true',1,true))
end

local native = tension.get
function tension:getInterpolationMethod() return "cubic" end
local fault, undo
function tension:get(x)
    local value = native(self,x)
    if project.undo > undo and ((fault=="outside" and x<141120000) or
        (fault=="inside" and x==352800000)) then return value+0.125 end
    return value
end
for _, where in ipairs({"outside","inside"}) do
    fault, undo = where, project.undo
    local guarded, impact = preview(batch(lane("tension",add..',"maxError":0.001',0.125)))
    assert(impact:find('"possibleImpact":',1,true))
    local failure = callExpectError(action,guarded,"HOST_POSTCONDITION_FAILED")
    assert(project.undo==undo+1 and failure:find('"undoRequired":true',1,true))
    assert(failure:find('"partialWritePossible":true',1,true))
end
`,
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
});
