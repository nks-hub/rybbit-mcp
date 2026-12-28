import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { readHttpSettings, refuse } from "../build/http.js";

const CLI = fileURLToPath(new URL("../build/index.js", import.meta.url));
const TOKEN = "test-token-0123456789";
const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
};

let rybbit;
let rybbitUrl;
const seen = [];

before(async () => {
  rybbit = createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
    res.setHeader("content-type", "application/json");
    res.end("[]");
  });
  await new Promise((resolve) => rybbit.listen(0, "127.0.0.1", resolve));
  rybbitUrl = `http://127.0.0.1:${rybbit.address().port}`;
});
after(() => rybbit.close());

function environment(extra) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(MCP|RYBBIT)_/.test(name)));
  return { ...env, RYBBIT_URL: rybbitUrl, RYBBIT_API_KEY: "test-rybbit-key", ...extra };
}

/** Starts the CLI in HTTP mode and waits until it listens or exits. */
async function start(extra = {}) {
  const child = spawn(process.execPath, [CLI], {
    env: environment({ MCP_TRANSPORT: "http", MCP_HTTP_PORT: "0", ...extra }),
    stdio: ["ignore", "ignore", "pipe"],
  });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  let log = "";
  const port = await new Promise((resolve) => {
    child.stderr.on("data", (chunk) => {
      log += chunk;
      const match = / running on http:\/\/\S+:(\d+)\//.exec(log);
      if (match) resolve(Number(match[1]));
    });
    child.once("close", () => resolve(undefined));
  });
  return {
    port,
    log: () => log,
    exited,
    async stop() {
      child.kill();
      await exited;
    },
  };
}

const LIST_SITES = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "rybbit_list_sites", arguments: {} } };

/** node:http, because fetch does not let a test set Host. */
function post(port, headers = {}, path = "/mcp", method = "POST", message = INITIALIZE) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...headers,
        },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
      }
    );
    req.on("error", reject);
    req.end(method === "POST" ? JSON.stringify(message) : undefined);
  });
}

async function listSites(transport) {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    assert.equal(tools.length, 43);
    const result = await client.callTool({ name: "rybbit_list_sites", arguments: {} });
    assert.notEqual(result.isError, true);
  } finally {
    await client.close();
  }
}

test("the default HTTP server listens on loopback and serves a local client", async () => {
  const server = await start();
  try {
    assert.match(server.log(), /http:\/\/127\.0\.0\.1:\d+\/mcp \(no token\)/);
    await listSites(new StreamableHTTPClientTransport(new URL(`http://localhost:${server.port}/mcp`)));
  } finally {
    await server.stop();
  }
});

const lanAddress = Object.values(networkInterfaces()).flat().find((item) => item.family === "IPv4" && !item.internal)?.address;

test("the default HTTP server refuses connections to another address of the machine", { skip: !lanAddress }, async () => {
  const server = await start();
  try {
    const outcome = await new Promise((resolve) => {
      const socket = connect({ host: lanAddress, port: server.port, timeout: 5000 });
      socket.once("connect", () => resolve("connected"));
      socket.once("timeout", () => resolve("timeout"));
      socket.once("error", (error) => resolve(error.code));
      socket.once("close", () => socket.destroy());
    });
    assert.equal(outcome, "ECONNREFUSED");
  } finally {
    await server.stop();
  }
});

test("without a token foreign Host and Origin values never reach a tool", async () => {
  // Stateless, so that a call needs no session and an accepted one is seen by the backend.
  const server = await start({ MCP_STATELESS: "1" });
  const call = (headers) => post(server.port, headers, "/mcp", "POST", LIST_SITES);
  const calls = seen.length;
  try {
    for (const host of ["rebind.example", `rebind.example:${server.port}`, "localhost.rebind.example", "localhost@rebind.example", "localhost/x"]) {
      assert.equal((await call({ host })).status, 403, host);
    }
    for (const origin of ["https://rebind.example", `http://localhost:${server.port}`, "null", ""]) {
      assert.equal((await call({ origin })).status, 403, origin);
    }
    for (const header of ["x-forwarded-for", "forwarded"]) {
      const res = await call({ [header]: "for=192.0.2.60" });
      assert.equal(res.status, 403, header);
      assert.match(res.body, /MCP_HTTP_TOKEN/);
    }
    assert.equal(seen.length, calls);
    assert.equal((await call()).status, 200);
    assert.equal(seen.length, calls + 1);
  } finally {
    await server.stop();
  }
});

