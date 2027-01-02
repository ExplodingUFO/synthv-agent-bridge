import { strict as assert } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { EXECUTOR_BUILD_ID } from "../src/build-info.js";

const interpreter = [
  process.env.SYNTHV_AGENT_LUA54,
  "lua5.4",
  "lua54",
  "lua",
].find((name) => name && spawnSync(name, ["-v"]).status === 0);

test(
  "public stdio workflow uses a real executor in a private simulated editor",
  { timeout: 30000 },
  async (t) => {
    if (!interpreter) return t.skip("Lua not installed");
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "sv-stdio-workflow-"),
    );
    const bridge = path.join(directory, "executor.lua");
    const source = await readFile("synthv/SynthVAgentBridge.lua", "utf8");
    await writeFile(
      bridge,
      source.replace("__SYNTHV_AGENT_EXECUTOR_BUILD_ID__", EXECUTOR_BUILD_ID),
    );
    const env = {
      SYNTHV_AGENT_BRIDGE_DIR: directory,
      SYNTHV_AGENT_BRIDGE_TIMEOUT_MS: "2500",
    };
    const child = spawn(
      interpreter,
      [path.resolve("scripts/mock-synthv-smoke.lua"), "serve"],
      {
        cwd: directory,
        env: { ...process.env, ...env, BRIDGE_SCRIPT: bridge },
        stdio: ["pipe", "pipe", "inherit"],
      },
    );
    const client = new Client({ name: "stdio-workflow", version: "1" });
    let undo = -1;
    let done = false;
    const stream = createInterface({ input: child.stdout });
    const ready = once(stream, "line");
    const timer = (async () => {
      for await (const value of stream) {
        undo = Number(value);
        await sleep(5);
        if (!done) child.stdin.write("poll\n");
      }
    })();
    t.after(async () => {
      done = true;
      child.stdin.end();
      await client.close();
      await timer;
      await rm(directory, { recursive: true, force: true });
    });
    await ready;
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ["dist/src/cli.js"],
        env,
        stderr: "pipe",
      }),
    );
    async function call(
      name: string,
      args: Record<string, unknown>,
      expectedError?: string,
    ) {
      const response = await client.callTool({ name, arguments: args });
      const body = (response.content as { text: string }[])[0]?.text;
      assert.ok(body);
      const payload = JSON.parse(body);
      assert.equal(payload.error?.code, expectedError, body.slice(0, 350));
      assert.equal(!!response.isError, expectedError !== undefined);
      return payload;
    }
    assert.equal((await call("sv_status", {})).coherence.writesAllowed, true);
    const host = await call("sv_status", { operation: "host" });
    assert.equal(host.coherence.writesAllowed, true);
    const capabilities = host.editCapabilities;
    await call(
      "sv_command",
      { action: "activate_note_retake", expectedEffect: "mustChange" },
      "UNSUPPORTED_HOST_CAPABILITY",
    );
    assert.ok(capabilities.languageOverrides.includes("english"));
    assert.equal(capabilities.groupVoice.loudness.maximum, 12);
    assert.equal(capabilities.vocalModeAxis.maximum, 150);
    assert.equal(capabilities.phonemeAttributes.strength.minimum, -1);
    assert.equal(capabilities.singerIdentityReadable, false);
    await call("sv_review", {});
    await call("sv_describe", { action: "set_track_mixer" });
    const mixer = { action: "get_track_mixer", args: { trackIndex: 1 } };
    const read = await call("sv_query", mixer);
    const command = {
      action: "set_track_mixer",
      args: { muted: true },
      contextId: read.contextId,
    };
    const preview = await call("sv_command", { ...command, preview: true });
    assert.equal(preview.outcome, "preview");
    assert.equal(preview.wouldChange, true);
    assert.equal(preview.undoRecords, 0);
    assert.equal((await call("sv_query", mixer)).muted, false);
    assert.equal(undo, 0);
    await call("sv_command", command, "CONTEXT_NOT_WRITE_CAPABLE");
    const write = await call("sv_query", {
      ...mixer,
      contextMode: "writeIntent",
    });
    await call(
      "sv_command",
      {
        ...command,
        contextId: write.contextId,
        args: { preview: true, muted: true },
      },
      "INVALID_ARGUMENT",
    );
    const tracks = await call("sv_query", { action: "list_tracks" });
    assert.equal(tracks.trackCount, 80);
    assert.equal(tracks.page.nextOffset, tracks.tracks.length);
    assert.ok(tracks.tracks.length > 0 && tracks.tracks.length < 80);
    for (let i = 0; i < 13; i++) {
      const count = await call("sv_query", {
        action: "list_tracks",
        fields: ["trackCount"],
      });
      assert.equal(count.trackCount, 80);
      assert.equal(count.tracks, undefined);
    }
    assert.equal(undo, 0);
    const updated = await call("sv_command", {
      ...command,
      contextId: write.contextId,
    });
    assert.equal(updated.outcome, "changed");
    assert.ok(updated.contextId);
    await call(
      "sv_command",
      { ...command, contextId: write.contextId, args: { muted: false } },
      "STALE_MIXER",
    );
    const current = await call("sv_command", {
      ...command,
      contextId: updated.contextId,
    });
    assert.equal(current.outcome, "alreadySatisfied");
    const check = await call("sv_query", mixer);
    assert.equal(check.muted, true);
    assert.equal(undo, 1);
    const noop = await call("sv_command", {
      ...command,
      contextId: check.contextId,
      preview: true,
    });
    assert.equal(noop.wouldChange, false);
    assert.equal(undo, 1);
    const ui = (action: string, args: Record<string, unknown> = {}) =>
      call("sv_ui", { action, args });
    await ui("get_selection");
    await ui("set_selection", {
      scope: "pianoRoll",
      operation: "clear",
      kind: "all",
    });
    await ui("get_editor_view", { view: "mainEditor" });
    await ui("set_editor_view", {
      view: "mainEditor",
      timeLeft: 100,
      timeRight: 1000,
      valueCenter: 64,
    });
    await ui("snap_position", { view: "mainEditor", position: 400000000 });
    await ui("convert_editor_coordinates", {
      view: "mainEditor",
      time: 352800000,
      value: 60,
    });
    const seek = await ui("playback", { operation: "seek", timeSeconds: 1.5 });
    assert.equal(seek.playheadSeconds, 1.5);
    assert.equal(
      (await ui("playback", { operation: "play" })).status,
      "playing",
    );
    assert.equal(
      (await ui("playback", { operation: "pause" })).playheadSeconds,
      1.5,
    );
    const clip = await ui("host_clipboard", {
      operation: "write",
      text: "测试",
    });
    assert.equal(clip.verified, true);
    assert.equal(clip.characterCount, 2);
    assert.equal(clip.byteCount, 6);
    const key = "synthv-agent-bridge.selection";
    const data = { key, objectType: "project" };
    const get = (args: Record<string, unknown>) =>
      call("sv_query", { action: "get_script_data", args });
    const meta = (args: Record<string, unknown>, error?: string) =>
      call("sv_command", { action: "script_data", args }, error);
    assert.equal((await get({ ...data, operation: "get" })).exists, false);
    await meta({ ...data, operation: "set", value: { selected: 12 } });
    assert.deepEqual((await get({ ...data, operation: "get" })).value, {
      selected: 12,
    });
    assert.deepEqual((await get({ objectType: "project" })).keys, [key]);
    await meta({ ...data, operation: "remove" });
    await meta(
      { ...data, operation: "set", value: "文".repeat(6000) },
      "METADATA_TOO_LARGE",
    );
    for (const reserved of ["synthv-agent-bridge.retakeIds", "other.private"]) {
      await meta(
        { ...data, operation: "remove", key: reserved },
        "INVALID_ARGUMENT",
      );
      await call(
        "sv_query",
        {
          action: "get_script_data",
          args: {
            ...data,
            operation: "get",
            key: reserved,
          },
        },
        "INVALID_ARGUMENT",
      );
    }
    assert.equal(undo, 3);
    const add = {
      action: "add_notes",
      args: {
        trackIndex: 1,
        notes: [
          { onset: 0, duration: 100, pitch: 60 },
          { onset: 120, duration: 100, pitch: 60, restBefore: true },
        ],
      },
    };
    const plan = await call("sv_command", { ...add, preview: true });
    assert.equal(plan.plannedChanges, 2);
    assert.equal(undo, 3);
    const inserted = await call("sv_command", add);
    assert.equal(inserted.changedCount, 2);
    assert.ok(inserted.groupIndex > 1);
    assert.equal(undo, 4);
    const insertedGroup = await call("sv_query", {
      action: "get_track_notes",
      args: { trackIndex: 1, groupIndex: inserted.groupIndex },
    });
    assert.equal(insertedGroup.groups[0].notes.length, 2);
    assert.equal(insertedGroup.groups[0].notes[1].onset, 120);
    const span = {
      trackIndex: 1,
      groupIndex: inserted.groupIndex,
      firstNote: 1,
      lastNote: 2,
    };
    const review = await call("sv_query", {
      action: "review_transcription",
      args: span,
    });
    assert.equal(review.gaps, 1);
    assert.equal(review.findings[0].gapBlicks, 20);
    const harmony = await call("sv_query", {
      action: "plan_harmony_part",
      args: { ...span, pitches: [63, 64], name: "Backing" },
    });
    assert.equal(harmony.addNotes.args.notes[1].restBefore, true);
    assert.doesNotMatch(
      JSON.stringify(harmony),
      /fingerprint|groupUuid|contextId/iu,
    );
    assert.equal(undo, 4);
    const destination = await call("sv_command", harmony.addTrack);
    const readGroup = (trackIndex: number, groupIndex: number) =>
      call("sv_query", {
        action: "get_track_notes",
        contextMode: "writeIntent",
        args: { trackIndex, groupIndex },
        dense: "never",
      });
    const main = (await readGroup(destination.trackIndex, 1)).groups[0];
    const part = { ...harmony.addNotes, contextId: main.contextId };
    assert.equal(
      (await call("sv_command", { ...part, preview: true })).plannedChanges,
      2,
    );
    assert.equal(undo, 5);
    const applied = await call("sv_command", part);
    assert.ok(applied.groupIndex > 1);
    const backing = (
      await readGroup(destination.trackIndex, applied.groupIndex)
    ).groups[0];
    assert.deepEqual(
      backing.notes.map((n: { pitch: number }) => n.pitch),
      [63, 64],
    );
    assert.equal(backing.notes[1].onset, 120);
    const sourceGroup = (await readGroup(1, inserted.groupIndex)).groups[0];
    assert.deepEqual(sourceGroup.notes, insertedGroup.groups[0].notes);
    await call(
      "sv_command",
      {
        ...part,
        contextId: (await readGroup(destination.trackIndex, 1)).groups[0]
          .contextId,
      },
      "PART_TARGET_CHANGED",
    );
    assert.equal(undo, 6);
    const columns = await call("sv_query", {
      action: "get_track_notes",
      args: { trackIndex: 1, groupIndex: inserted.groupIndex },
      noteFields: ["onset"],
      dense: "always",
    });
    assert.deepEqual([...columns.groups[0].notes.columns].sort(), [
      "noteIndex",
      "onset",
    ]);
    await call(
      "sv_query",
      {
        action: "get_track_notes",
        args: { trackIndex: 1, groupIndex: inserted.groupIndex },
        noteFields: ["notAColumn"],
      },
      "INVALID_ARGUMENT",
    );

    assert.equal(
      (await ui("host_clipboard", { operation: "read" })).text,
      "测试",
    );
    await ui("show_dialog", {
      kind: "input",
      title: "Mock",
      message: "Test",
      defaultText: "ok",
    });
  },
);
