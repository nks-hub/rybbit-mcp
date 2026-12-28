/**
 * HTTP mode: who may call the server.
 *
 * Every tool acts with the Rybbit credentials of this process, so a caller has
 * to be on this machine or hold MCP_HTTP_TOKEN.
 */

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { isIPv4, isIPv6 } from "node:net";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { RYBBIT_SERVER_NAME } from "./server.js";

const MIN_TOKEN_LENGTH = 16;
const HEALTH_PATH = "/healthz";
/** Clients rarely end their session, so the least recently used one makes room. */
const MAX_SESSIONS = 100;
/** A refused caller may still be sending; a larger or undeclared rest is not read. */
const MAX_DISCARDED_BODY = 1024 * 1024;
// 0.0.0.0 as a destination is this machine, and it is the address that 0.9.2 printed.
const LOCAL_NAMES = ["localhost", "127.0.0.1", "[::1]", "0.0.0.0"];
/** The URL parser also accepts quotes, semicolons and ${VAR} in a host name. */
const HOST_NAME = /^(\[[\da-f:.]+\]|[\w-]+(\.[\w-]+)*\.?)$/;

export interface HttpSettings {
  host: string;
  port: number;
  path: string;
  token?: string;
  /** Accepted Host names without the port. Undefined accepts any name. */
  allowedHosts?: Set<string>;
  allowedOrigins: Set<string>;
}

interface Refusal {
  status: 401 | 403;
  error: string;
}

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || host === "[::1]" || (isIPv4(host) && host.startsWith("127."));
}

