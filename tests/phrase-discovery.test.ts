import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { ActionRegistry } from "../src/action-registry.js";
import { registerPhrase } from "../src/actions/phrase.js";
import type { ActionDependencies } from "../src/actions/index.js";
import { addNestedContexts } from "../src/context-capture.js";
import { GuardTokenStore } from "../src/guard-token-store.js";
import { normalizePhraseReadInclude } from "../src/phrase-projection.js";
import { V3ContextStore } from "../src/v3-context-store.js";

function fixture(response: unknown) {
  const actions = new ActionRegistry();
  const guardTokens = new GuardTokenStore();
  registerPhrase({
    actions,
    guardTokens,
    client: { send: async () => structuredClone(response) },
  } as unknown as ActionDependencies);
  return {
    action: actions.definitions.get("get_phrase_context")!,
    guardTokens,
  };
}

test("phrase discovery accepts 32 IDs and promotes all without overriding explicit projections", async () => {
  const { action } = fixture({
    trackIndex: 1,
    groupUuid: "g",
    notes: [],
    automation: [],
  });
  const ids = Array.from({ length: 32 }, (_, index) => "lane" + index);
  await action.invoke({ automationParameters: ids });
  await assert.rejects(
    action.invoke({ automationParameters: [...ids, "extra"] }),
    /Invalid arguments/,
  );
  const args = { automationParameters: "all", vocalModeCandidates: ["Airy"] };
  await action.invoke(args);
  assert.deepEqual(normalizePhraseReadInclude(undefined, args), [
    "automation",
    "automationDefinitions",
  ]);
  assert.deepEqual(normalizePhraseReadInclude(["voice"], args), ["voice"]);
  const malformed = fixture({
    trackIndex: 1,
    groupUuid: "g",
    notes: [],
    automation: [{ parameter: "tension", status: "ok" }],
  });
  await assert.rejects(malformed.action.invoke({}), /fingerprint/);
});

const lua = [process.env.SYNTHV_AGENT_LUA54, "lua54", "lua5.4", "lua"].find(
  (name) => name && spawnSync(name, ["-v"]).status === 0,
);

