import test from "node:test";
import assert from "node:assert/strict";
import { handleYuantoutaoMcp } from "../src/yuantoutao-mcp.js";

const env = {
  READ_TOKEN: "read-test-token",
  YUANTOUTAO_API_KEY: "ak-test-secret",
};
const requireAuth = (request, values, name) => {
  const expected = values[name];
  return request.headers.get("authorization") === `Bearer ${expected}`
    ? null
    : new Response(JSON.stringify({ error: { code: "UNAUTHORIZED" } }), { status: 401 });
};
const makeRequest = (rpc, headers = {}) => new Request("https://worker.test/mcp/yuantoutao", {
  method: "POST",
  headers: {
    authorization: "Bearer read-test-token",
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...headers,
  },
  body: JSON.stringify(rpc),
});

test("Yuantoutao MCP bridge requires the private Site read token", async () => {
  const response = await handleYuantoutaoMcp(
    makeRequest({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, { authorization: "Bearer wrong" }),
    env,
    requireAuth,
  );
  assert.equal(response.status, 401);
});

test("Yuantoutao tools/list is filtered to the read-only allowlist", async () => {
  const originalFetch = globalThis.fetch;
  let upstreamAuthorization = "";
  globalThis.fetch = async (_url, init) => {
    upstreamAuthorization = new Headers(init.headers).get("authorization");
    return new Response(JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      result: { tools: [
        { name: "cps_smart_search", inputSchema: { type: "object" } },
        { name: "cps_compare", inputSchema: { type: "object" } },
        { name: "create_order", inputSchema: { type: "object" } },
        { name: "get_logistics", inputSchema: { type: "object" } },
      ] },
    }), { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "session-1" } });
  };
  try {
    const response = await handleYuantoutaoMcp(
      makeRequest({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      env,
      requireAuth,
    );
    assert.equal(response.status, 200);
    assert.equal(upstreamAuthorization, "Bearer ak-test-secret");
    assert.equal(response.headers.get("mcp-session-id"), "session-1");
    const payload = await response.json();
    assert.deepEqual(payload.result.tools.map((tool) => tool.name), ["cps_smart_search", "cps_compare"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Yuantoutao bridge blocks order and payment tools", async () => {
  const response = await handleYuantoutaoMcp(
    makeRequest({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "create_order", arguments: { product_id: "1" } },
    }),
    env,
    requireAuth,
  );
  assert.equal(response.status, 403);
});

test("Yuantoutao bridge blocks restricted product queries before upstream access", async () => {
  const originalFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => { called = true; return new Response("{}"); };
  try {
    const response = await handleYuantoutaoMcp(
      makeRequest({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "cps_smart_search", arguments: { query: "blocked-category-test" } },
      }),
      env,
      requireAuth,
    );
    assert.equal(response.status, 400);
    assert.equal(called, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
