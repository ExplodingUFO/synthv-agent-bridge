import assert from "node:assert/strict";
import {
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../src/config.js";
import { createServer } from "../src/server.js";

async function session(t: TestContext, policy?: object) {
  const root = await mkdtemp(
    path.join(await realpath(tmpdir()), "bridge audio "),
  );
  const config = loadConfig(
    policy ? { SYNTHV_AGENT_BRIDGE_POLICY: JSON.stringify(policy) } : {},
    root,
  );
  const server = createServer(config);
  const client = new Client({ name: "window-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  await Promise.all([client.connect(a), server.connect(b)]);
  const filePath = path.join(root, "sample.wav");
  // Mono impulses, 8kHz and exactly one second.
  const wav = Buffer.alloc(16044);
  wav.write("RIFF");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(16000, 40);
  wav.writeInt16LE(8192, 4044);
  await writeFile(filePath, wav);
  const call = async (
    name: string,
    args: object,
    preview = false,
    code?: string,
  ) => {
    const action =
      name === "sv_query" ? "analyze_audio_window" : "export_audio_window";
    const r = await client.callTool({
      name,
      arguments: { action, args, ...(preview ? { preview } : {}) },
    });
    const value = JSON.parse((r.content as { text: string }[])[0]!.text);
    assert.equal(!!r.isError, !!code);
    assert.equal(value.error?.code, code, JSON.stringify(value).slice(0, 240));
    return value;
  };
  const settings = {
    rightsConfirmed: true,
    startSeconds: 0.25,
    endSeconds: 0.75,
  };
  const dirs = async () =>
    (await readdir(root)).filter((n) => n.startsWith("sv-clips-"));
  const stopWrites = async () => {
    const result = await client.callTool({
      name: "sv_status",
      arguments: { operation: "stopWrites" },
    });
    assert.ok(!result.isError);
  };
  return { filePath, root, wav, call, settings, dirs, stopWrites };
}

test("stopWrites blocks local exports and leaves analysis and preview available", async (t) => {
  const { filePath, call, settings, dirs, stopWrites } = await session(t);
  await stopWrites();
  const source = await call("sv_query", { ...settings, filePath });
  const args = {
    ...settings,
    sources: [{ filePath, expectedFileFingerprint: source.fileFingerprint }],
  };
  assert.equal((await call("sv_command", args, true)).outcome, "preview");
  await call("sv_command", args, false, "ACCESS_DENIED");
  assert.deepEqual(await dirs(), []);
});

test("MCP aligns stems with different origins, validates all guards before exporting and preserves source bytes offline", async (t) => {
  const { filePath, root, wav, call, settings, dirs } = await session(t);
  const source = await call("sv_query", { ...settings, filePath });
  assert.equal(source.frames, 4000);
  assert.equal(source.fft.size, 4096);
  assert.equal(source.peakDbfs, -12.041);
  assert.equal(JSON.stringify(source).includes(root), false);
  const second = path.join(root, "second.wav");
  await writeFile(second, wav);
  const first = { filePath, expectedFileFingerprint: source.fileFingerprint };
  const sources = [
    first,
    { ...first, filePath: second, fileStartSeconds: 0.125 },
  ];
  const args = { ...settings, sources };
  const preview = await call("sv_command", args, true);
  assert.equal(preview.wrote, false);
  assert.deepEqual(await dirs(), []);
  const changed = Buffer.from(wav);
  changed[100] = 1;
  await writeFile(second, changed);
  await call("sv_command", args, false, "AUDIO_FILE_CHANGED");
  assert.deepEqual(await dirs(), []);
  await writeFile(second, wav);
  const result = await call("sv_command", args);
  assert.equal(result.verified, true);
  assert.equal(result.undoRecords, 0);
  assert.equal(result.projectChanged, false);
  assert.equal(result.files.length, 2);
  for (let i = 0; i < 2; i++) {
    const clip = await readFile(
      path.join(root, result.outputFolder, result.files[i].name),
    );
    const start = 4044 - 2000 * i;
    assert.deepEqual(clip.subarray(44), wav.subarray(start, start + 8000));
  }
  assert.notEqual(
    (await call("sv_command", args)).outputFolder,
    result.outputFolder,
  );
  assert.deepEqual(await readFile(filePath), wav);
});

test("spectrum pages cover DC through Nyquist and can be pinned to one file", async (t) => {
  const { filePath, call, settings } = await session(t);
  const args = { ...settings, filePath };
  const summary = await call("sv_query", args);
  assert.equal(summary.spectrum, undefined);
  const pinned = { ...args, expectedFileFingerprint: summary.fileFingerprint };
  const { spectrum } = await call("sv_query", {
    ...pinned,
    spectrum: { limit: 256 },
  });
  assert.equal(spectrum.totalBins, 2049);
  assert.equal(spectrum.firstHz, 0);
  assert.equal(spectrum.stepHz, 8000 / 4096);
  assert.equal(spectrum.dbfs.length, 256);
  assert.equal(spectrum.nextOffset, 256);
  const last = await call("sv_query", {
    ...pinned,
    spectrum: { offset: spectrum.totalBins - 1 },
  });
  assert.equal(last.spectrum.dbfs.length, 1);
  assert.equal(last.spectrum.firstHz, 4000);
  assert.equal(last.spectrum.nextOffset, null);
  for (const page of [{ offset: spectrum.totalBins }, { limit: 257 }]) {
    await call(
      "sv_query",
      { ...pinned, spectrum: page },
      false,
      "INVALID_ARGUMENT",
    );
  }
});

test("WAV operations require rights, explicit paths and launch permission", async (t) => {
  const { filePath, call, settings, dirs } = await session(t, { maxWrites: 0 });
  await call(
    "sv_query",
    { ...settings, filePath, rightsConfirmed: false },
    false,
    "INVALID_ARGUMENT",
  );
  const x = await call("sv_query", { ...settings, filePath });
  const args = {
    ...settings,
    sources: [{ filePath, expectedFileFingerprint: x.fileFingerprint }],
  };
  await call(
    "sv_command",
    { ...args, rightsConfirmed: false },
    true,
    "INVALID_ARGUMENT",
  );
  await call(
    "sv_command",
    { ...args, outputFolder: "untrusted" },
    true,
    "INVALID_ARGUMENT",
  );
  assert.equal((await call("sv_command", args, true)).outcome, "preview");
  await call("sv_command", args, false, "ACCESS_DENIED");
  assert.deepEqual(await dirs(), []);
});