test(
  "isolated phrase discovery preserves 15 lanes + one failure, scoped Guards and small snapshots",
  { skip: !lua && "Lua 5.4 unavailable" },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "sv-discovery-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const run = spawnSync(
      lua!,
      ["scripts/mock-synthv-smoke.lua", "phrase-discovery"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          SYNTHV_AGENT_BRIDGE_DIR: directory,
          BRIDGE_SCRIPT: resolve("synthv/SynthVAgentBridge.lua"),
        },
        timeout: 15000,
      },
    );
    assert.equal(run.status, 0, run.stderr);
    const [inventory, definitions, mixed] = run.stdout
      .trim()
      .split(/[\r\n]+/)
      .map((line) => JSON.parse(line).r);
    assert.equal(inventory.automation.length, 16);
    assert.equal(inventory.automationDefinitions.length, 16);
    assert.equal(inventory.automationDiscovery.referenceCount, 2);
    assert.equal(inventory.automationDiscovery.shared, true);
    assert.equal(inventory.automationDiscovery.writeVerified, false);
    assert.equal(inventory.automationDiscovery.effectiveValue, "unknown");
    assert.equal(inventory.automationDiscovery.vocalModeEnumeration, "partial");
    const { action } = fixture(inventory);
    const compact = await action.invoke({
      include: ["automation", "automationDefinitions"],
      automationParameters: "all",
      includeAutomationGuards: false,
      vocalModeCandidates: [
        "Airy",
        "Bright",
        "Firm",
        "Soft",
        "Powerful",
        "Missing",
      ],
    });
    assert.ok(Buffer.byteLength(JSON.stringify(compact)) < 20_000);
    assert.doesNotMatch(
      JSON.stringify(compact),
      /"points"|"guardToken"|"fingerprint"/,
    );
    const ids = [
      "pitchDelta",
      "vibratoEnv",
      "loudness",
      "tension",
      "breathiness",
      "voicing",
      "gender",
      "toneShift",
      "mouthOpening",
      "rapIntonation",
      "vocalMode_Airy",
      "vocalMode_Bright",
      "vocalMode_Firm",
      "vocalMode_Soft",
      "vocalMode_Powerful",
    ];
    for (const [index, id] of ids.entries()) {
      const row = inventory.automation[index];
      const info = inventory.automationDefinitions[index];
      assert.equal(row.status, "ok");
      assert.equal(info.canonicalId, id);
      assert.equal(row.parameter, id);
      assert.equal(row.interpolation, index >= 9 ? "cubic" : "linear");
      assert.equal(info.source, index >= 10 ? "candidate" : "builtIn");
      const counts =
        index === 0 ? [18619, 612] : index === 2 ? [6618, 178] : [0, 0];
      assert.deepEqual([row.totalPointCount, row.pointCountInRange], counts);
      assert.equal(row.curveState, counts[0] ? "varying" : "empty");
      assert.equal(
        row.previousPoint?.position ?? null,
        counts[0] ? row.beginPosition - 1 : null,
      );
      assert.equal(
        row.nextPoint?.position ?? null,
        counts[0] ? row.endPosition + 1 : null,
      );
    }
    assert.deepEqual(inventory.automation[0].samples, {
      start: 0,
      middle: 0.5,
      ending: 1,
    });
    const tension = inventory.automationDefinitions[3];
    assert.deepEqual(tension.groupBase.range, [-1, 1]);
    assert.deepEqual(tension.definition.range, [-2, 2]);
    const airy = inventory.automationDefinitions[10];
    assert.deepEqual(airy.groupBase.axisRange, [0, 150]);
    assert.deepEqual(airy.groupBase.axes, {
      pitch: 1,
      timbre: 2,
      pronunciation: 3,
    });
    assert.deepEqual(airy.definition.range, [-150, 150]);
    assert.equal(inventory.automationDefinitions[13].groupBase.axes, null);
    assert.equal(inventory.automation[15].code, "PARAMETER_NOT_FOUND");
    assert.deepEqual(definitions.automation, []);
    assert.equal(definitions.automationDefinitions[1].status, "unsupported");
    const guarded = fixture(mixed);
    const result = (await guarded.action.invoke({
      include: ["automation"],
    })) as Record<string, unknown>;
    const contexts = new V3ContextStore();
    addNestedContexts(
      "get_phrase_context",
      result,
      contexts,
      guarded.guardTokens,
      "writeIntent",
      "session",
    );
    const contextId = String(result.contextId);
    const context = contexts.resolve(contextId, "writeIntent");
    assert.equal(context.referenceCount, 2);
    assert.deepEqual(
      [...context.automationFingerprints.keys()],
      ["tension", "constant", "vocalMode_Airy"],
    );
    assert.deepEqual(context.automationRanges, [[352800000, 705600000]]);
    assert.doesNotMatch(JSON.stringify(result), /"guardToken"|"fingerprint"/);
    assert.equal(mixed.automation[1].status, "unsupported");
    assert.equal(mixed.automation[2].status, "pending");
    assert.equal(mixed.automation[3].status, "permissionDenied");
    assert.equal(mixed.automation[4].curveState, "constant");
    const readOnly = (await guarded.action.invoke({
      include: ["automation"],
    })) as Record<string, unknown>;
    addNestedContexts(
      "get_phrase_context",
      readOnly,
      contexts,
      guarded.guardTokens,
      "readOnly",
      "session",
    );
    assert.throws(
      () => contexts.resolve(String(readOnly.contextId), "writeIntent"),
      /read-only/,
    );
    contexts.clear();
    assert.throws(() => contexts.resolve(contextId), /unknown or expired/);
  },
);
