import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, mock, test } from "node:test";
import { RybbitClient } from "../build/client.js";

let server;
let baseUrl;
let answer;
const seen = [];

before(async () => {
  server = createServer((req, res) => {
    seen.push(req.url);
    answer(req, res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const timeout = AbortSignal.timeout;
  mock.method(AbortSignal, "timeout", () => timeout.call(AbortSignal, 200));
});
after(() => {
  mock.restoreAll();
  server.closeAllConnections();
  server.close();
});

const stall = (req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.write('{"data":[');
};

test("a response whose body never ends times out", { timeout: 5000 }, async () => {
  answer = stall;
  await assert.rejects(new RybbitClient({ baseUrl, apiKey: "k" }).get("/version"), /Request timed out after 30s/);
});

test("a login that never answers times out", { timeout: 5000 }, async () => {
  answer = () => {};
  const client = new RybbitClient({ baseUrl, email: "a@example.com", password: "p" });
  await assert.rejects(client.get("/version"), /Request timed out after 30s/);
});

test("a refused API key is not sent twice", async () => {
  answer = (req, res) => res.writeHead(401).end();
  seen.length = 0;
  await assert.rejects(new RybbitClient({ baseUrl, apiKey: "k", email: "a@example.com", password: "p" }).get("/version"), /401/);
  assert.deepEqual(seen, ["/api/version"]);
});

test("an expired login session is renewed once", async () => {
  let logins = 0;
  answer = (req, res) => {
    if (req.url.endsWith("/sign-in/email")) {
      logins++;
      return res.writeHead(200, { "set-cookie": `better-auth.session_token=${logins}; Path=/` }).end("{}");
    }
    const valid = req.headers.cookie === "better-auth.session_token=2";
    res.writeHead(valid ? 200 : 401, { "content-type": "application/json" }).end('{"version":"1"}');
  };
  const client = new RybbitClient({ baseUrl, email: "a@example.com", password: "p" });
  assert.deepEqual(await client.get("/version"), { version: "1" });
  assert.equal(logins, 2);
});
