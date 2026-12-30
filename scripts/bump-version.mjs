import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const kind = process.argv[2];
if (!["patch", "minor", "check"].includes(kind))
  throw Error("Use npm run bump -- patch, minor or check.");
const staged = new Map();
function load(name) {
  const file = path.join(root, name),
    source = readFileSync(file, "utf8");
  staged.set(file, source);
  return source;
}
const manifest = JSON.parse(load("package.json"));
const lock = JSON.parse(load("package-lock.json"));
const previous = manifest.version;
if (
  !/^\d+\.\d+\.\d+$/u.test(previous) ||
  previous !== lock.version ||
  previous !== lock.packages[""].version
)
  throw Error("Synchronize package and lockfile versions first.");
const [major, minor, patch] = previous.split(".").map(Number);
const next = [
  major,
  minor + Number(kind === "minor"),
  kind === "minor" ? 0 : patch + 1,
].join(".");
for (const [file, source] of staged) {
  // Replace only the manifest and lock root. Dependencies may share this version.
  const parsed = JSON.parse(source);
  parsed.version = next;
  if (parsed.packages) parsed.packages[""].version = next;
  staged.set(file, JSON.stringify(parsed, null, 2) + "\n");
}
for (const [name, field] of [
  ["SynthVAgentBridge", "BRIDGE_VERSION"],
  ["SynthVAgentSidebar", "SIDEBAR_VERSION"],
]) {
  const file = "synthv/" + name + ".lua";
  const source = load(file),
    line = "local " + field + ' = "' + previous + '"';
  const revision = /^( +versionNumber = )(\d+),\r?$/gmu;
  if (
    !source.includes(line) ||
    Array.from(source.matchAll(revision)).length !== 1
  )
    throw Error("Check version fields in " + file);
  staged.set(
    path.join(root, file),
    source
      .replace(line, line.replace(previous, next))
      .replace(revision, (text, prefix, n) =>
        text.replace(prefix + n, prefix + (Number(n) + 1)),
      ),
  );
}
if (kind === "check") console.log("Component versions agree at " + previous);
else {
  for (const [file, content] of staged) writeFileSync(file, content);
  console.log(previous + " -> " + next);
}
