import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// Check for local additions or edits before removing an installation.
export function treeHash(directory) {
  const hash = createHash("sha256");
  function walk(relative) {
    const entries = readdirSync(path.join(directory, relative), { withFileTypes: true });
    for (const file of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const child = path.join(relative, file.name);
      if (child === ".online-install.json") continue;
      hash.update(JSON.stringify(child));
      if (file.isDirectory()) walk(child);
      else if (file.isFile())
        hash.update(
          createHash("sha256")
            .update(readFileSync(path.join(directory, child)))
            .digest(),
        );
      else throw new Error("Unexpected link in installation");
    }
  }
  walk("");
  return hash.digest("hex");
}
