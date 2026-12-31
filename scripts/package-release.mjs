#!/usr/bin/env node
// Build offline distributions from a clean npm build. Packaging is independent
// of user setup, which never downloads a runtime or invokes a package manager.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  BUILD_IDENTITY,
  SERVER_BUILD_FINGERPRINT,
} from "../dist/src/build-info.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const manifest = JSON.parse(
  readFileSync(path.join(root, "package.json"), "utf8"),
);
const { version, checksums } = JSON.parse(
  readFileSync(new URL("node-runtime.json", import.meta.url), "utf8"),
);
const { values } = parseArgs({
  options: {
    platform: { type: "string", default: process.platform },
    arch: { type: "string", multiple: true },
    output: { type: "string", default: "output/release" },
    cache: { type: "string" },
  },
});
const platforms = new Map([
  ["win32", { name: "windows", launcher: "Setup.cmd", extension: "zip" }],
  ["darwin", { name: "macos", launcher: "Setup.command", extension: "zip" }],
  ["linux", { name: "linux", launcher: "Setup.sh", extension: "tar.gz" }],
]);
const platform = platforms.get(values.platform);
if (!platform) throw new Error("Select win32, darwin or linux.");
const architectures = new Set(values.arch ?? ["x64", "arm64"]);
if (manifest.version !== BUILD_IDENTITY.version)
  throw new Error("Rebuild before packaging.");
if (
  process.env.GITHUB_SHA &&
  BUILD_IDENTITY.gitCommit !== process.env.GITHUB_SHA
) {
  throw new Error("Rebuild at the checked out revision before packaging.");
}
if (
  process.env.GITHUB_REF_TYPE === "tag" &&
  process.env.GITHUB_REF_NAME !== "v" + manifest.version
) {
  throw new Error("Tag and package versions differ.");
}

const output = path.resolve(values.output);
const scratch = mkdtempSync(path.join(os.tmpdir(), "bridge-package-"));
const app = path.join(scratch, manifest.name);
const tar =
  process.platform === "win32"
    ? path.join(process.env.SystemRoot, "System32", "tar.exe")
    : "tar";
const sha256 = (file) =>
  createHash("sha256").update(readFileSync(file)).digest("hex");
function copy(file, target = file) {
  const destination = path.join(app, target);
  mkdirSync(path.dirname(destination), { recursive: true });
  copyFileSync(path.join(root, file), destination);
}

function prepareApp() {
  copy("package.json");
  copy("package-lock.json");
  // Use the locked production dependency tree. No development tools or bin links.
  execFileSync(
    "npm",
    [
      "ci",
      "--omit=dev",
      "--ignore-scripts",
      "--no-bin-links",
      "--no-audit",
      "--no-fund",
    ],
    {
      cwd: app,
      stdio: "inherit",
      shell: process.platform === "win32",
    },
  );
  rmSync(path.join(app, "package-lock.json"));
  rmSync(path.join(app, "node_modules", ".package-lock.json"), { force: true });
  for (const file of [
    "LICENSE",
    "README.md",
    "README_CN.md",
    "CHANGELOG.md",
    "SECURITY.md",
    "tsconfig.json",
    "docs/tune.example.json",
    "docs/phrase.example.json",
    "docs/actions.md",
    "docs/actions_cn.md",
    "synthv/SynthVAgentBridge.lua",
    "synthv/StopSynthVAgentBridge.lua",
    "synthv/SynthVAgentSidebar.lua",
    "scripts/setup.mjs",
    "scripts/install-synthv-bridge.mjs",
    "scripts/component-build-identity.mjs",
    "scripts/doctor.mjs",
    "scripts/project-profiles.mjs",
    "scripts/stdio-client.mjs",
    "scripts/tune-vocal.mjs",
    "scripts/try-phrase.mjs",
  ]) {
    copy(file);
  }
  copy(
    values.platform === "win32" ? "Setup.cmd" : "Setup.command",
    platform.launcher,
  );
  if (values.platform === "win32") {
    copy("scripts/native/render-windows.ps1");
    copy("scripts/native/project-windows.ps1");
    const launcher = path.join(app, platform.launcher);
    writeFileSync(
      launcher,
      readFileSync(launcher, "utf8").replace(/\r?\n/g, "\r\n"),
    );
  } else {
    chmodSync(path.join(app, platform.launcher), 0o755);
  }
  if (values.platform === "linux") copy("scripts/native/project-linux.py");
  if (values.platform === "darwin") {
    copyUniversalHelper("dist/native/render-macos");
    copyUniversalHelper("dist/native/project-macos");
  }
  cpSync(path.join(root, "dist/src"), path.join(app, "dist/src"), {
    recursive: true,
    filter: (file) => statSync(file).isDirectory() || file.endsWith(".js"),
  });
}

