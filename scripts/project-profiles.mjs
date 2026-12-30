import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import path from "node:path";

const ENTRY = "dist/src/cli.js";
const MAX_PROFILE_BYTES = 1024 * 1024;

// Only interpret the launch fields in the named table. Literal strings, comments
// and other tables must not contribute a command or an argument.
function tomlLaunch(text, serverName) {
  const fields = new Map();
  let selected = false;
  let found = false;
  const lines = text.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim();
    if (!line || line.startsWith("#")) continue;
    // Do not interpret a multiline string's contents as table declarations.
    if (/=\s*(?:"""|''')/u.test(line)) return false;
    if (line.startsWith("[")) {
      const header = /^\[\s*(?:mcp_servers|mcpServers|servers)\s*\.\s*(["']?)([\w-]+)\1\s*\]\s*(?:#.*)?$/u.exec(line);
      selected = header?.[2] === serverName;
      if (selected && found) return false;
      found ||= selected;
      continue;
    }
    if (!selected) continue;
    const match = /^(["']?)(command|args)\1\s*=\s*(.*)$/u.exec(line);
    if (!match) continue;
    const [, , key, raw] = match;
    if (fields.has(key)) return false;
    let value = raw.split("#", 1)[0].trim();
    if (key === "args" && value.startsWith("[")) {
      const parts = [value];
      while (!parts.at(-1).includes("]") && index + 1 < lines.length) {
        parts.push(lines[++index].split("#", 1)[0].trim());
      }
      value = parts.join(" ");
    }
    fields.set(key, value);
  }
  const command = /^(["'])([^"']+)\1$/u.exec(fields.get("command"))?.[2];
  const entry = /^\[\s*(["'])([^"']+)\1\s*,?\s*\]$/u.exec(fields.get("args"))?.[2];
  return command === "node" && entry === ENTRY;
}

function jsonLaunch(text, serverName) {
  const profile = JSON.parse(text);
  const server = (profile?.mcpServers ?? profile?.mcp_servers ?? profile?.servers)?.[serverName];
  return server?.command === "node" && Array.isArray(server.args) &&
    server.args.length === 1 && server.args[0] === ENTRY;
}

async function checkProfile(file, serverName) {
  const info = await lstat(file).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info) return undefined;
  if (!info.isFile() || info.size > MAX_PROFILE_BYTES) return false;
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await handle.read(bytes);
    if (bytesRead !== info.size) return false;
    const text = bytes.toString("utf8", 0, bytesRead);
    return file.endsWith(".toml") ? tomlLaunch(text, serverName) : jsonLaunch(text, serverName);
  } finally {
    await handle.close();
  }
}

export async function discoverProjectProfiles(root, serverName) {
  const candidates = [".mcp.json"];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(".") || entry.name === ".git") continue;
    candidates.push(`${entry.name}/config.toml`, `${entry.name}/mcp.json`);
  }
  const profiles = [];
  for (const id of candidates.sort()) {
    const launches = await checkProfile(path.join(root, id), serverName).catch(() => false);
    if (launches !== undefined) profiles.push({ id, launches });
  }
  return profiles;
}
