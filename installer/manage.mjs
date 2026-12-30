#!/usr/bin/env node
// Separate, explicit post-install command. Build, Setup and Doctor never call it.
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverClients } from "./discover.mjs";
import { updateClients } from "./client-files.mjs";
import { removeHostScripts } from "./host-scripts.mjs";
import { treeHash } from "./tree.mjs";

const current = fileURLToPath(new URL("../", import.meta.url)).replace(/[\\/]$/u, "");
const root = path.dirname(current);
const action = process.argv[2];
const entry = {
  command: path.join(current, "runtime", process.platform === "win32" ? "node.exe" : "node"),
  args: [path.join(current, "dist", "src", "cli.js")],
};

function uninstall(receipt) {
  let intact = false;
  try {
    intact = receipt.contents === treeHash(current);
  } catch {
    // Preserve packages with links or unreadable files.
  }
  removeHostScripts({ root });
  const retired = path.join(root, "uninstalled-" + randomUUID());
  renameSync(current, retired);
  if (intact) rmSync(retired, { recursive: true, maxRetries: 3 });
  else console.log(`Kept modified installation in ${retired}`);
  console.log(`Uninstalled. Backups remain in ${root}`);
}

function manage() {
  if (!["connect", "status", "disconnect", "uninstall"].includes(action)) {
    throw new Error("Choose connect, status, disconnect or uninstall.");
  }
  const marker = path.join(current, ".online-install.json");
  if (path.basename(current) !== "current" || !lstatSync(marker).isFile()) {
    throw new Error("Run the manager from a managed installation.");
  }
  const receipt = JSON.parse(readFileSync(marker, "utf8"));
  if (!receipt.manager || !receipt.contents || !path.isAbsolute(receipt.ipcDirectory || "")) {
    throw new Error("Upgrade the installation first.");
  }
  entry.env = { SYNTHV_AGENT_BRIDGE_DIR: receipt.ipcDirectory };
  const lock = path.join(root, ".install-lock");
  mkdirSync(lock);
  try {
    const clients = discoverClients();
    const { reports, blocked } = updateClients({ root, clients, action, entry });
    for (const report of reports) {
      console.log(`${report.label}: ${report.status} (${report.file})`);
      if (report.backup) console.log("Backup: " + path.join(root, "backups", report.backup));
    }
    if (!reports.length)
      console.log(
        "No matching global profiles. Manual configuration: " + path.join(current, "mcp-config.json"),
      );
    if (blocked) {
      console.warn("Some settings need review. Kept the installation and any modified entries.");
      process.exitCode = 1;
    } else if (action === "uninstall") {
      uninstall(receipt);
    } else if (action === "connect" && reports.length) {
      console.log("Restart your MCP clients to load the settings.");
    }
  } finally {
    rmdirSync(lock);
  }
}

try {
  manage();
} catch (error) {
  console.error(
    "Bridge configuration failed. Check file permissions and close active clients.",
    error.code || error.name,
  );
  process.exitCode = 1;
}
