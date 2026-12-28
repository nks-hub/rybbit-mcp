import assert from "node:assert/strict";
import { test } from "node:test";
import { connect } from "./helpers.mjs";

/** A site with `total` sessions, paged like the Rybbit server. */
const site = (total, row) => ({ query }) => {
  const start = (Number(query.page) - 1) * Number(query.limit);
  const length = Math.max(0, Math.min(Number(query.limit), total - start));
  return { data: Array.from({ length }, (_, i) => row(start + i)) };
};

test("list_sessions stops looking for an IP that is not there", async () => {
  const mcp = await connect(site(1_000_000, (i) => ({ session_id: `s${i}`, ip: "192.0.2.1" })));
  try {
    const res = await mcp.call("rybbit_list_sessions", { siteId: 1, ip: "198.51.100.7" });
    assert.equal(mcp.requests.length, 25);
    assert.deepEqual(res.structuredContent.data, []);
    assert.match(res.structuredContent.note, /newest 5000 sessions/);
  } finally {
    await mcp.close();
  }
});

test("list_sessions finds an IP on a later page and adds no note when it read everything", async () => {
  const mcp = await connect(site(450, (i) => ({ session_id: `s${i}`, ip: i === 449 ? "198.51.100.7" : "192.0.2.1" })));
  try {
    const { structuredContent } = await mcp.call("rybbit_list_sessions", { siteId: 1, ip: "198.51.100" });
    assert.deepEqual(structuredContent.data.map((s) => s.session_id), ["s449"]);
    assert.equal(structuredContent.scannedPages, 3);
    assert.equal(structuredContent.note, undefined);
  } finally {
    await mcp.close();
  }
});

test("list_users by duration says when it did not read every session", async () => {
  const mcp = await connect(site(6000, (i) => ({ user_id: `d${i % 3}`, identified_user_id: `u${i % 3}`, session_duration: 1 })));
  try {
    const { structuredContent } = await mcp.call("rybbit_list_users", { siteId: 1, sortBy: "duration" });
    assert.equal(structuredContent.totalCount, 3);
    assert.match(structuredContent.note, /newest 5000 sessions/);
  } finally {
    await mcp.close();
  }
});

test("list_users by duration applies the search", async () => {
  const names = ["Alice", "Bob", "Malice"];
  const mcp = await connect(site(3, (i) => ({ user_id: `device${i}`, identified_user_id: `id${i}`, session_duration: i, traits: { username: names[i], email: `${i}@example.com` } })));
  try {
    const ids = async (args) =>
      (await mcp.call("rybbit_list_users", { siteId: 1, sortBy: "duration", ...args })).structuredContent.data.map((u) => u.identified_user_id);
    assert.deepEqual(await ids({ search: "ALICE" }), ["id2", "id0"]);
    assert.deepEqual(await ids({ search: "1@", searchField: "email" }), ["id1"]);
    assert.deepEqual(await ids({ search: "device0", searchField: "user_id" }), ["id0"]);
  } finally {
    await mcp.close();
  }
});
