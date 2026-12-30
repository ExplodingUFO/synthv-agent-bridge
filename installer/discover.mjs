import { accessSync, constants, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const directory = fileURLToPath(new URL("./clients/", import.meta.url));
const clients = readdirSync(directory)
  .filter((name) => name.endsWith(".json"))
  .sort()
  .map((name) => JSON.parse(readFileSync(path.join(directory, name), "utf8")));

// An inaccessible indicator is inconclusive. Other indicators may still match.
function exists(file, kind = "file") {
  try {
    const info = statSync(file, { throwIfNoEntry: false });
    if (kind === "directory") return info?.isDirectory() ?? false;
    if (!info?.isFile()) return false;
    if (kind === "executable") accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function discoverClients({
  env = process.env,
  platform = process.platform,
  home = (platform === "win32" ? env.USERPROFILE : env.HOME) || homedir(),
} = {}) {
  const windows = platform === "win32";
  const settings = {
    darwin: path.join(home, "Library", "Application Support"),
    linux: env.XDG_CONFIG_HOME || path.join(home, ".config"),
    win32: env.APPDATA || path.join(home, "AppData", "Roaming"),
  }[platform];
  const applications = [path.join(home, "Applications")];
  // Keep an injected environment independent of system-wide app bundles.
  if (platform === "darwin" && env === process.env && home === homedir()) {
    applications.push("/Applications");
  }
  const programs = [];
  if (windows) {
    const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    programs.push(path.join(local, "Programs"));
    if (env.ProgramFiles) programs.push(env.ProgramFiles);
  }

  const bins = (env.PATH || env.Path || "")
    .split(windows ? ";" : path.delimiter)
    .map((dir) => dir.replace(/^"(.*)"$/u, "$1"))
    .filter(path.isAbsolute);
  bins.push(path.join(home, ".local", "bin"));
  if (windows) bins.push(path.join(settings, "npm"));
  const suffixes = windows ? [".exe", ".cmd", ".bat", ".com"] : [""];

  function hasCommand(command) {
    return bins.some((dir) =>
      suffixes.some((suffix) =>
        exists(path.join(dir, command + suffix), windows ? "file" : "executable"),
      ),
    );
  }

  return clients.map((client) => {
    const { label, format, command, state, userSettings, macApp, windowsApp } = client;
    const override = client.configDirEnv && env[client.configDirEnv];
    const configPath = (name) =>
      override ? path.resolve(override, path.basename(name)) : path.resolve(home, name);
    const file = configPath(client.config);
    const detected =
      exists(file) ||
      (state && exists(configPath(state))) ||
      (settings && userSettings && exists(path.join(settings, userSettings))) ||
      (platform === "darwin" &&
        macApp &&
        applications.some((dir) => exists(path.join(dir, macApp), "directory"))) ||
      (windowsApp && programs.some((dir) => exists(path.join(dir, windowsApp)))) ||
      hasCommand(command);
    return { label, file, format, detected };
  });
}