test("with a token every other Authorization value gets 401", async () => {
  const server = await start({ MCP_HTTP_TOKEN: TOKEN });
  const calls = seen.length;
  try {
    const wrong = [undefined, "", "Bearer", "Bearer ", `Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(0, -1)}`, `Basic ${TOKEN}`, TOKEN, `Bearer ${TOKEN} x`, "Bearer test-rybbit-key"];
    for (const authorization of wrong) {
      const res = await post(server.port, authorization === undefined ? {} : { authorization });
      assert.equal(res.status, 401, String(authorization));
      assert.equal(res.headers["www-authenticate"], "Bearer");
      assert.doesNotMatch(res.body, new RegExp(TOKEN));
    }
    for (const method of ["GET", "DELETE", "OPTIONS"]) {
      assert.equal((await post(server.port, {}, "/mcp", method)).status, 401, method);
    }
    assert.equal((await post(server.port, {}, "/mcp/")).status, 401);
    for (const path of ["/mcpfoo", "/mcp/../mcp"]) {
      assert.equal((await post(server.port, {}, path)).status, 404, path);
    }
    assert.equal((await post(server.port, {}, `/mcp?token=${TOKEN}&access_token=${TOKEN}`)).status, 401);
    assert.equal(seen.length, calls);

    const requestInit = { headers: { Authorization: `Bearer ${TOKEN}` } };
    await listSites(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), { requestInit }));
    assert.equal(seen.at(-1).authorization, "Bearer test-rybbit-key");
    assert.doesNotMatch(server.log(), new RegExp(TOKEN));
  } finally {
    await server.stop();
  }
});

test("a valid session ID does not replace the token", async () => {
  const server = await start({ MCP_HTTP_TOKEN: TOKEN });
  try {
    const opened = await post(server.port, { authorization: `Bearer ${TOKEN}` });
    assert.equal(opened.status, 200);
    const session = { "mcp-session-id": opened.headers["mcp-session-id"] };
    assert.equal((await post(server.port, session)).status, 401);
  } finally {
    await server.stop();
  }
});

test("two clients work side by side and a new one can connect after them", async () => {
  const server = await start();
  const url = new URL(`http://127.0.0.1:${server.port}/mcp`);
  try {
    await Promise.all([listSites(new StreamableHTTPClientTransport(url)), listSites(new StreamableHTTPClientTransport(url))]);
    await listSites(new StreamableHTTPClientTransport(url));
  } finally {
    await server.stop();
  }
});

test("an ended or unknown session gets 404 and no session at all gets 400", async () => {
  const server = await start();
  try {
    const opened = await post(server.port);
    const session = { "mcp-session-id": opened.headers["mcp-session-id"], "mcp-protocol-version": "2025-06-18" };
    assert.equal((await post(server.port, session, "/mcp", "DELETE")).status, 200);
    assert.equal((await post(server.port, session, "/mcp", "DELETE")).status, 404);
    assert.equal((await post(server.port, { "mcp-session-id": "unknown" })).status, 404);
    assert.equal((await post(server.port, {}, "/mcp", "DELETE")).status, 400);
  } finally {
    await server.stop();
  }
});

test("the least recently used session makes room for the 101st", async () => {
  const server = await start();
  try {
    const open = async () => (await post(server.port)).headers["mcp-session-id"];
    const status = async (id) => (await post(server.port, { "mcp-session-id": id })).status;
    const [first, second] = [await open(), await open()];
    for (let i = 2; i < 100; i++) await open();
    assert.notEqual(await status(first), 404);
    await open();
    assert.notEqual(await status(first), 404);
    assert.equal(await status(second), 404);
  } finally {
    await server.stop();
  }
});

test("stateless mode serves request after request", async () => {
  const server = await start({ MCP_STATELESS: "1" });
  const url = new URL(`http://127.0.0.1:${server.port}/mcp`);
  try {
    for (let i = 0; i < 3; i++) {
      const res = await post(server.port);
      assert.equal(res.status, 200);
      assert.equal(res.headers["mcp-session-id"], undefined);
    }
    await listSites(new StreamableHTTPClientTransport(url));
    await listSites(new StreamableHTTPClientTransport(url));
  } finally {
    await server.stop();
  }
});

test("a token does not open the server to web pages or foreign Host names", async () => {
  const server = await start({
    MCP_HTTP_TOKEN: TOKEN,
    MCP_HTTP_ALLOWED_HOSTS: "mcp.example.com",
    MCP_HTTP_ALLOWED_ORIGINS: "https://app.example.com/",
  });
  const authorization = `Bearer ${TOKEN}`;
  try {
    assert.equal((await post(server.port, { authorization, origin: "https://other.example" })).status, 403);
    assert.equal((await post(server.port, { authorization, host: "other.example" })).status, 403);
    const allowed = { host: "MCP.example.com:443", origin: "https://app.example.com" };
    assert.equal((await post(server.port, allowed)).status, 401);
    assert.equal((await post(server.port, { ...allowed, authorization })).status, 200);
  } finally {
    await server.stop();
  }
});

