import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.js";
import { validateProductOfferPayload } from "../src/core.js";

const schema = await readFile(new URL("../migrations/0001_initial.sql", import.meta.url), "utf8") +
  "\n" + await readFile(new URL("../migrations/0002_product_catalog.sql", import.meta.url), "utf8");

class MockStatement {
  constructor(db, sql) { this.db = db; this.sql = sql; this.args = []; }
  bind(...args) { this.args = args; return this; }
  async first() { return this.db.prepare(this.sql).get(...this.args) ?? null; }
  async all() { return { results: this.db.prepare(this.sql).all(...this.args) }; }
  async run() {
    const result = this.db.prepare(this.sql).run(...this.args);
    return { meta: { changes: Number(result.changes) } };
  }
}
class MockD1 {
  constructor() { this.sqlite = new DatabaseSync(":memory:"); this.sqlite.exec(schema); }
  prepare(sql) { return new MockStatement(this.sqlite, sql); }
  async batch(statements) {
    this.sqlite.exec("BEGIN");
    try {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      this.sqlite.exec("COMMIT");
      return results;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }
}
const env = () => ({ DB: new MockD1(), READ_TOKEN: "read-test-token", WRITE_TOKEN: "write-test-token" });
async function call(appEnv, path, { method = "GET", token, body } = {}) {
  const headers = {};
  if (token) headers.authorization = "Bearer " + token;
  if (body !== undefined) headers["content-type"] = "application/json";
  return worker.fetch(new Request("https://worker.test" + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  }), appEnv);
}
function offer(platform, offerId, overrides = {}) {
  const defaults = {
    platform,
    offer_id: offerId,
    title: "Example Phone 256GB",
    brand: "ExampleBrand",
    model: "Model-X",
    specifications: { color: "Black", storage: "256 GB" },
    package_quantity: 1,
    condition: "new",
    seller: "Example seller",
    seller_type: "unknown",
    product_url: platform === "pdd"
      ? "https://mobile.pinduoduo.com/goods.html?goods_id=1"
      : platform === "taobao"
        ? "https://item.taobao.com/item.htm?id=2"
        : "https://item.jd.com/3.html",
    price_minor: 259900,
    shipping_minor: 0,
    price_kind: "listing",
    price_evidence: "detail_page",
    availability: "in_stock",
    observed_at: "2026-12-03T09:00:00+08:00",
  };
  return { ...defaults, ...overrides };
}
function batch(batchId, offers) { return { schema_version: 1, batch_id: batchId, offers }; }

test("product validation normalizes SKU identity and rejects marketplace URL spoofing", async () => {
  const normalized = await validateProductOfferPayload(batch("validate-1", [
    offer("pdd", "P-1", { specifications: { Storage: "256 GB", Color: "Black" } }),
  ]));
  assert.equal(normalized.offers[0].sku_signature, await validateProductOfferPayload(batch("validate-1", [
    offer("pdd", "P-1", { specifications: { color: "black", storage: "256 gb" } }),
  ])).then((x) => x.offers[0].sku_signature));
  await assert.rejects(
    validateProductOfferPayload(batch("bad-url", [
      offer("pdd", "P-2", { product_url: "https://item.jd.com/3.html" }),
    ])),
    /does not match the declared marketplace/
  );
  await assert.rejects(
    validateProductOfferPayload(batch("bad-price", [
      offer("pdd", "P-3", { price_minor: Number.MAX_SAFE_INTEGER, shipping_minor: 1 }),
    ])),
    /safe integer/
  );
});

test("product ingest is authenticated, idempotent, stale-safe, and searchable", async () => {
  const appEnv = env();
  const payload = batch("products-batch-1", [
    offer("pdd", "P-1", { price_minor: 258000, shipping_minor: 0 }),
    offer("taobao", "T-1", { price_minor: 260000, shipping_minor: 500 }),
    offer("jd", "J-1", { specifications: { color: "White", storage: "512 GB" }, price_minor: 269000, shipping_minor: null }),
    offer("pdd", "P-UNVERIFIED", { brand: null, model: null, specifications: {}, package_quantity: null }),
  ]);

  assert.equal((await call(appEnv, "/api/v1/products/ingest", { method: "POST", body: payload })).status, 401);
  const first = await call(appEnv, "/api/v1/products/ingest", { method: "POST", token: "write-test-token", body: payload });
  assert.equal(first.status, 200);
  const firstJson = await first.json();
  assert.equal(firstJson.offers_inserted, 4);

  const replay = await call(appEnv, "/api/v1/products/ingest", { method: "POST", token: "write-test-token", body: payload });
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).replayed, true);

  const changedSameBatch = structuredClone(payload);
  changedSameBatch.offers[0].price_minor = 1;
  const conflict = await call(appEnv, "/api/v1/products/ingest", { method: "POST", token: "write-test-token", body: changedSameBatch });
  assert.equal(conflict.status, 409);

  const stale = batch("products-batch-stale", [
    offer("pdd", "P-1", { price_minor: 1, observed_at: "2026-12-02T09:00:00+08:00" }),
  ]);
  const staleResponse = await call(appEnv, "/api/v1/products/ingest", { method: "POST", token: "write-test-token", body: stale });
  assert.equal((await staleResponse.json()).offers_stale_ignored, 1);

  const search = await call(appEnv, "/api/v1/products?q=Example", { token: "read-test-token" });
  assert.equal(search.status, 200);
  assert.equal((await search.json()).count, 4);

  const compare = await call(appEnv, "/api/v1/products/compare?q=Example", { token: "read-test-token" });
  assert.equal(compare.status, 200);
  const result = await compare.json();
  assert.equal(result.data_scope, "stored_offer_snapshots_only");
  assert.equal(result.same_sku.length, 1);
  assert.deepEqual(result.same_sku[0].offers.map((x) => x.platform), ["pdd", "taobao"]);
  assert.equal(result.same_sku[0].lowest_observed_total_minor, 258000);
  assert.equal(result.near_matches.length, 1);
  assert.equal(result.near_matches[0].comparable_across_platforms, false);
  assert.equal(result.unverified.length, 1);
  assert.equal(result.unverified[0].identity_quality, "C");
  assert.equal(result.same_sku[0].offers[0].price_evidence, "detail_page");
  assert.equal(result.same_sku[0].offers[1].observed_total_minor, 260500);

  assert.equal((await call(appEnv, "/api/v1/products?q=Example")).status, 401);
  assert.equal((await call(appEnv, "/api/v1/products/compare")).status, 401);
  assert.equal((await call(appEnv, "/api/v1/products")).status, 401);
});

test("product filters require a query and reject invalid platforms", async () => {
  const appEnv = env();
  const noQuery = await call(appEnv, "/api/v1/products", { token: "read-test-token" });
  assert.equal(noQuery.status, 400);
  const badPlatform = await call(appEnv, "/api/v1/products?q=phone&platform=other", { token: "read-test-token" });
  assert.equal(badPlatform.status, 400);
});
