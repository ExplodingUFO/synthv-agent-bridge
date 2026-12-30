import { SessionAccess } from "./access-policy.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { SERVER_NAME, SERVER_VERSION, type BridgeConfig } from "./config.js";
import { GuardTokenStore } from "./guard-token-store.js";
import { FileIpcClient } from "./ipc/file-ipc-client.js";
import { SidebarStatusMonitor } from "./sidebar-status-monitor.js";
import { registerV3Facade } from "./v3-facade.js";
import { createActionDefinitions } from "./actions/index.js";

export function createServer(config: BridgeConfig): McpServer {
  const client = new FileIpcClient(config);
  const guardTokens = new GuardTokenStore();
  const sidebar = new SidebarStatusMonitor(config);
  const server = new McpServer(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
      websiteUrl: "https://github.com/ExplodingUFO/synthv-agent-bridge",
    },
    {
      instructions:
        "Use sv_describe for unfamiliar capabilities. Query only the intended target with contextMode=writeIntent before sv_command. Indices are 1-based. Guards remain private, shared Group content fails closed, and each host edit uses one SynthV Undo boundary. Isolated diction trials perform separate probe and recovery edits. sv_review reports the optional Sidebar runtime status.",
    },
  );
  const definitions = createActionDefinitions({ client, sidebar, guardTokens });
  const access = new SessionAccess(definitions, config.policy);
  sidebar.start();
  server.server.onclose = () => {
    access.stopWrites();
    void sidebar.stop();
  };
  const closeServer = server.close.bind(server);
  let closePromise: Promise<void> | null = null;
  server.close = () => {
    if (closePromise !== null) {
      return closePromise;
    }
    access.stopWrites();
    const transportClose = Promise.resolve().then(closeServer);
    const sidebarClose = sidebar.stop();
    closePromise = (async () => {
      const [transportResult, sidebarResult] = await Promise.allSettled([
        transportClose,
        sidebarClose,
      ]);
      if (transportResult.status === "rejected") {
        throw transportResult.reason;
      }
      if (sidebarResult.status === "rejected") {
        throw sidebarResult.reason;
      }
    })();
    return closePromise;
  };

  registerV3Facade(
    server.registerTool.bind(server),
    definitions,
    guardTokens,
    access,
    async () => (await client.getStatus()).status?.sessionToken,
    async () => sidebar.getRuntimeBuildIdentity(),
    config.paths.directory,
  );

  return server;
}

export async function runStdioServer(config: BridgeConfig): Promise<void> {
  const server = createServer(config);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