/** Name from a Host value: "LOCALHOST:3000" -> "localhost". Undefined when it is not a plain host. */
function hostName(value: string | undefined): string | undefined {
  if (!value || /[\s/\\?#@]/.test(value)) return undefined;
  try {
    return new URL(`http://${value}`).hostname;
  } catch {
    return undefined;
  }
}

function webOrigin(value: string): string | undefined {
  try {
    const { origin, protocol, host, hostname } = new URL(value);
    if (!HOST_NAME.test(hostname)) return undefined;
    // URL has no origin for the schemes of browser extensions and desktop webviews.
    return origin === "null" ? `${protocol}//${host}` : origin;
  } catch {
    return undefined;
  }
}

function isPublicOrigin(origin: string): boolean {
  const { protocol, hostname } = new URL(origin);
  return /^https?:$/.test(protocol) && !isLoopback(hostname);
}

/** Address as it stands in a URL: "::1" -> "[::1]". */
export function urlHost(host: string): string {
  return isIPv6(host) ? `[${host}]` : host;
}

function endpointPath(value: string): string {
  const path = value.replace(/\/+$/, "") || "/";
  if (!/^\/[^?#]*$/.test(path) || path === HEALTH_PATH) {
    throw new Error(`MCP_HTTP_PATH: "${value}" must start with "/", have no query and differ from ${HEALTH_PATH}`);
  }
  return path;
}

function list(value: string | undefined): string[] {
  return (value ?? "").split(",").map((item) => item.trim()).filter(Boolean);
}

/** Reads MCP_HTTP_*. Throws when the server would be open to callers without a token. */
export function readHttpSettings(env: NodeJS.ProcessEnv): HttpSettings {
  // Not lowercased for listen(): the interface name in fe80::1%eth0 is case-sensitive on Linux.
  const host = env.MCP_HTTP_HOST?.trim().replace(/^\[(.*)\]$/, "$1") || "127.0.0.1";
  const hostLower = host.toLowerCase();
  const token = env.MCP_HTTP_TOKEN;
  // An empty value is an unset variable in a compose file, not a choice to run without a token.
  if (token !== undefined && (token.length < MIN_TOKEN_LENGTH || !/^[\w.~+/-]+=*$/.test(token))) {
    throw new Error(
      `MCP_HTTP_TOKEN must have at least ${MIN_TOKEN_LENGTH} characters from A-Z a-z 0-9 - . _ ~ + / (and = at the end)`
    );
  }

  const extraHosts = list(env.MCP_HTTP_ALLOWED_HOSTS).map((value) => {
    const name = hostName(value);
    if (!name || !HOST_NAME.test(name)) throw new Error(`MCP_HTTP_ALLOWED_HOSTS: "${value}" is not a host name`);
    return name;
  });
  const allowedOrigins = list(env.MCP_HTTP_ALLOWED_ORIGINS).map((value) => {
    const origin = webOrigin(value);
    if (!origin) throw new Error(`MCP_HTTP_ALLOWED_ORIGINS: "${value}" is not an origin`);
    return origin;
  });

  const local = isLoopback(hostLower);
  const ownName = hostName(urlHost(hostLower.split("%")[0])) ?? hostLower;
  // A public name or page on a loopback address means that a proxy forwards remote callers.
  if (!token && !(local && extraHosts.every(isLoopback) && !allowedOrigins.some(isPublicOrigin))) {
    throw new Error(
      "MCP_HTTP_TOKEN is required when MCP_HTTP_HOST, MCP_HTTP_ALLOWED_HOSTS or MCP_HTTP_ALLOWED_ORIGINS is not local. " +
        "Clients send it as \"Authorization: Bearer <token>\"."
    );
  }

  return {
    host,
    port: Number(env.MCP_HTTP_PORT || 3000),
    path: endpointPath(env.MCP_HTTP_PATH || "/mcp"),
    token,
    // Behind another address any name may be right, and the token already stops a foreign page.
    allowedHosts: local || extraHosts.length ? new Set([...LOCAL_NAMES, ownName, ...extraHosts]) : undefined,
    allowedOrigins: new Set(allowedOrigins),
  };
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

/** Undefined lets the request through. */
export function refuse(headers: IncomingHttpHeaders, settings: HttpSettings): Refusal | undefined {
  // Host and Origin stop DNS rebinding: a web page that reaches this server through the user's browser.
  if (settings.allowedHosts && !settings.allowedHosts.has(hostName(headers.host) ?? "")) {
    return { status: 403, error: "Host is not allowed" };
  }
  if (headers.origin !== undefined && !settings.allowedOrigins.has(headers.origin)) {
    return { status: 403, error: "Origin is not allowed" };
  }
  if (settings.token) {
    const sent = /^Bearer +(\S+)$/i.exec(headers.authorization ?? "")?.[1];
    if (!sent || !timingSafeEqual(sha256(sent), sha256(settings.token))) {
      return { status: 401, error: "Missing or invalid bearer token" };
    }
  } else if (headers["x-forwarded-for"] !== undefined || headers.forwarded !== undefined) {
    // The connection is local, the caller behind the proxy need not be.
    return { status: 403, error: "Requests through a proxy need MCP_HTTP_TOKEN to be set on the server" };
  }
  return undefined;
}

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

function sendError(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
}

/** One MCP server per request: the SDK does not let a stateless transport serve a second one. */
export function statelessHandler(createMcpServer: () => McpServer): Handler {
  return async (req, res) => {
    const server = createMcpServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => void server.close());
    await server.connect(transport);
    await transport.handleRequest(req, res);
  };
}

/** One MCP server per session. */
export function sessionHandler(createMcpServer: () => McpServer): Handler {
  const sessions = new Map<string, StreamableHTTPServerTransport>();

  return async (req, res) => {
    const id = req.headers["mcp-session-id"];
    if (typeof id === "string") {
      const open = sessions.get(id);
      if (!open) {
        // 404 tells the client to initialize again, for example after a restart of this process.
        sendError(res, 404, "Session not found");
        return;
      }
      // A Map keeps insertion order, so the first entry is the least recently used.
      sessions.delete(id);
      sessions.set(id, open);
      await open.handleRequest(req, res);
      return;
    }

    const server = createMcpServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (newId) => {
        sessions.set(newId, transport);
        if (sessions.size > MAX_SESSIONS) {
          const [oldest] = sessions.values();
          void oldest.close();
        }
      },
    });
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    await server.connect(transport);
    await transport.handleRequest(req, res);
    // Anything but initialize was refused by the transport.
    if (!transport.sessionId) await server.close();
  };
}

export function createHttpServer(settings: HttpSettings, handle: Handler): Server {
  return createServer((req, res) => {
    res.once("finish", () => {
      const declared = Number(req.headers["content-length"] ?? Infinity);
      if (!req.complete && declared > MAX_DISCARDED_BODY) req.socket.destroySoon();
    });
    if (req.url === HEALTH_PATH || (req.url === "/" && settings.path !== "/")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, server: RYBBIT_SERVER_NAME, path: settings.path }));
      return;
    }
    const path = req.url?.split("?")[0];
    if (path !== settings.path && path !== `${settings.path}/`) {
      res.writeHead(404).end();
      return;
    }
    const refusal = refuse(req.headers, settings);
    if (refusal) {
      const { status, error } = refusal;
      sendError(res, status, error, status === 401 ? { "www-authenticate": "Bearer" } : {});
      return;
    }
    handle(req, res).catch((err) => {
      console.error("HTTP transport error:", err);
      if (!res.headersSent) res.writeHead(500).end();
    });
  });
}