test("the CLI exits before listening when remote callers would need no token", async () => {
  for (const extra of [{ MCP_HTTP_HOST: "0.0.0.0" }, { MCP_HTTP_ALLOWED_HOSTS: "mcp.example.com" }, { MCP_HTTP_HOST: "0.0.0.0", MCP_HTTP_TOKEN: "short" }, { MCP_HTTP_TOKEN: "" }]) {
    const server = await start(extra);
    try {
      assert.equal(server.port, undefined);
      assert.equal(await server.exited, 1);
      assert.match(server.log(), /MCP_HTTP_TOKEN (is required|must have)/);
      assert.doesNotMatch(server.log(), /short/);
    } finally {
      await server.stop();
    }
  }
});

test("health checks answer without a token and other paths stay 404", async () => {
  const server = await start({ MCP_HTTP_TOKEN: TOKEN });
  try {
    assert.equal((await post(server.port, {}, "/healthz")).status, 200);
    assert.equal((await post(server.port, {}, "/other")).status, 404);
  } finally {
    await server.stop();
  }
});

// Listening on every address opens a firewall prompt on Windows.
test("a server on every address accepts any Host with the token", { skip: process.platform === "win32" }, async () => {
  const server = await start({ MCP_HTTP_HOST: "0.0.0.0", MCP_HTTP_TOKEN: TOKEN });
  try {
    assert.equal((await post(server.port, { host: "mcp.example.com" })).status, 401);
    assert.equal((await post(server.port, { host: "mcp.example.com", authorization: `Bearer ${TOKEN}` })).status, 200);
  } finally {
    await server.stop();
  }
});

test("only loopback addresses start without a token", () => {
  for (const host of [undefined, "", " ", "127.0.0.1", "127.0.0.2", "::1", "localhost", "LOCALHOST"]) {
    assert.equal(readHttpSettings({ MCP_HTTP_HOST: host }).token, undefined);
  }
  for (const host of ["0.0.0.0", "::", "192.0.2.10", "example.com", "127.0.0.1.example.com", "127.evil", "0", "::ffff:127.0.0.1"]) {
    assert.throws(() => readHttpSettings({ MCP_HTTP_HOST: host }), /MCP_HTTP_TOKEN is required/, host);
    assert.equal(readHttpSettings({ MCP_HTTP_HOST: host, MCP_HTTP_TOKEN: TOKEN }).token, TOKEN);
  }
});

test("a token which is empty, blank, short or not a header value is a startup error", () => {
  for (const token of ["", " ", "fifteen-chars-x", `${TOKEN}\n`, `Bearer ${TOKEN}`, "příliš-dlouhé-heslo"]) {
    assert.throws(() => readHttpSettings({ MCP_HTTP_TOKEN: token }), /MCP_HTTP_TOKEN must have/);
  }
});

test("wildcards and malformed entries in the allow lists are startup errors", () => {
  for (const host of ["https://mcp.example.com", "*", "*.example.com", '"mcp.example.com"', "mcp.example.com;b.example.com", "${MCP_PUBLIC_HOST}", ".example.com"]) {
    assert.throws(() => readHttpSettings({ MCP_HTTP_TOKEN: TOKEN, MCP_HTTP_ALLOWED_HOSTS: host }), /ALLOWED_HOSTS/, host);
  }
  for (const origin of ["*", "https://*.example.com", "null", "app.example.com", "https://${HOST}", "https://a.example;b.example", "file:///x"]) {
    assert.throws(() => readHttpSettings({ MCP_HTTP_ALLOWED_ORIGINS: origin }), /ALLOWED_ORIGINS/, origin);
  }
});

test("another loopback address accepts its own name", () => {
  const settings = readHttpSettings({ MCP_HTTP_HOST: "127.0.0.2" });
  assert.equal(refuse({ host: "127.0.0.2:3000" }, settings), undefined);
  assert.equal(refuse({ host: "127.0.0.3:3000" }, settings).status, 403);
});

