import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { phraseConfirmations } from "../src/loop/phrase-confirmation.js";

test("a separate offline process can consume only its experiment's signed choice", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "phrase-proof-"));
  t.after(() => rmSync(root, { recursive: true }));
  const directory = join(root, "private");
  const store = phraseConfirmations("experiment", directory);
  const choice = "3".repeat(64);
  await store.clear();
  await store.issue([choice, "4".repeat(64)]);
  const source = import.meta.url.endsWith(".ts");
  const url = new URL(
    "../src/loop/phrase-confirmation." + (source ? "ts" : "js"),
    import.meta.url,
  );
  const child = spawnSync(
    process.execPath,
    [
      ...(source ? ["--import", import.meta.resolve("tsx")] : []),
      "--input-type=module",
      "-e",
      `
      const {phraseConfirmations} = await import(process.argv[1]);
      const directory = process.argv[2];
      const choice = process.argv[3];
      for (const id of ["other", "experiment", "experiment"]) {
        console.log(await phraseConfirmations(id, directory).consume(choice));
      }
    `,
      url.href,
      directory,
      choice,
    ],
    { encoding: "utf8", cwd: root, timeout: 10000 },
  );
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(child.stdout.trim().split(/\s+/u), [
    "false",
    "true",
    "false",
  ]);
  assert.equal(await store.consume("4".repeat(64)), false);
});
