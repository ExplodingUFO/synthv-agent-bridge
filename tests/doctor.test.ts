import { heartbeatAge, statusTimeout, SERVER_VERSION } from "../src/config.js";
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

import {
  SERVER_BUILD_FINGERPRINT,
  SERVER_CAPABILITY_FINGERPRINT,
} from "../src/build-info.js";

const componentBuildIdentity = await import(
  new URL("../../scripts/component-build-identity.mjs", import.meta.url).href,
);

type DoctorCheck = {
  readonly name: string;
  readonly status: "ok" | "warning" | "error";
};

function runDoctor(
  ipcDirectory: string,
  target?: string,
  host: "core" | "profiles" | "all" = "core",
  extraArguments: readonly string[] = [],
  env: NodeJS.ProcessEnv = {},
): {
  readonly status: number | null;
  readonly checks: DoctorCheck[];
} {
  const result = spawnSync(
    process.execPath,
    [
      path.resolve("scripts", "doctor.mjs"),
      "--json",
      "--host",
      host,
      ...(target === undefined ? [] : ["--target", target]),
      ...extraArguments,
    ],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      env: {
        ...process.env,
        ...env,
        SYNTHV_AGENT_BRIDGE_DIR: ipcDirectory,
      },
    },
  );
  assert.equal(result.error, undefined);
  assert.notEqual(result.stdout, "");
  const parsed = JSON.parse(result.stdout) as { checks: DoctorCheck[] };
  return { status: result.status, checks: parsed.checks };
}

function check(
  checks: readonly DoctorCheck[],
  name: string,
): DoctorCheck {
  const result = checks.find((candidate) => candidate.name === name);
  assert.ok(result, `missing doctor check ${name}`);
  return result;
}

test("Doctor and the IPC client share the configured heartbeat boundary", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sv-heartbeat-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { SYNTHV_AGENT_BRIDGE_STATUS_STALE_MS: "2000" };
  const limit = statusTimeout(env);
  const now = Date.now();
  const clock = t.mock.method(Date, "now", () => now);
  for (const age of [1999, 2000, 2001]) {
    assert.equal(heartbeatAge(now - age, limit).fresh, age <= 2000);
  }
  clock.mock.restore();
  await writeFile(path.join(dir, "synthv-agent-bridge.status.json"), JSON.stringify({
    state: "running", updatedAtEpochMs: now - 3000, bridgeVersion: "fixture",
  }));
  const result = runDoctor(dir, undefined, "core", [], env);
  assert.equal(check(result.checks, "bridge-heartbeat").status, "warning");
  const invalid = runDoctor(dir, undefined, "core", [], { SYNTHV_AGENT_BRIDGE_STATUS_STALE_MS: "-1" });
  assert.equal(check(invalid.checks, "bridge-config").status, "error");
});

test("doctor accepts a fresh MCP capability fingerprint", async () => {
  const ipcDirectory = await mkdtemp(
    path.join(os.tmpdir(), "synthv-doctor-current-"),
  );
  try {
    await writeFile(
      path.join(
        ipcDirectory,
        `synthv-agent-bridge.sidebar.client-${SERVER_VERSION}.txt`,
      ),
      [
        "synthv-agent-bridge-sidebar-client-status-v1",
        "state=running",
        `version=${SERVER_VERSION}`,
        `buildFingerprint=${SERVER_BUILD_FINGERPRINT}`,
        `capabilityFingerprint=${SERVER_CAPABILITY_FINGERPRINT}`,
        `updatedAtEpochMs=${Date.now()}`,
        `ipcDirectory=${ipcDirectory}`,
        "",
      ].join("\n"),
      "utf8",
    );

    const result = runDoctor(ipcDirectory);
    assert.equal(result.status, 0);
    assert.equal(check(result.checks, "mcp-build").status, "ok");
    assert.equal(check(result.checks, "mcp-capabilities").status, "ok");
    assert.equal(
      result.checks.some((candidate) => candidate.name.includes("project-config")),
      false,
    );
  } finally {
    await rm(ipcDirectory, { recursive: true, force: true });
  }
});

