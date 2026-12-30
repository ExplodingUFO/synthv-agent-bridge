import { isDeepStrictEqual } from "node:util";

export const server = "synthv-agent-bridge";
const reserved = { status: "preserved" };
const absent = { status: "absent" };
const newline = (text) => (text.includes("\r\n") ? "\r\n" : "\n");

// Preserve the original syntax, including comments, indentation and large numbers.
// Parse a whitespace-masked copy to validate the JSON and index only the two
// objects we edit. Strings and comments are each consumed as a single token.
function jsonStructure(text) {
  const tokens = [];
  const mask = text.replace(
    /"(?:[^"\\]|\\.)*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|[^\s"{}[\],:/]+|[{}[\],:]/gu,
    (token, pos) => {
      if (token.startsWith("/")) return " ".repeat(token.length);
      tokens.push({ token, pos, end: pos + token.length });
      return token;
    },
  );
  let checked = "";
  let start = 0;
  for (let i = 1; i < tokens.length; i++) {
    if (tokens[i - 1].token === "," && ["}", "]"].includes(tokens[i].token)) {
      if (["{", "[", ","].includes(tokens[i - 2]?.token)) throw new Error("Invalid comma");
      checked += mask.slice(start, tokens[i - 1].pos);
      start = tokens[i - 1].end;
    }
  }
  const data = JSON.parse((checked + mask.slice(start)).replace(/^\uFEFF/u, ""));
  function object(start) {
    if (tokens[start]?.token !== "{") throw new Error("Expected a configuration object");
    const members = new Map();
    let i = start + 1;
    while (tokens[i].token !== "}") {
      const key = JSON.parse(tokens[i].token);
      if (members.has(key)) throw new Error("Ambiguous configuration");
      const keyAt = i;
      i += 2;
      let nesting = 0;
      do {
        if (["{", "["].includes(tokens[i].token)) nesting++;
        if (["}", "]"].includes(tokens[i].token)) nesting--;
        i++;
      } while (nesting);
      const comma = tokens[i].token === ",";
      const end = tokens[i - 1].end;
      members.set(key, {
        start: tokens[keyAt].pos,
        value: keyAt + 2,
        end,
        from: !comma && keyAt > start + 1 ? tokens[keyAt - 1].pos : tokens[keyAt].pos,
        to: comma ? tokens[i].end : end,
      });
      if (comma) i++;
    }
    return { open: tokens[start].end, members };
  }
  const top = object(0);
  const container = top.members.get("mcpServers");
  return { data, top, nested: container && object(container.value), container, object };
}

function editJson(text, entry, removal) {
  const input = text.trim() ? text : "{}";
  const { data, top, nested, container, object } = jsonStructure(input);
  const existing = nested?.members.get(server);
  if (existing) {
    if (!isDeepStrictEqual(data.mcpServers[server], entry)) return reserved;
    object(existing.value); // Also reject duplicate fields in an otherwise identical entry.
    if (!removal) return { status: "present" };
    const { from, to } = removal.createdContainer && nested.members.size === 1 ? container : existing;
    const after = input.slice(0, from) + input.slice(to);
    jsonStructure(after);
    return { status: "removed", text: after };
  }
  if (removal) return absent;
  const { open, members } = nested || top;
  const eol = newline(input);
  const line = input.slice(0, open).split("\n").at(-1);
  const indent = line.match(/^[ \t]*/u)[0];
  const key = nested ? server : "mcpServers";
  const item = nested ? entry : { [server]: entry };
  const body = JSON.stringify({ [key]: item }, null, 2)
    .split("\n")
    .slice(1, -1)
    .map((s) => indent + s)
    .join(eol);
  const insert =
    eol + body + (members.size ? "," : "") + (/^\s*\n/u.test(input.slice(open)) ? "" : eol + indent);
  const after = input.slice(0, open) + insert + input.slice(open);
  if (!isDeepStrictEqual(jsonStructure(after).data.mcpServers[server], entry))
    throw new Error("Invalid edit");
  return { status: "added", text: after, createdContainer: !nested };
}

function editToml(text, entry, removal) {
  // Only append a complete table. Ambiguous dotted, inline or multiline forms
  // stay untouched. Project paths containing the server name are unrelated.
  const table = `[mcp_servers.${server}]`;
  const eol = newline(text);
  const lines = [
    table,
    "command = " + JSON.stringify(entry.command),
    "args = " + JSON.stringify(entry.args),
    "env = { SYNTHV_AGENT_BRIDGE_DIR = " + JSON.stringify(entry.env.SYNTHV_AGENT_BRIDGE_DIR) + " }",
  ];
  const block = lines.join(eol) + eol;
  if (/"""|'''/u.test(text)) return reserved;
  let scope = "";
  let match = -1;
  let end = text.length;
  for (const line of text.matchAll(/^[^\r\n]+/gmu)) {
    const raw = line[0].trim();
    if (!raw || raw.startsWith("#")) continue;
    if (raw.startsWith("[")) {
      if (match >= 0) end = Math.min(end, line.index);
      const header = /^\[\[?([^\]]+)\]\]?\s*(?:#.*)?$/u.exec(raw);
      if (!header) return reserved;
      scope = header[1].replace(/[ \t"']/gu, "");
      if (scope.startsWith("mcp_servers") && scope.includes("\\")) return reserved;
      if (scope === "mcp_servers." + server) {
        if (match >= 0 || raw !== table) return reserved;
        match = line.index;
      } else if (scope.startsWith("mcp_servers." + server + ".")) return reserved;
    } else {
      const key = raw.split("=", 1)[0].replace(/[ \t"']/gu, "");
      if (
        (!scope && (key === "mcp_servers" || key.startsWith("mcp_servers."))) ||
        (scope === "mcp_servers" && (key.split(".")[0] === server || key.includes("\\")))
      )
        return reserved;
    }
  }
  if (match >= 0) {
    const section = text.slice(match, end);
    if (!section.startsWith(block) || section.slice(block.length).trim()) return reserved;
    if (!removal) return { status: "present" };
    return { status: "removed", text: text.slice(0, match) + text.slice(match + block.length) };
  }
  if (removal) return absent;
  const gap = !text ? "" : text.endsWith("\n") ? eol : eol + eol;
  return { status: "added", text: text + gap + block };
}

export function editProfile(format, text, entry, removal) {
  if (format === "toml") return editToml(text, entry, removal);
  if (format === "json") return editJson(text, entry, removal);
  throw new Error("Unknown profile format");
}
