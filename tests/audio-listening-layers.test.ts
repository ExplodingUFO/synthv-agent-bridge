import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { z } from "zod";
import { ActionRegistry } from "../src/action-registry.js";
import type { ActionDependencies } from "../src/actions/index.js";
import { registerListening } from "../src/actions/listening.js";
import { compareVocalLayers } from "../src/audio/layers.js";
import { silence } from "./fixtures/pcm.js";

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(process.cwd(), ".listening-layers-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function stem(
    role: string,
    startMs: number,
    endMs: number,
    fileStartSeconds = 0,
    rate = 8000,
    frequency = 440,
  ) {
    const filePath = path.join(root, role + ".wav");
    const wav = silence(1, 2 * rate);
    wav.writeUInt32LE(rate, 24);
    wav.writeUInt32LE(rate * 2, 28);
    const origin = Math.round((1 - fileStartSeconds) * rate);
    for (
      let i = Math.round((startMs * rate) / 1000);
      i < Math.round((endMs * rate) / 1000);
      i++
    ) {
      wav.writeInt16LE(
        Math.round(12000 * Math.sin((2 * Math.PI * i * frequency) / rate)),
        44 + (origin + i) * 2,
      );
    }
    await writeFile(filePath, wav);
    const expectedFileFingerprint = createHash("sha256")
      .update(wav)
      .digest("hex");
    return { filePath, fileStartSeconds, expectedFileFingerprint };
  }
  const settings = {
    rightsConfirmed: true as const,
    startSeconds: 1,
    endSeconds: 2,
  };
  return { root, stem, settings };
}

test("trimmed and resampled layers use one clock and report evidence for delayed doubles and effect tails", async (t) => {
  const { root, stem, settings } = await fixture(t);
  const layers = {
    synth: await stem("synth", 100, 600),
    dry: await stem("dry", 100, 600, 1, 44_100),
    doubles: await stem("doubles", 140, 600, 0.5),
    effects: await stem("effects", 550, 860, 0.25, 48_000),
    accompaniment: await stem("backing", 200, 300, 0, 16_000, 3000),
    mix: await stem("mix", 100, 860),
  };
  const result = await compareVocalLayers({ ...settings, layers });
  assert.deepEqual(result.missingLayers, []);
  assert.equal(result.layers.dry!.startFrame, 0);
  assert.equal(result.layers.synth!.startFrame, 8000);
  for (const role of ["synth", "dry"]) {
    assert.equal(result.layers[role]!.firstActiveSeconds, 1.1);
    assert.equal(result.layers[role]!.lastActiveEndSeconds, 1.6);
  }
  const pair = (role: string) =>
    result.comparisons.find((c) => c.layer === role)!;
  assert.equal(pair("dry").reference, "synth");
  assert.equal(pair("dry").firstActiveDeltaMs, 0);
  assert.equal(pair("doubles").reference, "dry");
  assert.equal(pair("doubles").firstActiveDeltaMs, 40);
  assert.equal(pair("doubles").simultaneousActivityMs, 460);
  assert.equal(pair("effects").activityAfterReferenceMs, 260);
  assert.equal(pair("mix").lastActiveEndDeltaMs, 260);
  assert.ok(pair("effects").strongestAfterReference!.startSeconds! >= 1.6);
  assert.equal(pair("effects").strongestAfterReference!.referenceRmsDbfs, null);
  assert.ok(pair("accompaniment").bandToFullDeltaDb! > 15);
  const bin = pair("accompaniment").strongestBandOverlap!;
  assert.ok(bin.startSeconds! >= 1.2 && bin.endSeconds! <= 1.3);
  assert.equal(result.rootCause, null);
  assert.equal(result.commonOriginVerified, false);
  assert.equal(JSON.stringify(result).includes(root), false);

  const replaced = await compareVocalLayers({
    ...settings,
    layers: { ...layers, doubles: await stem("different", 230, 600) },
  });
  assert.deepEqual(replaced.layers.dry, result.layers.dry);
  assert.equal(
    replaced.comparisons.find((c) => c.layer === "doubles")!.firstActiveDeltaMs,
    130,
  );
  assert.equal(replaced.rootCause, null);
  assert.equal(replaced.requiresReview, true);
});

