import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.js";
import { canonicalJson, sha256Hex, validateIngestPayload } from "../src/core.js";

const schema = await readFile(new URL("../migrations/0001_initial.sql", import.meta.url), "utf8") + "\n" + await readFile(new URL("../migrations/0002_product_catalog.sql", import.meta.url), "utf8");

class MockStatement {
  constructor(db, sql) {
    this.db = db;
    this.sql = sql;
    this.args = [];
  }
  bind(...args) { this.args = args; return this; }
  async first() { return this.db.prepare(this.sql).get(...this.args) ?? null; }
  async all() { return { results: this.db.prepare(this.sql).all(...this.args) }; }
  async run() {
    const result = this.db.prepare(this.sql).run(...this.args);
    return { meta: { changes: Number(result.changes) } };
  }
}

class MockD1 {
  constructor() {
    this.sqlite = new DatabaseSync(":memory:");
    this.sqlite.exec(schema);
  }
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

const env = () => ({
  DB: new MockD1(),
  READ_TOKEN: "read-test-token",
  WRITE_TOKEN: "write-test-token",
  SITES_TEST_TOKEN: "sites-test-token",
});

async function call(appEnv, path, { method = "GET", token, body } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  return worker.fetch(new Request(`https://worker.test${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  }), appEnv);
}

function sample(platform, orderId, batchId, title) {
  return {
    schema_version: 1,
    platform,
    batch_id: batchId,
    previous_cursor: null,
    next_cursor: `${platform}-cursor-1`,
    orders: [{
      order_id: orderId,
      status: "paid",
      created_at: "2026-11-30T10:00:00+08:00",
      source_updated_at: "2026-11-30T10:00:00+08:00",
      paid_at: null,
      total_amount_minor: 2599,
      paid_amount_minor: 2599,
      refund_amount_minor: 0,
      currency: "CNY",
      items_complete: true,
      items: [{
        item_id: `${platform}-line-1`,
        sku_id: "SKU-SAME",
        title,
        specification: "2m",
        quantity: 1,
        unit_price_minor: 2599,
        line_total_minor: 2599,
        status: "normal",
      }],
    }],
  };
}

test("Worker auth, ingest idempotency, order search, platform isolation, sync status and calculation", async () => {
  const appEnv = env();

  const health = await call(appEnv, "/healthz");
  assert.equal(health.status, 200);
  assert.equal((await health.json()).marker, "WORKER_HTTPS_REACHABLE_2026");

  const readiness = await call(appEnv, "/readyz");
  assert.equal(readiness.status, 200);
  assert.equal((await readiness.json()).database, "reachable");

  const missingDbEnv = { ...appEnv, DB: undefined };
  const missingDb = await call(missingDbEnv, "/readyz");
  assert.equal(missingDb.status, 503);
  assert.equal((await missingDb.json()).error.code, "DATABASE_NOT_CONFIGURED");

  assert.equal((await call(appEnv, "/api/v1/orders")).status, 401);
  assert.equal((await call(appEnv, "/api/v1/ingest", { method: "POST", body: sample("taobao", "O-1", "B-1", "Cable") })).status, 401);
  // The two production credentials must not be interchangeable.
  assert.equal((await call(appEnv, "/api/v1/orders", { token: "write-test-token" })).status, 401);
  assert.equal((await call(appEnv, "/api/v1/ingest", {
    method: "POST", token: "read-test-token", body: sample("taobao", "O-1", "B-1", "Cable")
  })).status, 401);

  const taobao = sample("taobao", "O-1", "B-1", "Taobao cable");
  const first = await call(appEnv, "/api/v1/ingest", { method: "POST", token: "write-test-token", body: taobao });
  assert.equal(first.status, 200);
  const firstJson = await first.json();
  assert.equal(firstJson.orders_inserted, 1);
  assert.equal(firstJson.items_inserted, 1);

  const replay = await call(appEnv, "/api/v1/ingest", { method: "POST", token: "write-test-token", body: taobao });
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).replayed, true);

  // A new batch containing unchanged records must not create duplicate rows.
  const sameRecordsNewBatch = structuredClone(taobao);
  sameRecordsNewBatch.batch_id = "B-1b";
  sameRecordsNewBatch.previous_cursor = "taobao-cursor-1";
  sameRecordsNewBatch.next_cursor = "taobao-cursor-1b";
  const unchanged = await call(appEnv, "/api/v1/ingest", {
    method: "POST", token: "write-test-token", body: sameRecordsNewBatch
  });
  assert.equal(unchanged.status, 200);
  const unchangedJson = await unchanged.json();
  assert.equal(unchangedJson.orders_inserted, 0);
  assert.equal(unchangedJson.orders_unchanged, 1);
  assert.equal(unchangedJson.items_inserted, 0);
  assert.equal(unchangedJson.items_unchanged, 1);

  const expandedSnapshot = structuredClone(taobao);
  expandedSnapshot.batch_id = "B-1c";
  expandedSnapshot.previous_cursor = "taobao-cursor-1b";
  expandedSnapshot.next_cursor = "taobao-cursor-1c";
  expandedSnapshot.orders[0].items.push({
    item_id: "line-2", sku_id: "SKU-EXTRA", title: "Extra item", specification: "single",
    quantity: 1, unit_price_minor: 100, line_total_minor: 100, status: "normal"
  });
  const expanded = await call(appEnv, "/api/v1/ingest", { method: "POST", token: "write-test-token", body: expandedSnapshot });
  assert.equal((await expanded.json()).items_inserted, 1);

  const trimmedSnapshot = structuredClone(taobao);
  trimmedSnapshot.batch_id = "B-1d";
  trimmedSnapshot.previous_cursor = "taobao-cursor-1c";
  trimmedSnapshot.next_cursor = "taobao-cursor-1d";
  const trimmed = await call(appEnv, "/api/v1/ingest", { method: "POST", token: "write-test-token", body: trimmedSnapshot });
  assert.equal((await trimmed.json()).items_removed_from_snapshot, 1);

  const alteredSameBatch = structuredClone(taobao);
  alteredSameBatch.orders[0].items[0].title = "Tampered title";
  const conflict = await call(appEnv, "/api/v1/ingest", { method: "POST", token: "write-test-token", body: alteredSameBatch });
  assert.equal(conflict.status, 409);

  // Same order ID and SKU are allowed on another platform; item grouping must not collide.
  const jd = sample("jd", "O-1", "B-2", "JD cable");
  const jdIngest = await call(appEnv, "/api/v1/ingest", { method: "POST", token: "write-test-token", body: jd });
  assert.equal(jdIngest.status, 200);

  const pdd = sample("pdd", "O-1", "B-3", "PDD cable");
  // Unknown refund data stays NULL; it must not be silently counted as zero.
  pdd.orders[0].refund_amount_minor = null;
  const pddIngest = await call(appEnv, "/api/v1/ingest", { method: "POST", token: "write-test-token", body: pdd });
  assert.equal(pddIngest.status, 200);

  const stalePdd = sample("pdd", "O-1", "B-4-OLD", "Old PDD title");
  stalePdd.previous_cursor = "pdd-cursor-1";
  stalePdd.next_cursor = "pdd-cursor-old";
  stalePdd.orders[0].source_updated_at = "2026-11-29T10:00:00+08:00";
  const stalePddIngest = await call(appEnv, "/api/v1/ingest", { method: "POST", token: "write-test-token", body: stalePdd });
  assert.equal(stalePddIngest.status, 200);
  const stalePddJson = await stalePddIngest.json();
  assert.equal(stalePddJson.orders_stale_ignored, 1);
  assert.equal(stalePddJson.items_stale_ignored, 1);

  const wrongCursorBatch = sample("pdd", "O-2", "B-5-WRONG-CURSOR", "Should not be ingested");
  wrongCursorBatch.previous_cursor = "not-the-current-cursor";
  const wrongCursorResponse = await call(appEnv, "/api/v1/ingest", { method: "POST", token: "write-test-token", body: wrongCursorBatch });
  assert.equal(wrongCursorResponse.status, 409);
  assert.equal((await wrongCursorResponse.json()).error.code, "SYNC_CURSOR_CONFLICT");

  const orders = await call(appEnv, "/api/v1/orders?limit=10", { token: "read-test-token" });
  assert.equal(orders.status, 200);
  const orderJson = await orders.json();
  assert.equal(orderJson.count, 3);
  const taobaoResult = orderJson.orders.find((o) => o.platform === "taobao");
  const jdResult = orderJson.orders.find((o) => o.platform === "jd");
  const pddResult = orderJson.orders.find((o) => o.platform === "pdd");
  assert.equal(taobaoResult.items[0].title, "Taobao cable");
  assert.equal(jdResult.items[0].title, "JD cable");
  assert.equal(pddResult.items[0].title, "PDD cable");

  const pageOne = await call(appEnv, "/api/v1/orders?limit=1", { token: "read-test-token" });
  const pageOneJson = await pageOne.json();
  assert.equal(pageOneJson.count, 1);
  assert.ok(pageOneJson.next_cursor);
  const pageTwo = await call(appEnv, `/api/v1/orders?limit=1&cursor=${encodeURIComponent(pageOneJson.next_cursor)}`, { token: "read-test-token" });
  const pageTwoJson = await pageTwo.json();
  assert.equal(pageTwoJson.count, 1);
  assert.notEqual(pageOneJson.orders[0].platform, pageTwoJson.orders[0].platform);
  const mismatch = await call(appEnv, `/api/v1/orders?platform=pdd&cursor=${encodeURIComponent(pageOneJson.next_cursor)}`, { token: "read-test-token" });
  assert.equal(mismatch.status, 400);
  assert.equal((await mismatch.json()).error.code, "CURSOR_FILTER_MISMATCH");

  const pddDetail = await call(appEnv, "/api/v1/orders/pdd/O-1", { token: "read-test-token" });
  assert.equal(pddDetail.status, 200);
  assert.equal((await pddDetail.json()).order.items[0].title, "PDD cable");

  const filtered = await call(appEnv, "/api/v1/orders?platform=pdd&status=paid", { token: "read-test-token" });
  assert.equal((await filtered.json()).count, 1);

  const search = await call(appEnv, "/api/v1/orders?q=JD%20cable", { token: "read-test-token" });
  assert.equal((await search.json()).count, 1);

  const stats = await call(appEnv, "/api/v1/stats", { token: "read-test-token" });
  assert.equal(stats.status, 200);
  const statsJson = await stats.json();
  assert.equal(statsJson.summary.order_count, 3);
  assert.equal(statsJson.summary.orders_with_complete_net_amount, 2);
  assert.equal(statsJson.summary.known_net_paid_minor, 5198);
  assert.equal(statsJson.summary.orders_with_refund_amount, 2);
  assert.equal(statsJson.by_platform.length, 3);

  const sync = await call(appEnv, "/api/v1/sync/status", { token: "read-test-token" });
  const syncJson = await sync.json();
  assert.equal(syncJson.sync_state.length, 3);

  const calc = await call(appEnv, "/api/v1/calculate", {
    method: "POST",
    token: "read-test-token",
    body: {
      items: [{ unit_price_minor: 10000, quantity: 1 }],
      discounts: [
        { id: "store", label: "Store 20", kind: "fixed", value: 2000, stack_group: "store", priority: 10 },
        { id: "platform", label: "Platform 10%", kind: "percent", value: 1000, stack_group: "platform", priority: 20 },
      ],
    },
  });
  assert.equal(calc.status, 200);
  const calcJson = await calc.json();
  assert.equal(calcJson.payable_minor, 7200);

  const egressUnauthorized = await call(appEnv, "/api/test/sites-egress");
  assert.equal(egressUnauthorized.status, 401);
  const egressWrongToken = await call(appEnv, "/api/test/sites-egress", { token: "wrong-sites-token" });
  assert.equal(egressWrongToken.status, 401);
  const egressOk = await call(appEnv, "/api/test/sites-egress", { token: "sites-test-token" });
  assert.equal(egressOk.status, 200);
  assert.equal((await egressOk.json()).authorization, "bearer_verified");
});


test("stale processing batches can be reclaimed without duplicate writes", async () => {
  const appEnv = env();
  const payload = sample("pdd", "STALE-ORDER", "STALE-BATCH", "Stale order item");
  const normalized = validateIngestPayload(payload);
  const requestHash = await sha256Hex(canonicalJson(normalized));
  appEnv.DB.sqlite.prepare(
    `INSERT INTO ingest_batches
     (idempotency_key, platform, batch_id, request_hash, status, attempt_count, created_at_utc, updated_at_utc)
     VALUES (?, ?, ?, ?, 'processing', 1, ?, ?)`
  ).run("pdd:STALE-BATCH", "pdd", "STALE-BATCH", requestHash, new Date().toISOString(), new Date().toISOString());

  const active = await call(appEnv, "/api/v1/ingest", { method: "POST", token: "write-test-token", body: payload });
  assert.equal(active.status, 409);
  assert.equal((await active.json()).error.code, "BATCH_IN_PROGRESS");

  appEnv.DB.sqlite.prepare(
    "UPDATE ingest_batches SET updated_at_utc=? WHERE idempotency_key=?"
  ).run("2026-11-30T00:00:00.000Z", "pdd:STALE-BATCH");
  const reclaimed = await call(appEnv, "/api/v1/ingest", { method: "POST", token: "write-test-token", body: payload });
  assert.equal(reclaimed.status, 200);
  const reclaimedJson = await reclaimed.json();
  assert.equal(reclaimedJson.orders_inserted, 1);
  assert.equal(reclaimedJson.items_inserted, 1);
  const attemptCount = appEnv.DB.sqlite.prepare(
    "SELECT attempt_count FROM ingest_batches WHERE idempotency_key='pdd:STALE-BATCH'"
  ).get().attempt_count;
  assert.equal(attemptCount, 2);

  const count = appEnv.DB.sqlite.prepare(
    "SELECT COUNT(*) AS count FROM orders WHERE platform='pdd' AND platform_order_id='STALE-ORDER'"
  ).get().count;
  assert.equal(count, 1);
});


test("a cursorless batch still records the latest sync timestamp and batch ID", async () => {
  const appEnv = env();
  const payload = sample("jd", "CURSORLESS-ORDER", "CURSORLESS-BATCH", "Cursorless item");
  payload.next_cursor = null;
  const response = await call(appEnv, "/api/v1/ingest", { method: "POST", token: "write-test-token", body: payload });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.next_cursor_saved, false);
  const state = appEnv.DB.sqlite.prepare("SELECT cursor_value, last_batch_id, last_synced_at_utc FROM sync_state WHERE platform='jd'").get();
  assert.equal(state.cursor_value, null);
  assert.equal(state.last_batch_id, "CURSORLESS-BATCH");
  assert.ok(state.last_synced_at_utc);
});