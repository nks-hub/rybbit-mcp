/**
 * HTTP mode: who may call the server.
 *
 * Every tool acts with the Rybbit credentials of this process, so a caller has
 * to be on this machine or hold MCP_HTTP_TOKEN.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { isIPv4 } from "node:net";
import { RYBBIT_SERVER_NAME } from "./server.js";

const MIN_TOKEN_LENGTH = 16;
const LOCAL_NAMES = ["localhost", "127.0.0.1", "[::1]"];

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
    const { origin } = new URL(value);
    return origin === "null" ? undefined : origin;
  } catch {
    return undefined;
  }
}

function list(value: string | undefined): string[] {
  return (value ?? "").split(",").map((item) => item.trim()).filter(Boolean);
}

/** Reads MCP_HTTP_*. Throws when the server would be open to callers without a token. */
export function readHttpSettings(env: NodeJS.ProcessEnv): HttpSettings {
  const host = env.MCP_HTTP_HOST?.trim().toLowerCase() || "127.0.0.1";
  const token = env.MCP_HTTP_TOKEN;
  // An empty value is an unset variable in a compose file, not a choice to run without a token.
  if (token !== undefined && (token.length < MIN_TOKEN_LENGTH || !/^[\w.~+/-]+=*$/.test(token))) {
    throw new Error(
      `MCP_HTTP_TOKEN must have at least ${MIN_TOKEN_LENGTH} characters from A-Z a-z 0-9 - . _ ~ + / =`
    );
  }

  const extraHosts = list(env.MCP_HTTP_ALLOWED_HOSTS).map((value) => {
    const name = hostName(value);
    if (!name || name.includes("*")) throw new Error(`MCP_HTTP_ALLOWED_HOSTS: "${value}" is not a host name`);
    return name;
  });
  const allowedOrigins = list(env.MCP_HTTP_ALLOWED_ORIGINS).map((value) => {
    const origin = webOrigin(value);
    if (!origin || origin.includes("*")) throw new Error(`MCP_HTTP_ALLOWED_ORIGINS: "${value}" is not an origin`);
    return origin;
  });

  const local = isLoopback(host);
  const ownName = hostName(host === "::1" ? "[::1]" : host) ?? host;
  // A public name on a loopback address means that a proxy forwards remote callers.
  if (!token && !(local && extraHosts.every(isLoopback))) {
    throw new Error(
      "MCP_HTTP_TOKEN is required when MCP_HTTP_HOST or MCP_HTTP_ALLOWED_HOSTS is not local. " +
        "Clients send it as \"Authorization: Bearer <token>\"."
    );
  }

  return {
    host,
    port: Number(env.MCP_HTTP_PORT || 3000),
    path: env.MCP_HTTP_PATH || "/mcp",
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
  }
  return undefined;
}

export function createHttpServer(
  settings: HttpSettings,
  handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>
): Server {
  return createServer((req, res) => {
    if (req.url === "/healthz" || req.url === "/") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, server: RYBBIT_SERVER_NAME, path: settings.path }));
      return;
    }
    if (!req.url || !req.url.startsWith(settings.path)) {
      res.writeHead(404).end();
      return;
    }
    const refusal = refuse(req.headers, settings);
    if (refusal) {
      const { status, error } = refusal;
      res.writeHead(status, {
        "content-type": "application/json",
        ...(status === 401 && { "www-authenticate": "Bearer" }),
      });
      res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: error }, id: null }));
      return;
    }
    handle(req, res).catch((err) => {
      console.error("HTTP transport error:", err);
      if (!res.headersSent) res.writeHead(500).end();
    });
  });
}
