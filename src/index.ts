#!/usr/bin/env node
/**
 * Rybbit Analytics MCP — CLI entrypoint.
 *
 * Transports:
 *   stdio (default) — for local Claude Desktop / Claude Code use
 *   http            — Streamable HTTP for clients that send a bearer token (no OAuth)
 *
 * Environment:
 *   RYBBIT_URL              required
 *   RYBBIT_API_KEY          Bearer token (alternative to email+password)
 *   RYBBIT_EMAIL, RYBBIT_PASSWORD  better-auth session login
 *   MCP_TRANSPORT           stdio | http   (default: stdio)
 *   MCP_HTTP_PORT           default: 3000
 *   MCP_HTTP_HOST           default: 127.0.0.1
 *   MCP_HTTP_TOKEN          bearer token of the callers, required when the server
 *                           is not limited to this machine; empty is an error
 *   MCP_HTTP_ALLOWED_HOSTS    extra Host names, comma-separated
 *   MCP_HTTP_ALLOWED_ORIGINS  Origins of web clients, comma-separated (default: none)
 *   MCP_HTTP_PATH           default: /mcp
 *   MCP_STATELESS           1 to serve every request on its own, without session IDs
 */

import type { AddressInfo } from "node:net";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createRybbitServer, RYBBIT_SERVER_NAME } from "./server.js";
import { type AuthConfig, getAuthConfig } from "./auth.js";
import { RybbitClient } from "./client.js";
import { createHttpServer, readHttpSettings, sessionHandler, statelessHandler, urlHost } from "./http.js";

async function runStdio(config: AuthConfig): Promise<void> {
  await createRybbitServer(config).connect(new StdioServerTransport());
  console.error(`${RYBBIT_SERVER_NAME} running on stdio`);
}

function runHttp(config: AuthConfig): void {
  const settings = readHttpSettings(process.env);
  const client = new RybbitClient(config);
  const newServer = () => createRybbitServer(config, client);

  const handler = process.env.MCP_STATELESS === "1" ? statelessHandler(newServer) : sessionHandler(newServer);
  const httpServer = createHttpServer(settings, handler);
  httpServer.listen(settings.port, settings.host, () => {
    const { port } = httpServer.address() as AddressInfo;
    console.error(
      `${RYBBIT_SERVER_NAME} running on http://${urlHost(settings.host)}:${port}${settings.path}` +
        (settings.token ? " (bearer token required)" : " (no token)")
    );
  });
}

async function main(): Promise<void> {
  const config = getAuthConfig();

  const transport = (process.env.MCP_TRANSPORT ?? "stdio").toLowerCase();
  switch (transport) {
    case "stdio":
      await runStdio(config);
      break;
    case "http":
      runHttp(config);
      break;
    default:
      console.error(`Unknown MCP_TRANSPORT='${transport}', expected stdio|http`);
      process.exit(1);
  }
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
