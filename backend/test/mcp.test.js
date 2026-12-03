import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

const env = { READ_TOKEN: "read-test-token" };
const authHeaders = {
  authorization: "Bearer read-test-token",
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

test("MCP endpoint rejects unauthenticated requests", async () => {
  const response = await worker.fetch(new Request("https://worker.test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    } }),
  }), env);
  assert.equal(response.status, 401);
});

test("MCP endpoint exposes configured read-only shopping search and source-status tools", async () => {
  const response = await worker.fetch(new Request("https://worker.test/mcp", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    } }),
  }), env);

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /application\/json|text\/event-stream/);
  const body = await response.text();
  assert.match(body, /protocolVersion|serverInfo/);

  const toolsResponse = await worker.fetch(new Request("https://worker.test/mcp", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
  }), env);

  assert.equal(toolsResponse.status, 200);
  const toolsBody = await toolsResponse.text();
  assert.match(toolsBody, /search_pdd_products/);
  assert.match(toolsBody, /search_ebay_products/);
  assert.match(toolsBody, /search_products_multi_source/);
  assert.match(toolsBody, /list_shopping_sources/);
  assert.doesNotMatch(toolsBody, /place_order|checkout|purchase|delete_order|write_token/i);
});


test("PDD search rejects restricted product categories before upstream access", async () => {
  for (const query of ["pepper spray", "电子烟", "firearms"]) {
    const response = await worker.fetch(new Request(
      "https://worker.test/api/v1/search/pdd?q=" + encodeURIComponent(query) + "&category=electronics",
      { headers: { authorization: "Bearer read-test-token" } },
    ), env);
    assert.equal(response.status, 400, query);
    const body = await response.json();
    assert.equal(body.error.code, "UNSUPPORTED_PRODUCT_QUERY", query);
  }
});