// Profiles are routinely emptied in a working tree to stop a client from
// auto-launching a stale build. That local state once made this test look like
// a real regression (docs/issue-8-fix-and-verification-2026-08-11.zh-CN.md), so
// locally modified profiles are reported and skipped instead of asserted. CI
// checks out clean, so nothing is skipped there.
function locallyModifiedPaths(): ReadonlySet<string> {
  const result = spawnSync("git", ["diff", "--name-only", "HEAD"], {
    cwd: process.cwd(),
    encoding: "utf8",
  });
  if (result.status !== 0 || typeof result.stdout !== "string") {
    return new Set();
  }
  return new Set(
    result.stdout
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line !== ""),
  );
}

test("doctor discovers and validates every committed project profile", async () => {
  const ipcDirectory = await mkdtemp(
    path.join(os.tmpdir(), "synthv-doctor-host-profiles-"),
  );
  try {
    const result = runDoctor(ipcDirectory, undefined, "all");
    const profiles = result.checks.filter((candidate) =>
      candidate.name.startsWith("project-profile:"),
    );
    assert.ok(
      profiles.length > 0,
      "doctor discovered no project profiles at all",
    );

    const modified = locallyModifiedPaths();
    let asserted = 0;
    for (const profile of profiles) {
      const profilePath = profile.name.slice("project-profile:".length);
      if (modified.has(profilePath)) {
        console.log(`skipping locally modified profile ${profilePath}`);
        continue;
      }
      assert.equal(
        profile.status,
        "ok",
        `${profile.name} does not launch the canonical entry point`,
      );
      asserted += 1;
    }
    assert.ok(
      asserted > 0 || modified.size > 0,
      "no project profile could be validated",
    );
  } finally {
    await rm(ipcDirectory, { recursive: true, force: true });
  }
});

test("doctor keeps project profiles out of the default core run", async () => {
  const ipcDirectory = await mkdtemp(
    path.join(os.tmpdir(), "synthv-doctor-core-only-"),
  );
  try {
    const result = runDoctor(ipcDirectory);
    assert.equal(
      result.checks.some((candidate) =>
        candidate.name.startsWith("project-profile:"),
      ),
      false,
    );
  } finally {
    await rm(ipcDirectory, { recursive: true, force: true });
  }
});

test("doctor rejects a fresh MCP process from a different build", async () => {
  const ipcDirectory = await mkdtemp(
    path.join(os.tmpdir(), "synthv-doctor-stale-"),
  );
  try {
    await writeFile(
      path.join(
        ipcDirectory,
        `synthv-agent-bridge.sidebar.client-${SERVER_VERSION}.txt`,
      ),
      [
        "synthv-agent-bridge-sidebar-client-status-v1",
        "state=running",
        `version=${SERVER_VERSION}`,
        "buildFingerprint=stale-build",
        "capabilityFingerprint=stale-build",
        `updatedAtEpochMs=${Date.now()}`,
        `ipcDirectory=${ipcDirectory}`,
        "",
      ].join("\n"),
      "utf8",
    );

    const result = runDoctor(ipcDirectory);
    assert.equal(result.status, 1);
    assert.equal(check(result.checks, "mcp-capabilities").status, "error");
  } finally {
    await rm(ipcDirectory, { recursive: true, force: true });
  }
});