test("a server on another address checks Host once names are listed", () => {
  const settings = readHttpSettings({ MCP_HTTP_HOST: "0.0.0.0", MCP_HTTP_TOKEN: TOKEN, MCP_HTTP_ALLOWED_HOSTS: "mcp.example.com" });
  const authorization = `Bearer ${TOKEN}`;
  assert.equal(refuse({ host: "mcp.example.com", authorization }, settings), undefined);
  assert.equal(refuse({ host: "other.example", authorization }, settings).status, 403);
});

test("an IPv6 address is accepted as Host, with or without brackets in the setting", () => {
  const authorization = `Bearer ${TOKEN}`;
  for (const host of ["2001:db8::10", "[2001:DB8::10]"]) {
    const settings = readHttpSettings({ MCP_HTTP_HOST: host, MCP_HTTP_TOKEN: TOKEN, MCP_HTTP_ALLOWED_HOSTS: "mcp.example.com" });
    assert.equal(refuse({ host: "[2001:db8::10]:3000", authorization }, settings), undefined, host);
  }
  assert.equal(readHttpSettings({ MCP_HTTP_HOST: "[::1]" }).host, "::1");
  // Interface names are case-sensitive on Linux.
  assert.equal(readHttpSettings({ MCP_HTTP_HOST: "fe80::1%enP2p1s0", MCP_HTTP_TOKEN: TOKEN }).host, "fe80::1%enP2p1s0");
});

test("the address 0.9.2 printed still works on this machine", () => {
  assert.equal(refuse({ host: "0.0.0.0:3000" }, readHttpSettings({})), undefined);
});

test("a browser extension can be listed as an origin", () => {
  for (const origin of ["chrome-extension://mjkdhmanhieepmledicnpjbingmedcmd", "vscode-webview://0a1b2c", "tauri://localhost"]) {
    const settings = readHttpSettings({ MCP_HTTP_ALLOWED_ORIGINS: origin });
    assert.equal(refuse({ host: "localhost:3000", origin }, settings), undefined, origin);
    assert.equal(refuse({ host: "localhost:3000", origin: "null" }, settings).status, 403);
  }
});

test("a public web origin needs a token, a local one does not", () => {
  for (const origin of ["https://app.example.com", "http://192.0.2.10:8080"]) {
    assert.throws(() => readHttpSettings({ MCP_HTTP_ALLOWED_ORIGINS: origin }), /MCP_HTTP_TOKEN is required.*MCP_HTTP_ALLOWED_ORIGINS/, origin);
  }
  assert.equal(readHttpSettings({ MCP_HTTP_ALLOWED_ORIGINS: "http://localhost:5173,http://[::1]:5173" }).token, undefined);
});

test("MCP_HTTP_PATH must be a path that clients can reach", async () => {
  for (const path of ["mcp", "/healthz", "/healthz/", "/mcp?x=1", "/mcp#x"]) {
    assert.throws(() => readHttpSettings({ MCP_HTTP_PATH: path }), /MCP_HTTP_PATH/, path);
  }
  assert.equal(readHttpSettings({ MCP_HTTP_PATH: "/tools/mcp/" }).path, "/tools/mcp");
  const server = await start({ MCP_HTTP_PATH: "/" });
  try {
    await listSites(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/`)));
    assert.equal((await post(server.port, {}, "/healthz")).status, 200);
  } finally {
    await server.stop();
  }
});

test("an endless body is cut off after the answer", async () => {
  const server = await start({ MCP_HTTP_TOKEN: TOKEN });
  const flood = (path) =>
    new Promise((resolve) => {
      const chunk = Buffer.alloc(65536, "x");
      const req = request({ host: "127.0.0.1", port: server.port, path, method: "POST" });
      const timer = setInterval(() => req.write(chunk), 5);
      const done = (result) => {
        clearInterval(timer);
        clearTimeout(limit);
        req.destroy();
        resolve(result);
      };
      const limit = setTimeout(() => done("still reading"), 3000);
      req.on("response", (res) => res.resume());
      req.on("error", () => done("closed"));
      req.on("close", () => done("closed"));
    });
  try {
    for (const path of ["/mcp", "/healthz", "/other"]) assert.equal(await flood(path), "closed", path);
  } finally {
    await server.stop();
  }
});

test("IPv6 loopback names and a missing Host", () => {
  const settings = readHttpSettings({ MCP_HTTP_HOST: "::1" });
  assert.equal(refuse({ host: "[::1]:3000" }, settings), undefined);
  assert.equal(refuse({}, settings).status, 403);
});

test("stdio stays the default and ignores the HTTP settings", async () => {
  const env = environment({ MCP_HTTP_HOST: "0.0.0.0" });
  await listSites(new StdioClientTransport({ command: process.execPath, args: [CLI], env, stderr: "ignore" }));
});
