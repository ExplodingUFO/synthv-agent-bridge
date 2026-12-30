import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { loadConfig, SERVER_VERSION } from "../dist/src/config.js";

export function validationEnvironment(env, traceEnabled) {
  const config = loadConfig(env);
  const result = {
    SYNTHV_AGENT_BRIDGE_DIR: config.paths.directory,
    SYNTHV_AGENT_BRIDGE_TIMEOUT_MS: String(config.timeoutMs),
    SYNTHV_AGENT_BRIDGE_POLL_MS: String(config.pollIntervalMs),
    SYNTHV_AGENT_BRIDGE_LOCK_WAIT_MS: String(config.lockWaitMs),
    SYNTHV_AGENT_BRIDGE_STALE_REQUEST_MS: String(config.staleRequestMs),
    SYNTHV_AGENT_BRIDGE_STATUS_STALE_MS: String(config.statusStaleMs),
  };
  if (env.SYNTHV_AGENT_BRIDGE_POLICY !== undefined) {
    result.SYNTHV_AGENT_BRIDGE_POLICY = env.SYNTHV_AGENT_BRIDGE_POLICY;
  }
  if (env.SYNTHV_AGENT_ALIGNMENT_HOME) {
    result.SYNTHV_AGENT_ALIGNMENT_HOME = env.SYNTHV_AGENT_ALIGNMENT_HOME;
  }
  const trace = traceEnabled === undefined ? env.SYNTHV_AGENT_TRACE_ENABLED : traceEnabled ? "1" : "0";
  if (trace !== undefined) result.SYNTHV_AGENT_TRACE_ENABLED = trace;
  return result;
}

export async function openClient(traceEnabled) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["dist/src/cli.js"],
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    env: validationEnvironment(process.env, traceEnabled),
    stderr: "pipe",
  });
  const client = new Client(
    { name: "synthv-agent-stdio", version: SERVER_VERSION },
    { capabilities: {} },
  );
  try {
    await client.connect(transport);
    return { client, transport };
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }
}

export function parseToolPayload(result, toolName) {
  const block = result.content?.find((item) => item.type === "text");
  if (!block?.text) throw new Error(`${toolName} returned no JSON text.`);
  try {
    return { isError: result.isError === true, payload: JSON.parse(block.text), text: block.text };
  } catch {
    throw new Error(`${toolName} returned invalid JSON.`);
  }
}

export function readToolPayload(result, toolName) {
  const parsed = parseToolPayload(result, toolName);
  if (parsed.isError || parsed.payload?.outcome === "failed" || parsed.payload?.error !== undefined) {
    const code = parsed.payload?.error?.code ?? "UNKNOWN";
    throw new Error(`${toolName} failed with ${String(code)}.`);
  }
  return parsed;
}

export function requireSuccess(result, toolName) {
  return readToolPayload(result, toolName).payload;
}

export async function bridgeBaseline(client, expectedProjectFile) {
  const payload = requireSuccess(
    await client.callTool({ name: "sv_status", arguments: { operation: "bridge" } }),
    "sv_status",
  );
  const status = payload?.status;
  if (
    payload?.connected !== true || payload.fresh !== true ||
    payload.coherence?.state !== "matched" || payload.coherence.writesAllowed !== true ||
    typeof status?.projectFile !== "string" || !path.isAbsolute(status.projectFile) ||
    typeof status.sessionToken !== "string" || !status.sessionToken ||
    typeof status.executorBuildId !== "string" || !status.executorBuildId
  ) {
    throw new Error("Bridge baseline is not connected, fresh, coherent, and write-enabled.");
  }
  if (path.relative(expectedProjectFile, status.projectFile) !== "") {
    throw new Error("Active SynthV project does not match --project-file.");
  }
  return {
    executorBuildId: status.executorBuildId,
    projectFile: status.projectFile,
    sessionToken: status.sessionToken,
  };
}

export function assertStableBaseline(expected, actual, includeSession = true) {
  if (expected.executorBuildId !== actual.executorBuildId) {
    throw new Error("Stage 3 baseline changed: executorBuildId");
  }
  if (includeSession && expected.sessionToken !== actual.sessionToken) {
    throw new Error("Stage 3 baseline changed: sessionToken");
  }
}