test(
  "doctor accepts installed scripts prepared with component build identities",
  async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "synthv-doctor-installed-"),
    );
    try {
      const target = path.join(directory, "scripts");
      const installedDirectory = path.join(target, "SynthV Agent Bridge");
      await mkdir(installedDirectory, { recursive: true });
      const identity =
        await componentBuildIdentity.readComponentBuildIdentity(process.cwd());
      await Promise.all([
        copyFile("synthv/StopSynthVAgentBridge.lua", path.join(installedDirectory, "StopSynthVAgentBridge.lua")),
        writeFile(
          path.join(installedDirectory, "SynthVAgentBridge.lua"),
          identity.prepareExecutorSource(),
          "utf8",
        ),
        writeFile(
          path.join(installedDirectory, "SynthVAgentSidebar.lua"),
          identity.prepareSidebarSource(),
          "utf8",
        ),
      ]);

      const result = runDoctor(directory, target);
      assert.equal(result.status, 0);
      assert.equal(check(result.checks, "installed-scripts").status, "ok");
      assert.equal(check(result.checks, "optional-sidebar").status, "ok");
      await rm(path.join(installedDirectory, "StopSynthVAgentBridge.lua"));
      assert.equal(check(runDoctor(directory, target).checks, "installed-scripts").status, "error");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

const gitAvailable = spawnSync("git", ["--version"]).status === 0;

function gitIn(cwd: string, ...args: string[]): void {
  const result = spawnSync(
    "git",
    [
      "-c", "user.name=Doctor Test",
      "-c", "user.email=doctor-test@example.invalid",
      "-c", "commit.gpgsign=false",
      ...args,
    ],
    { cwd, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
}

// A local repository standing in for the release remote, tagged with versions.
async function releaseSource(directory: string, tags: readonly string[]): Promise<string> {
  const source = path.join(directory, "releases");
  await mkdir(source, { recursive: true });
  gitIn(source, "init", "-b", "main");
  await writeFile(path.join(source, "README.md"), "releases\n", "utf8");
  gitIn(source, "add", ".");
  gitIn(source, "commit", "-m", "release");
  for (const tag of tags) {
    gitIn(source, "tag", tag);
  }
  return source;
}

async function packageVersion(): Promise<[number, number, number]> {
  const manifest = JSON.parse(await readFile("package.json", "utf8")) as { version: string };
  const [major = 0, minor = 0, patch = 0] = manifest.version.split(".").map(Number);
  return [major, minor, patch];
}

test("doctor stays offline and skips the update check by default", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "synthv-doctor-offline-"));
  try {
    const result = runDoctor(directory);
    assert.equal(
      result.checks.some((candidate) => candidate.name === "update-check"),
      false,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("doctor --check-updates reports a newer release tag", { skip: !gitAvailable }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "synthv-doctor-update-"));
  try {
    const [major, minor, patch] = await packageVersion();
    const source = await releaseSource(directory, [
      `v${major}.${minor}.${patch}`,
      `v${major}.${minor + 1}.0`,
      "not-a-release",
    ]);
    const result = runDoctor(directory, undefined, "core", ["--check-updates", "--update-source", source]);
    const update = check(result.checks, "update-check") as DoctorCheck & {
      readonly details?: { readonly latest?: string };
    };
    assert.equal(update.status, "warning");
    assert.equal(update.details?.latest, `v${major}.${minor + 1}.0`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("doctor --check-updates accepts the current release", { skip: !gitAvailable }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "synthv-doctor-current-release-"));
  try {
    const [major, minor, patch] = await packageVersion();
    const source = await releaseSource(directory, [`v${major}.${minor}.${patch}`]);
    const result = runDoctor(directory, undefined, "core", ["--check-updates", "--update-source", source]);
    assert.equal(check(result.checks, "update-check").status, "ok");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("doctor --check-updates warns instead of failing when the source is unreachable", { skip: !gitAvailable }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "synthv-doctor-unreachable-"));
  try {
    const result = runDoctor(directory, undefined, "core", [
      "--check-updates",
      "--update-source",
      path.join(directory, "missing-repository"),
    ]);
    assert.equal(check(result.checks, "update-check").status, "warning");
    assert.equal(
      result.checks.some(
        (candidate) => candidate.name === "update-check" && candidate.status === "error",
      ),
      false,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("profile discovery is confined to project dot directories and checks the actual launch", async (t) => {
  const { discoverProjectProfiles } = await import(
    new URL("../../scripts/project-profiles.mjs", import.meta.url).href
  );
  const root = await mkdtemp(path.join(os.tmpdir(), "doctor-profiles-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const name = "synthv-agent-bridge";
  const json = (args: string[]) => JSON.stringify({ mcpServers: { [name]: { command: "node", args } } });
  const entry = "dist/src/cli.js";
  const header = `[mcp_servers."${name}"]`;
  const files = {
    ".mcp.json": json([entry]),
    "ordinary/mcp.json": json([entry]),
    ".git/mcp.json": json([entry]),
    ".nested/inner/mcp.json": json([entry]),
    ".large/mcp.json": " ".repeat(1024 * 1024) + json([entry]),
    ".invalid/mcp.json": json(["wrong.js", entry]),
    ".other/config.toml": `${header}\ncommand="node"\n[other]\nargs=["${entry}"]`,
    ".comment/config.toml": `# ${header}\n[other]\ncommand="node"\nargs=["${entry}"]`,
    ".command/config.toml": `${header}\ncommand="other"\nargs=["${entry}"]`,
    ".args/config.toml": `${header}\ncommand="node"\nargs=["other.js", "${entry}"]`,
    ".valid/config.toml": `${header} # target\ncommand = 'node'\nargs = [\n"${entry}", # entry\n]\n`,
  };
  for (const [id, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, id)), { recursive: true });
    await writeFile(path.join(root, id), content);
  }
  const profiles = await discoverProjectProfiles(root, name);
  assert.deepEqual(profiles.map(({ id }: {id: string}) => id),
    [".args/config.toml", ".command/config.toml", ".comment/config.toml", ".invalid/mcp.json",
      ".large/mcp.json", ".mcp.json", ".other/config.toml", ".valid/config.toml"]);
  for (const { id, launches } of profiles) {
    assert.equal(launches, id === ".mcp.json" || id === ".valid/config.toml", id);
  }
});

test("Doctor rejects newer but incoherent or unreadable build metadata", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "doctor-build-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const dir of ["scripts", "synthv", "dist/src"]) await mkdir(path.join(root, dir), { recursive: true });
  for (const file of ["package.json", "tsconfig.json", "scripts/doctor.mjs",
    "scripts/component-build-identity.mjs", "scripts/project-profiles.mjs",
    "synthv/SynthVAgentBridge.lua", "synthv/SynthVAgentSidebar.lua"]) {
    await copyFile(file, path.join(root, file));
  }
  const identity = await componentBuildIdentity.readComponentBuildIdentity(root);
  for (const source of [
    `export const EXECUTOR_BUILD_ID = "wrong", SIDEBAR_BUILD_ID = "${identity.sidebarBuildId}",
      SERVER_BUILD_FINGERPRINT = "build", SERVER_CAPABILITY_FINGERPRINT = "cap",
      BUILD_IDENTITY = {version:"${identity.version}"};`,
    "invalid js",
  ]) {
    await writeFile(path.join(root, "dist/src/build-info.js"), source);
    const result = spawnSync(process.execPath, [path.join(root, "scripts/doctor.mjs"), "--json"],
      { encoding: "utf8", env: { ...process.env, SYNTHV_AGENT_BRIDGE_DIR: root } });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(check(JSON.parse(result.stdout).checks, "mcp-build").status, "error");
  }
});

test("Stop script skips missing environment variables when choosing the Bridge directory", () => {
  const executable = [process.env.SYNTHV_AGENT_LUA54, "lua5.4", "lua54", "lua"]
    .find((candidate) => candidate && spawnSync(candidate, ["-v"]).status === 0);
  assert.ok(executable);
  const result = spawnSync(executable, ["-"], {
    input: `
      local env = {}
      os.getenv = function(key) return env[key] end
      local file
      io.open = function(name) file = name; return {write=function() end, close=function() end} end
      SV = { showMessageBox=function() end, finish=function() end }
      local function check(separator, vars, expected)
        env = vars
        package.config = separator
        dofile("synthv/StopSynthVAgentBridge.lua")
        main()
        assert(file == expected .. separator .. "synthv-agent-bridge.stop", file)
      end
      check("/", {}, "/tmp")
      check("/", {TMPDIR="", TMP="/tmp/其他 目录/"}, "/tmp/其他 目录")
      check("/", {SYNTHV_AGENT_BRIDGE_DIR="/own/"}, "/own")
      check(string.char(92), {TMP="temporary"}, "temporary")
    `,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
});
