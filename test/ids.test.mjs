import assert from "node:assert/strict";
import { test } from "node:test";
import { backend } from "./fixtures.mjs";
import { connect } from "./helpers.mjs";

const VALID = { funnelId: "7", sessionId: "s1", userId: "u1", organizationId: "org1" };

/** Smallest arguments that satisfy the required part of a tool's input schema. */
function sample(schema, name) {
  if (name in VALID) return VALID[name];
  if (schema.anyOf) return sample(schema.anyOf[0], name);
  if (schema.enum) return schema.enum[0];
  if (schema.type === "number" || schema.type === "integer") return 1;
  if (schema.type === "boolean") return true;
  if (schema.type === "array") return Array.from({ length: schema.minItems ?? 1 }, () => sample(schema.items, ""));
  if (schema.type === "object") return requiredArgs(schema);
  return "x";
}

function requiredArgs(schema) {
  return Object.fromEntries((schema.required ?? []).map((name) => [name, sample(schema.properties[name], name)]));
}

test("no tool sends a request when an ID would change the path", async () => {
  const mcp = await connect(backend);
  try {
    const { tools } = await mcp.listTools();
    let checked = 0;
    for (const { name, inputSchema } of tools) {
      const ids = ["siteId", "funnelId", "sessionId", "organizationId"].filter((id) => inputSchema.properties?.[id]);
      if (inputSchema.properties?.userId && name === "rybbit_get_user") ids.push("userId");
      for (const id of ids) {
        for (const value of ["", " ", ".", ".."]) {
          const before = mcp.requests.length;
          // Without a setting to change, update_site_config answers before it uses the ID.
          const extra = name === "rybbit_update_site_config" ? { name: "x" } : {};
          const res = await mcp.call(name, { ...requiredArgs(inputSchema), ...extra, [id]: value });
          assert.equal(res.isError, true, `${name} ${id}=${JSON.stringify(value)}`);
          assert.equal(mcp.requests.length, before, `${name} ${id}=${JSON.stringify(value)} sent a request`);
          checked++;
        }
      }
    }
    assert.ok(checked > 100, `only ${checked} combinations`);
  } finally {
    await mcp.close();
  }
});

test("an ID with reserved characters stays one path segment", async () => {
  const mcp = await connect(() => ({ data: { user_id: "x" } }));
  try {
    for (const userId of ["a/b?x#y", "../../organizations", "jan+1@example.com", "50%"]) {
      await mcp.call("rybbit_get_user", { siteId: 5, userId });
      const { path, query } = mcp.requests.at(-1);
      assert.equal(path, `/sites/5/users/${encodeURIComponent(userId)}`);
      assert.deepEqual(query, {});
    }
  } finally {
    await mcp.close();
  }
});

test("update_goal sends siteId in the body only when it is numeric", async () => {
  const mcp = await connect(() => ({ success: true }));
  const goal = { goalId: 3, goalType: "path", config: { pathPattern: "/" } };
  try {
    await mcp.call("rybbit_update_goal", { siteId: "12", ...goal });
    assert.equal(mcp.requests[0].body.siteId, 12);
    await mcp.call("rybbit_update_goal", { siteId: "12ab34", ...goal });
    assert.equal("siteId" in mcp.requests[1].body, false);
  } finally {
    await mcp.close();
  }
});

test("get_site_id reads a wrapped organization list and skips sites without a domain", async () => {
  const sites = [{ id: "1", domain: "example.com", name: "Example" }, { id: "2", domain: "", name: "App" }, { id: "3", domain: null, name: "Old" }];
  const mcp = await connect(() => ({ data: [{ id: "org1", name: "Demo Org", sites }] }));
  try {
    const res = await mcp.call("rybbit_get_site_id", { domain: "www.example.com" });
    assert.deepEqual(res.structuredContent.matches.map((m) => m.siteId), ["1"]);
    const empty = await mcp.call("rybbit_get_site_id", { domain: " " }).catch(() => ({ isError: true }));
    assert.equal(empty.isError, true);
  } finally {
    await mcp.close();
  }
});

test("describe_dimension does not know names inherited from Object", async () => {
  const mcp = await connect(backend);
  try {
    const unknown = await mcp.call("rybbit_describe_dimension", { parameter: "no_such_dimension" });
    const inherited = await mcp.call("rybbit_describe_dimension", { parameter: "constructor" });
    assert.equal(inherited.text, unknown.text.replaceAll("no_such_dimension", "constructor"));
  } finally {
    await mcp.close();
  }
});
