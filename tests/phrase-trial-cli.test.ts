import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { linkSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as module from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

// Exercise the executable with its real plan schema. Intercept every runtime
// dependency before importing the CLI so even a preflight regression stays offline.
const harness = `
  import { registerHooks } from "node:module";
  globalThis.trial = await import(process.env.TRIAL_MODULE);
  const replacements = {
    "../dist/src/loop/phrase-trial.js":
      "export const { projectIdentity, checkedPayload, phraseTrialSchema, runPhraseTrial } = globalThis.trial;",
    "./stdio-client.mjs": \`
      export const parseToolPayload = value => value;
      export async function openClient() {
        console.log("opened");
        return { client: {
          async callTool({ name }) {
            if (name !== "sv_status") throw Error("unexpected call");
            return { isError: true, payload: {
              outcome: "failed", traceId: "tr_cli", wrote: null, undoRequired: null,
              retry: "check_receipt_then_query",
              recovery: { tool: "sv_status", arguments: { operation: "receipt", traceId: "tr_cli" } },
              error: { code: "BRIDGE_TIMEOUT", message: "sensitive host data" }
            } };
          },
          async close() { throw Error("secondary close failure"); }
        } };
      }
    \`,
    "../dist/src/audio/render.js": "export const withLease = (_, run) => run();",
    "../dist/src/config.js": "export const loadConfig = () => ({ paths: { lockFile: 'unused' } });"
  };
  registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === process.env.CLI_MODULE && !specifier.startsWith("node:")) {
        if (!Object.hasOwn(replacements, specifier)) throw Error("unexpected dependency");
        return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(replacements[specifier]) };
      }
      return next(specifier, context);
    }
  });
  await import(process.env.CLI_MODULE);
`;

test(
  "CLI validates before connecting and preserves the primary receipt on close failure",
  { skip: !("registerHooks" in module) },
  (t) => {
    const dir = mkdtempSync(join(tmpdir(), "phrase-cli-"));
    t.after(() => rmSync(dir, { recursive: true }));
    const originalProjectFile = join(dir, "original");
    const projectFile = join(dir, "experiment");
    const config = join(dir, "plan.json");
    const input = {
      originalProjectFile,
      projectFile,
      outputDirectory: dir,
      isolatedProjectConfirmed: true,
      startSeconds: 0,
      endSeconds: 1,
      trackIndex: 1,
      groupIndex: 1,
      firstNote: 1,
      lastNote: 1,
      suffix: "solo",
      rightsConfirmed: true,
      allowed: ["detune"],
      candidates: [1, 2].map((detune) => ({
        noteEdits: [{ noteIndex: 1, detune }],
      })),
    };
    const run = (...args: string[]) => {
      const source = import.meta.url.endsWith(".ts");
      const child = spawnSync(
        process.execPath,
        [
          // Node 26 warns about the loader used by tsx on stderr.
          ...(source
            ? ["--no-deprecation", "--import", import.meta.resolve("tsx")]
            : []),
          "--input-type=module",
          "-e",
          harness,
          "--",
          "--config",
          config,
          ...args,
        ],
        {
          cwd: dir,
          encoding: "utf8",
          timeout: 15000,
          env: {
            HOME: dir,
            TMPDIR: dir,
            TSX_DISABLE_CACHE: "1",
            NODE_DISABLE_COMPILE_CACHE: "1",
            CLI_MODULE: pathToFileURL(resolve("scripts/try-phrase.mjs")).href,
            TRIAL_MODULE: new URL(
              "../src/loop/phrase-trial." + (source ? "ts" : "js"),
              import.meta.url,
            ).href,
          },
        },
      );
      assert.ifError(child.error);
      return child;
    };
    writeFileSync(originalProjectFile, "", { flag: "wx" });
    linkSync(originalProjectFile, projectFile);
    writeFileSync(config, JSON.stringify(input));
    const alias = run("--trial");
    assert.equal(alias.status, 1);
    assert.match(alias.stderr, /distinct files/);
    assert.equal(alias.stdout, "");
    rmSync(projectFile);
    writeFileSync(projectFile, "", { flag: "wx" });
    writeFileSync(config, JSON.stringify({ ...input, commit: true }));
    const invalid = run("--trial");
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /Invalid configuration/);
    assert.equal(invalid.stdout, "");
    writeFileSync(config, JSON.stringify(input));
    const original = run("--original");
    assert.equal(original.status, 0, original.stderr);
    assert.equal(JSON.parse(original.stdout).projectWrites, 0);
    const failed = run("--trial");
    assert.equal(failed.status, 1);
    assert.equal(failed.stdout.trim(), "opened");
    const report = JSON.parse(failed.stderr);
    assert.equal(report.recovery.arguments.traceId, "tr_cli");
    assert.equal(report.undoRequired, null);
    assert.equal(report.wrote, null);
    assert.doesNotMatch(failed.stderr, /sensitive|secondary/);
  },
);
