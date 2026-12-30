import assert from "node:assert/strict";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { updateClients } from "../installer/client-files.mjs";
import { editProfile, server } from "../installer/profile-edits.mjs";

const read = (file) => readFileSync(file, "utf8");
const entry = {
  command: String.raw`C:\Folder with spaces\bin\node.exe`,
  args: ["a # b/cli.js"],
  env: { SYNTHV_AGENT_BRIDGE_DIR: "/tmp/bridge state" },
};

function fixture(t, format = "json", text) {
  const root = mkdtempSync(path.join(tmpdir(), "user profiles "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "client", "profile." + format);
  mkdirSync(path.dirname(file));
  if (text !== undefined) writeFileSync(file, text);
  const clients = [{ label: "Client", format, file, detected: true }];
  const run = (action = "connect") => updateClients({ root, clients, action, entry });
  return { root, file, clients, run };
}

for (const [format, original] of [
  [
    "json",
    '\uFEFF{\r\n  // keep credential\r\n  "long": 90071992547409931234, "mcpServers": {"other":{"url":"https://host/"},},\r\n}\r\n',
  ],
  [
    "toml",
    '[projects."/repo/synthv-agent-bridge"]\r\ntrust_level = "trusted"\r\n[mcp_servers.other]\r\ncommand = "local"\r\n',
  ],
]) {
  test(format + " preserves settings, saves private backups and restores exact bytes", (t) => {
    const { root, file, clients, run } = fixture(t, format, original);
    assert.equal(run("status").reports[0].status, "available");
    assert.equal(read(file), original);
    assert.deepEqual(readdirSync(root), ["client"]);
    const result = run().reports[0];
    assert.equal(result.status, "added");
    const backup = path.join(root, "backups", result.backup);
    assert.equal(read(backup), original);
    if (process.platform !== "win32") assert.equal(statSync(backup).mode & 0o777, 0o600);
    assert.ok(read(file).includes(JSON.stringify(entry.command)));
    for (const part of format === "json"
      ? ["// keep credential", "90071992547409931234"]
      : ["trust_level", "mcp_servers.other"]) {
      assert.ok(read(file).includes(part));
      assert.ok(!read(path.join(root, "clients.json")).includes(part));
    }
    assert.equal(run().reports[0].status, "connected");
    assert.equal(readdirSync(path.join(root, "backups")).length, 1);
    clients[0].detected = false;
    assert.equal(run("disconnect").reports[0].status, "removed");
    assert.equal(read(file), original);
    assert.deepEqual(run("disconnect").reports, []);
  });
  test(format + " removes only the managed entry after other settings change", (t) => {
    const { file, run } = fixture(t, format);
    run();
    const newText =
      format === "json"
        ? read(file).replace('"mcpServers": {', '"mcpServers": {"later":{"command":"ok"},')
        : read(file) + '\n[mcp_servers.later]\ncommand = "ok"\n';
    writeFileSync(file, newText);
    assert.equal(run("disconnect").reports[0].status, "removed");
    assert.ok(!read(file).includes(server));
    assert.ok(read(file).includes("later"));
    if (format === "json") assert.equal(JSON.parse(read(file)).mcpServers.later.command, "ok");
  });
  test(format + " preserves a customized entry and keeps the runtime available", (t) => {
    const { file, run } = fixture(t, format);
    run();
    const edit = read(file).replace("node.exe", "my-node.exe");
    writeFileSync(file, edit);
    assert.equal(run().reports[0].status, "preserved");
    assert.equal(run("uninstall").blocked, true);
    assert.equal(read(file), edit);
  });
  test(format + " never assumes ownership of an existing identical entry", (t) => {
    const original = editProfile(format, "", entry).text;
    const { file, root, run } = fixture(t, format, original);
    assert.equal(run().reports[0].status, "unmanaged");
    assert.equal(run("uninstall").blocked, true);
    assert.equal(read(file), original);
    assert.ok(!existsSync(path.join(root, "clients.json")));
  });
}

test("new files are removable, malformed and duplicate entries remain private", (t) => {
  const { root, file, run } = fixture(t);
  run();
  run("disconnect");
  assert.equal(existsSync(file), false);
  for (const text of [
    '{"password":"private"',
    '{"mcpServers":{},"mcpServers":{}}',
    '{"mcpServers":1}',
    "[]",
  ]) {
    writeFileSync(file, text);
    const result = run();
    assert.equal(result.reports[0].status, "skipped");
    assert.doesNotMatch(JSON.stringify(result), /private/);
    assert.equal(read(file), text);
  }
  const elsewhere = path.join(root, "user-data");
  linkSync(file, elsewhere);
  assert.equal(run().reports[0].status, "skipped");
  if (process.platform !== "win32") {
    rmSync(file);
    symlinkSync(elsewhere, file);
    assert.equal(run().reports[0].status, "skipped");
  }
});

test("ambiguous TOML and user-defined tables are left alone", () => {
  for (const text of [
    '[mcp_servers."synthv-agent-bridge"]\ncommand = "custom"',
    '[mcp_servers]\n"synthv-agent-bridge".command = "custom"',
    'mcp_servers.synthv-agent-bridge.command = "custom"',
    "mcp_servers = { other = {} }",
    '[mcp_servers.synthv-agent-bridge.env]\nKEY = "value"',
    "[not-closed",
  ])
    assert.equal(editProfile("toml", text, entry).status, "preserved");
});

test("damaged backups prevent restoration and never overwrite the current profile", (t) => {
  const { file, root, run } = fixture(t, "json", '{"account":"keep"}');
  const { backup } = run().reports[0];
  const configured = read(file);
  writeFileSync(path.join(root, "backups", backup), "modified");
  assert.equal(run("uninstall").blocked, true);
  assert.equal(read(file), configured);
});
