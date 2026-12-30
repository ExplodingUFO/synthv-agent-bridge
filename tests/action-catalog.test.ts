import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../src/config.js";
import { createServer } from "../src/server.js";
import { V3_PERFORMANCE_BUDGETS } from "../src/v3-performance.js";

test("public discovery describes actual input, Context expansion and availability", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sv-catalog-"));
  const server = createServer(loadConfig({}, directory));
  const client = new Client({ name: "catalog-check", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  await Promise.all([client.connect(a), server.connect(b)]);
  async function describe(action?: string) {
    const result = await client.callTool({
      name: "sv_describe",
      arguments: action ? { action } : {},
    });
    const block = (result.content as { type: string; text: string }[])[0];
    assert.ok(block?.type === "text" && !result.isError, action);
    assert.ok(
      Buffer.byteLength(block.text) <=
        V3_PERFORMANCE_BUDGETS.actionDescriptionBytes,
      action,
    );
    return JSON.parse(block.text);
  }
  const list = await describe();
  assert.ok(list.disabled.includes("apply_transaction"));
  assert.deepEqual(list.experimental.clone_group_reference.disabledIntents, [
    "isolated",
  ]);
  for (const name of Object.values<string[]>(list.categories).flat()) {
    const {
      actions: [item],
    } = await describe(name);
    const schema = item.inputSchema;
    assert.equal(schema.type, "object", name);
    assert.ok(schema.properties, name);
    for (const key of schema.required ?? []) {
      assert.equal(
        schema.properties[key]?.default,
        undefined,
        name + "." + key,
      );
    }
  }
  const copy = (await describe("copy_group_voice")).actions[0];
  assert.equal(copy.inputSchema.properties.sourceContextId.type, "string");
  assert.equal(copy.inputSchema.properties.destinationContextId.type, "string");
  assert.ok(!copy.inputSchema.required?.includes("sourceTrackIndex"));
  const mixer = (await describe("set_track_mixer")).actions[0];
  assert.equal(mixer.tool, "sv_command");
  assert.ok(mixer.context.fills.includes("trackIndex"));
  assert.ok(!mixer.inputSchema.required?.includes("trackIndex"));
  const transform = (await describe("transform_notes")).actions[0];
  assert.equal(transform.inputSchema.properties.target.const, "contextNotes");
  assert.ok(!transform.inputSchema.required?.includes("notes"));
});