test("mix-only, silent and censored evidence stays explicitly incomplete", async (t) => {
  const { root, stem, settings } = await fixture(t);
  const mix = await stem("mix", 0, 1000);
  const quiet = await stem("quiet", 0, 0);
  const before = await readdir(root);
  const result = await compareVocalLayers({ ...settings, layers: { mix } });
  assert.deepEqual(result.missingLayers, [
    "synth",
    "dry",
    "doubles",
    "effects",
    "accompaniment",
  ]);
  assert.equal(result.reference, null);
  assert.equal(result.rootCause, null);
  assert.deepEqual(result.comparisons, []);
  assert.equal(result.layers.mix!.activeAtStart, true);
  assert.equal(result.layers.mix!.activeAtEnd, true);
  assert.equal(result.layers.mix!.firstActiveSeconds, null);
  assert.equal(result.layers.mix!.lastActiveEndSeconds, null);
  const partial = await compareVocalLayers({
    ...settings,
    layers: { synth: quiet, mix },
  });
  assert.equal(partial.reference, "synth");
  assert.deepEqual(partial.inactiveLayers, ["synth"]);
  assert.equal(partial.layers.synth!.rmsDbfs, null);
  assert.equal(partial.comparisons[0]!.activityAfterReferenceMs, null);
  assert.equal(partial.comparisons[0]!.rmsDeltaDb, null);
  assert.equal(partial.comparisons[0]!.firstActiveDeltaMs, null);
  const noLead = await compareVocalLayers({
    ...settings,
    layers: { effects: quiet, mix },
  });
  assert.equal(noLead.reference, "mix");
  assert.equal(noLead.lead, null);
  assert.equal(noLead.comparisons[0]!.layer, "effects");
  assert.equal(noLead.rootCause, null);
  assert.deepEqual(await readdir(root), before);
});

test("local action definitions enforce authorization, fingerprints, roles, options and bounds", async (t) => {
  const { root, stem, settings } = await fixture(t);
  const actions = new ActionRegistry();
  registerListening({ actions } as ActionDependencies);
  const query = actions.definitions.get("compare_vocal_layers")!;
  const command = actions.definitions.get("export_listening_test")!;
  assert.equal(query.annotations.readOnlyHint, true);
  assert.equal(command.annotations.readOnlyHint, false);
  for (const action of [query, command])
    assert.ok(z.toJSONSchema(action.inputSchema));
  const dry = await stem("dry", 100, 650);
  const mix = await stem("mix", 110, 740);
  const before = await readdir(root);
  const args = {
    ...settings,
    layers: { dry: { filePath: dry.filePath }, mix },
  };
  const response = (await query.invoke(args)) as Awaited<
    ReturnType<typeof compareVocalLayers>
  >;
  assert.equal(
    response.layers.dry!.fileFingerprint,
    dry.expectedFileFingerprint,
  );
  assert.equal(response.comparisons[0]!.firstActiveDeltaMs, 10);
  for (const fields of [
    { rightsConfirmed: false },
    { layers: {} },
    { layers: { lead: dry } },
    { layers: { dry: { ...dry, fileStartSeconds: -1 } } },
  ]) {
    await assert.rejects(query.invoke({ ...args, ...fields }), {
      code: "INVALID_ARGUMENT",
    });
  }
  await assert.rejects(
    query.invoke({
      ...args,
      layers: {
        mix: { ...mix, expectedFileFingerprint: dry.expectedFileFingerprint },
      },
    }),
    { code: "AUDIO_FILE_CHANGED" },
  );
  await assert.rejects(
    query.invoke({
      ...args,
      layers: { dry: { ...dry, fileStartSeconds: 1.5 } },
    }),
    { code: "INVALID_AUDIO_WINDOW" },
  );
  const a = { ...dry, label: "base" };
  const b = { ...mix, label: "variant" };
  const request = { ...settings, outputDirectory: root, sources: [a, b] };
  const preview = { preview: true, signal: new AbortController().signal };
  await assert.rejects(command.invoke(request), {
    code: "BRIDGE_PROTOCOL_ERROR",
  });
  for (const fields of [
    { rightsConfirmed: false },
    { sources: [a] },
    { sources: [a, a] },
    { sources: [a, b, a, b] },
    { sources: [a, { label: "new", filePath: mix.filePath }] },
    { peakCeilingDbtp: 0 },
    { fadeMs: 0 },
    { preview: false },
  ]) {
    await assert.rejects(command.invoke({ ...request, ...fields }, preview), {
      code: "INVALID_ARGUMENT",
    });
  }
  assert.equal(
    ((await command.invoke(request, preview)) as { wrote: boolean }).wrote,
    false,
  );
  assert.deepEqual(await readdir(root), before);
});
