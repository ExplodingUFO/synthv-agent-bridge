import { mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

if (process.platform === "darwin") {
  const cwd = fileURLToPath(new URL("../", import.meta.url));
  const tools = spawnSync("/usr/bin/xcode-select", ["-p"], { stdio: "ignore" });
  if (tools.status !== 0) {
    console.warn(
      "Command Line Tools unavailable. Silent render uses the desktop handoff.",
    );
  } else {
    mkdirSync(new URL("../dist/native/", import.meta.url), { recursive: true });
    const result = spawnSync(
      "/usr/bin/xcrun",
      [
        "clang",
        "-arch",
        "arm64",
        "-arch",
        "x86_64",
        "-O2",
        "-Wall",
        "-Wextra",
        "-fobjc-arc",
        "-framework",
        "Cocoa",
        "-framework",
        "ApplicationServices",
        "scripts/native/render-macos.m",
        "-o",
        "dist/native/render-macos",
      ],
      { cwd, stdio: "inherit" },
    );
    if (result.error) throw result.error;
    if (result.status !== 0)
      throw new Error("Failed to build the macOS render helper.");
  }
}