function copyUniversalHelper(helper) {
  const slices = execFileSync("lipo", ["-archs", path.join(root, helper)], {
    encoding: "utf8",
  })
    .trim()
    .split(/\s+/);
  for (const arch of architectures) {
    if (!slices.includes(arch === "x64" ? "x86_64" : arch)) {
      throw new Error(`Missing ${helper} architecture ${arch}`);
    }
  }
  copy(helper);
  chmodSync(path.join(app, helper), 0o755);
}

function addRuntime(arch) {
  const windows = values.platform === "win32";
  const key = (windows ? "win" : values.platform) + "-" + arch;
  if (!Object.hasOwn(checksums, key))
    throw new Error("Unsupported runtime " + key);
  const directory = "node-v" + version + "-" + key;
  const filename = directory + (windows ? ".zip" : ".tar.xz");
  const archive = path.resolve(values.cache || scratch, filename);
  if (!existsSync(archive)) {
    mkdirSync(path.dirname(archive), { recursive: true });
    execFileSync(
      "curl",
      [
        "-fsSL",
        "--retry",
        "3",
        "--max-time",
        "180",
        "https://nodejs.org/dist/v" + version + "/" + filename,
        "-o",
        archive,
      ],
      { stdio: "inherit" },
    );
  }
  if (sha256(archive) !== checksums[key])
    throw new Error("Node.js checksum mismatch for " + filename);
  const executable = windows ? "node.exe" : "bin/node";
  execFileSync(tar, [
    "-xf",
    archive,
    "-C",
    scratch,
    directory + "/" + executable,
    directory + "/LICENSE",
  ]);
  const runtime = path.join(app, "runtime");
  mkdirSync(runtime, { recursive: true });
  const command = path.join(runtime, path.basename(executable));
  renameSync(path.join(scratch, directory, executable), command);
  if (!windows) chmodSync(command, 0o755);
  copyFileSync(
    path.join(scratch, directory, "LICENSE"),
    path.join(runtime, "LICENSE"),
  );
  const { name, type, license, repository, dependencies, scripts } = manifest;
  const portable = {
    name,
    version: manifest.version,
    private: true,
    type,
    license,
    repository,
    dependencies,
    scripts: {
      setup: scripts.setup,
      start: scripts.start,
      tune: scripts.tune,
      "try-phrase": scripts["try-phrase"],
      doctor: scripts.doctor,
    },
    bundledRuntime: {
      platform: values.platform,
      arch,
      version,
      buildFingerprint: SERVER_BUILD_FINGERPRINT,
    },
  };
  writeFileSync(
    path.join(app, "package.json"),
    JSON.stringify(portable, null, 2) + "\n",
  );
}

try {
  mkdirSync(output, { recursive: true });
  prepareApp();
  for (const arch of architectures) {
    addRuntime(arch);
    const filename = `${manifest.name}-${manifest.version}-${platform.name}-${arch}.${platform.extension}`;
    const archive = path.join(output, filename);
    const flags = platform.extension === "zip" ? "-acf" : "-czf";
    const metadata =
      process.platform === "darwin"
        ? [
            "--no-xattrs",
            "--no-acls",
            "--no-fflags",
            "--no-mac-metadata",
            "--uid",
            "0",
            "--gid",
            "0",
            "--uname",
            "root",
            "--gname",
            "root",
          ]
        : [];
    execFileSync(
      tar,
      [flags, archive, ...metadata, "-C", scratch, manifest.name],
      {
        env: { ...process.env, COPYFILE_DISABLE: "1" },
        stdio: "inherit",
      },
    );
    const checksum = sha256(archive) + "  " + filename;
    writeFileSync(archive + ".sha256", checksum + "\n");
    console.log(checksum);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
