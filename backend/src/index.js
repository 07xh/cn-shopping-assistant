import { handleMcpRequest } from "./mcp.js";
import { handleYuantoutaoMcp } from "./yuantoutao-mcp.js";
import { searchEbayProducts } from "./ebay.js";
import { searchPddOpenPlatform } from "./pdd.js";
import {
  calculateDiscounts,
  canonicalJson,
  constantTimeEqual,
  decodePageCursor,
  encodePageCursor,
  isIsoDate,
  jsonResponse,
  sha256Hex,
  validateIngestPayload,
  validateProductOfferPayload,
  MAX_REQUEST_BYTES,
} from "./core.js";

const nowIso = () => new Date().toISOString();
const STALE_PROCESSING_MS = 5 * 60 * 1000;

function error(status, code, message, details = undefined) {
  return jsonResponse({ error: { code, message, ...(details ? { details } : {}) } }, status);
}

function authorized(request, token) {
  if (!token) return false;
  const header = request.headers.get("authorization") ?? "";
  return constantTimeEqual(header, `Bearer ${token}`);
}

function requireAuth(request, env, secretName) {
  if (!env[secretName]) return error(503, "AUTH_NOT_CONFIGURED", `${secretName} is not configured`);
  if (!authorized(request, env[secretName])) return error(401, "UNAUTHORIZED", "A valid Bearer token is required");
  return null;
}

function requireDb(env) {
  return env.DB && typeof env.DB.prepare === "function";
}

async function handleReadiness(env) {
  if (!requireDb(env)) {
    return error(503, "DATABASE_NOT_CONFIGURED", "D1 binding DB is not configured");
  }
  try {
    await env.DB.prepare("SELECT 1 AS ready").first();
    return jsonResponse({ status: "ready", service: "cn-shopping-v1-api", database: "reachable" });
  } catch {
    return error(503, "DATABASE_UNAVAILABLE", "D1 readiness check failed");
  }
}

function normalizeText(value) {
  return String(value ?? "").trim();
}

function sameFields(existing, incoming, fields) {
  if (!existing) return false;
  return fields.every((field) => (existing[field] ?? null) === (incoming[field] ?? null));
}

async function handleIngest(request, env) {
  const authError = requireAuth(request, env, "WRITE_TOKEN");
  if (authError) return authError;
  if (!requireDb(env)) return error(503, "DATABASE_NOT_CONFIGURED", "D1 binding DB is not configured");

  const declaredLength = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_REQUEST_BYTES) {
    return error(413, "PAYLOAD_TOO_LARGE", "Request body exceeds 512 KB");
  }
  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > MAX_REQUEST_BYTES) {
    return error(413, "PAYLOAD_TOO_LARGE", "Request body exceeds 512 KB");
  }

  let rawPayload;
  try {
    rawPayload = JSON.parse(raw);
  } catch {
    return error(400, "INVALID_JSON", "Request body must be valid JSON");
  }

  let payload;
  try {
    payload = validateIngestPayload(rawPayload);
  } catch (e) {
    return error(400, "INVALID_INGEST_PAYLOAD", e.message);
  }

  const requestHash = await sha256Hex(canonicalJson(payload));
  const idempotencyKey = `${payload.platform}:${payload.batch_id}`;
  const timestamp = nowIso();

  let existingBatch = await env.DB.prepare(
    "SELECT idempotency_key, request_hash, status, result_json, updated_at_utc FROM ingest_batches WHERE idempotency_key = ?"
  ).bind(idempotencyKey).first();

  if (existingBatch) {
    if (existingBatch.request_hash !== requestHash) {
      return error(409, "IDEMPOTENCY_KEY_REUSED", "batch_id was already used with a different payload");
    }
    if (existingBatch.status === "completed") {
      let result = {};
      try { result = JSON.parse(existingBatch.result_json ?? "{}"); } catch {}
      return jsonResponse({ ...result, replayed: true });
    }
    const retrySyncState = await env.DB.prepare(
      "SELECT cursor_value FROM sync_state WHERE platform = ?"
    ).bind(payload.platform).first();
    if ((retrySyncState?.cursor_value ?? null) !== payload.previous_cursor) {
      return error(409, "SYNC_CURSOR_CONFLICT", "previous_cursor does not match the latest saved cursor; refresh sync status before retrying");
    }
    const staleProcessing = existingBatch.status === "processing" &&
      Number.isFinite(Date.parse(existingBatch.updated_at_utc)) &&
      Date.now() - Date.parse(existingBatch.updated_at_utc) > STALE_PROCESSING_MS;
    if (existingBatch.status === "processing" && !staleProcessing) {
      return error(409, "BATCH_IN_PROGRESS", "This batch is already being processed");
    }
    const expectedStatus = staleProcessing ? "processing" : "failed";
    const takeover = await env.DB.prepare(
      `UPDATE ingest_batches
       SET status = 'processing', attempt_count = attempt_count + 1,
           last_error = NULL, updated_at_utc = ?
       WHERE idempotency_key = ? AND request_hash = ? AND status = ? AND updated_at_utc = ?`
    ).bind(timestamp, idempotencyKey, requestHash, expectedStatus, existingBatch.updated_at_utc).run();
    if ((takeover.meta?.changes ?? 0) !== 1) {
      return error(409, "BATCH_STATE_CHANGED", "Batch state changed; retry with the same batch_id");
    }
  } else {
    const syncState = await env.DB.prepare(
      "SELECT cursor_value FROM sync_state WHERE platform = ?"
    ).bind(payload.platform).first();
    const currentCursor = syncState?.cursor_value ?? null;
    if (currentCursor !== payload.previous_cursor) {
      return error(409, "SYNC_CURSOR_CONFLICT", "previous_cursor does not match the latest saved cursor; refresh sync status before retrying");
    }
    try {
      await env.DB.prepare(
        `INSERT INTO ingest_batches
         (idempotency_key, platform, batch_id, request_hash, status, attempt_count, created_at_utc, updated_at_utc)
         VALUES (?, ?, ?, ?, 'processing', 1, ?, ?)`
      ).bind(idempotencyKey, payload.platform, payload.batch_id, requestHash, timestamp, timestamp).run();
    } catch {
      existingBatch = await env.DB.prepare(
        "SELECT request_hash, status, result_json, updated_at_utc FROM ingest_batches WHERE idempotency_key = ?"
      ).bind(idempotencyKey).first();
      if (!existingBatch) return error(503, "BATCH_RESERVATION_FAILED", "Could not reserve ingest batch");
      if (existingBatch.request_hash !== requestHash) return error(409, "IDEMPOTENCY_KEY_REUSED", "batch_id was already used with a different payload");
      if (existingBatch.status === "completed") {
        let result = {};
        try { result = JSON.parse(existingBatch.result_json ?? "{}"); } catch {}
        return jsonResponse({ ...result, replayed: true });
      }
      return error(409, "BATCH_IN_PROGRESS", "This batch is already being processed");
    }
  }

  const statements = [];
  const counts = {
    platform: payload.platform,
    batch_id: payload.batch_id,
    orders_received: payload.orders.length,
    orders_inserted: 0,
    orders_updated: 0,
    orders_unchanged: 0,
    items_received: 0,
    items_inserted: 0,
    items_updated: 0,
    items_unchanged: 0,
    items_removed_from_snapshot: 0,
    orders_stale_ignored: 0,
    items_stale_ignored: 0,
  };

  try {
    for (const order of payload.orders) {
      const currentOrder = await env.DB.prepare(
        `SELECT status, created_at, source_updated_at, paid_at, total_amount_minor, paid_amount_minor,
                refund_amount_minor, currency
         FROM orders WHERE platform = ? AND platform_order_id = ?`
      ).bind(payload.platform, order.order_id).first();

      const orderFields = ["status", "created_at", "source_updated_at", "paid_at", "total_amount_minor", "paid_amount_minor", "refund_amount_minor", "currency"];
      const staleSourceRecord = currentOrder && Date.parse(order.source_updated_at) < Date.parse(currentOrder.source_updated_at);
      if (staleSourceRecord) {
        counts.orders_stale_ignored += 1;
        counts.items_stale_ignored += order.items.length;
        continue;
      }
      if (!currentOrder) counts.orders_inserted += 1;
      else if (sameFields(currentOrder, order, orderFields)) counts.orders_unchanged += 1;
      else counts.orders_updated += 1;

      statements.push(env.DB.prepare(
        `INSERT INTO orders
         (platform, platform_order_id, status, created_at, source_updated_at, paid_at, total_amount_minor,
          paid_amount_minor, refund_amount_minor, currency, created_at_utc, updated_at_utc)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(platform, platform_order_id) DO UPDATE SET
           status = excluded.status,
           created_at = excluded.created_at,
           source_updated_at = excluded.source_updated_at,
           paid_at = excluded.paid_at,
           total_amount_minor = excluded.total_amount_minor,
           paid_amount_minor = excluded.paid_amount_minor,
           refund_amount_minor = excluded.refund_amount_minor,
           currency = excluded.currency,
           updated_at_utc = excluded.updated_at_utc
         WHERE excluded.source_updated_at >= orders.source_updated_at
           AND (orders.status IS NOT excluded.status
            OR orders.created_at IS NOT excluded.created_at
            OR orders.source_updated_at IS NOT excluded.source_updated_at
            OR orders.paid_at IS NOT excluded.paid_at
            OR orders.total_amount_minor IS NOT excluded.total_amount_minor
            OR orders.paid_amount_minor IS NOT excluded.paid_amount_minor
            OR orders.refund_amount_minor IS NOT excluded.refund_amount_minor
            OR orders.currency IS NOT excluded.currency)`
      ).bind(
        payload.platform, order.order_id, order.status, order.created_at, order.source_updated_at,
        order.paid_at, order.total_amount_minor, order.paid_amount_minor, order.refund_amount_minor,
        order.currency, timestamp, timestamp
      ));

      for (const item of order.items) {
        counts.items_received += 1;
        const currentItem = await env.DB.prepare(
          `SELECT sku_id, title, specification, quantity, unit_price_minor, line_total_minor, status
           FROM order_items
           WHERE platform = ? AND platform_order_id = ? AND platform_item_id = ?`
        ).bind(payload.platform, order.order_id, item.item_id).first();

        const itemFields = ["sku_id", "title", "specification", "quantity", "unit_price_minor", "line_total_minor", "status"];
        if (!currentItem) counts.items_inserted += 1;
        else if (sameFields(currentItem, item, itemFields)) counts.items_unchanged += 1;
        else counts.items_updated += 1;

        statements.push(env.DB.prepare(
          `INSERT INTO order_items
           (order_pk, platform, platform_order_id, platform_item_id, sku_id, title, specification,
            quantity, unit_price_minor, line_total_minor, status, updated_at_utc)
           VALUES (
             (SELECT id FROM orders WHERE platform = ? AND platform_order_id = ?),
             ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           )
           ON CONFLICT(platform, platform_order_id, platform_item_id) DO UPDATE SET
             sku_id = excluded.sku_id,
             title = excluded.title,
             specification = excluded.specification,
             quantity = excluded.quantity,
             unit_price_minor = excluded.unit_price_minor,
             line_total_minor = excluded.line_total_minor,
             status = excluded.status,
             updated_at_utc = excluded.updated_at_utc
           WHERE order_items.sku_id IS NOT excluded.sku_id
              OR order_items.title IS NOT excluded.title
              OR order_items.specification IS NOT excluded.specification
              OR order_items.quantity IS NOT excluded.quantity
              OR order_items.unit_price_minor IS NOT excluded.unit_price_minor
              OR order_items.line_total_minor IS NOT excluded.line_total_minor
              OR order_items.status IS NOT excluded.status`
        ).bind(
          payload.platform, order.order_id,
          payload.platform, order.order_id, item.item_id, item.sku_id, item.title,
          item.specification, item.quantity, item.unit_price_minor, item.line_total_minor,
          item.status, timestamp
        ));
      }

      if (order.items_complete) {
        const itemIds = order.items.map((item) => item.item_id);
        const itemPlaceholders = itemIds.map(() => "?").join(",");
        const staleCount = await env.DB.prepare(
          `SELECT COUNT(*) AS count FROM order_items
           WHERE platform = ? AND platform_order_id = ?
             AND platform_item_id NOT IN (${itemPlaceholders})`
        ).bind(payload.platform, order.order_id, ...itemIds).first();
        counts.items_removed_from_snapshot += Number(staleCount?.count ?? 0);
        statements.push(env.DB.prepare(
          `DELETE FROM order_items
           WHERE platform = ? AND platform_order_id = ?
             AND platform_item_id NOT IN (${itemPlaceholders})`
        ).bind(payload.platform, order.order_id, ...itemIds));
      }
    }

    const result = {
      status: "ok",
      ...counts,
      next_cursor_saved: payload.next_cursor !== null,
      completed_at: timestamp,
    };

    statements.push(env.DB.prepare(
      `UPDATE ingest_batches
       SET status = 'completed', result_json = ?, last_error = NULL,
           updated_at_utc = ?, completed_at_utc = ?
       WHERE idempotency_key = ? AND request_hash = ? AND status = 'processing'`
    ).bind(JSON.stringify(result), timestamp, timestamp, idempotencyKey, requestHash));

    statements.push(env.DB.prepare(
      `INSERT INTO sync_state (platform, cursor_value, last_batch_id, last_synced_at_utc)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(platform) DO UPDATE SET
         cursor_value = excluded.cursor_value,
         last_batch_id = excluded.last_batch_id,
         last_synced_at_utc = excluded.last_synced_at_utc`
    ).bind(payload.platform, payload.next_cursor, payload.batch_id, timestamp));

    await env.DB.batch(statements);
    return jsonResponse(result);
  } catch (e) {
    try {
      await env.DB.prepare(
        `UPDATE ingest_batches SET status = 'failed', last_error = ?, updated_at_utc = ?
         WHERE idempotency_key = ? AND request_hash = ? AND status = 'processing'`
      ).bind(String(e?.message ?? "unknown error").slice(0, 500), nowIso(), idempotencyKey, requestHash).run();
    } catch {}
    return error(500, "INGEST_FAILED", "Batch was not committed. Retry with the same batch_id and identical payload.");
  }
}

function parseOrderFilters(url) {
  const platform = url.searchParams.get("platform");
  if (platform && !["pdd", "taobao", "jd"].includes(platform)) {
    throw new Error("platform must be pdd, taobao, or jd");
  }
  const q = normalizeText(url.searchParams.get("q"));
  if (q.length > 100) throw new Error("q must be at most 100 characters");
  const status = normalizeText(url.searchParams.get("status"));
  if (status.length > 40) throw new Error("status must be at most 40 characters");
  const fromRaw = url.searchParams.get("from");
  const toRaw = url.searchParams.get("to");
  if (fromRaw && !isIsoDate(fromRaw)) throw new Error("from must be an ISO timestamp");
  if (toRaw && !isIsoDate(toRaw)) throw new Error("to must be an ISO timestamp");
  const from = fromRaw ? new Date(fromRaw).toISOString() : null;
  const to = toRaw ? new Date(toRaw).toISOString() : null;
  if (from && to && from > to) throw new Error("from must be earlier than or equal to to");
  return { platform: platform || null, q, status: status || null, from, to };
}

function orderWhere(filters) {
  const conditions = ["1 = 1"];
  const bindings = [];
  if (filters.platform) { conditions.push("o.platform = ?"); bindings.push(filters.platform); }
  if (filters.status) { conditions.push("o.status = ?"); bindings.push(filters.status); }
  if (filters.from) { conditions.push("o.created_at >= ?"); bindings.push(filters.from); }
  if (filters.to) { conditions.push("o.created_at <= ?"); bindings.push(filters.to); }
  if (filters.q) {
    const escaped = filters.q.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
    conditions.push(`(
      o.platform_order_id LIKE ? ESCAPE '\\'
      OR EXISTS (
        SELECT 1 FROM order_items qi
        WHERE qi.order_pk = o.id
          AND (qi.title LIKE ? ESCAPE '\\' OR qi.sku_id LIKE ? ESCAPE '\\')
      )
    )`);
    bindings.push(`%${escaped}%`, `%${escaped}%`, `%${escaped}%`);
  }
  return { sql: conditions.join(" AND "), bindings };
}

async function handleOrders(request, env, url) {
  const authError = requireAuth(request, env, "READ_TOKEN");
  if (authError) return authError;
  if (!requireDb(env)) return error(503, "DATABASE_NOT_CONFIGURED", "D1 binding DB is not configured");

  let filters;
  try { filters = parseOrderFilters(url); }
  catch (e) { return error(400, "INVALID_FILTER", e.message); }

  const rawLimit = Number(url.searchParams.get("limit") ?? 20);
  if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 100) {
    return error(400, "INVALID_LIMIT", "limit must be an integer from 1 to 100");
  }

  let pageCursor;
  try { pageCursor = decodePageCursor(url.searchParams.get("cursor")); }
  catch (e) { return error(400, "INVALID_CURSOR", e.message); }

  const scope = JSON.stringify(filters);
  if (pageCursor && pageCursor.scope !== scope) {
    return error(400, "CURSOR_FILTER_MISMATCH", "This cursor belongs to a different set of filters; restart pagination without cursor");
  }

  const where = orderWhere(filters);
  const conditions = [where.sql];
  const bindings = [...where.bindings];
  if (pageCursor) {
    conditions.push("(o.created_at < ? OR (o.created_at = ? AND o.id < ?))");
    bindings.push(pageCursor.created_at, pageCursor.created_at, pageCursor.id);
  }

  const orderRows = await env.DB.prepare(
    `SELECT o.id, o.platform, o.platform_order_id, o.status, o.created_at, o.source_updated_at, o.paid_at,
            o.total_amount_minor, o.paid_amount_minor, o.refund_amount_minor, o.currency
     FROM orders o
     WHERE ${conditions.join(" AND ")}
     ORDER BY o.created_at DESC, o.id DESC
     LIMIT ?`
  ).bind(...bindings, rawLimit + 1).all();

  const rows = orderRows.results ?? [];
  const hasMore = rows.length > rawLimit;
  const page = rows.slice(0, rawLimit);
  const itemMap = new Map();

  if (page.length) {
    const ids = page.map((row) => row.id);
    const placeholders = ids.map(() => "?").join(",");
    const itemRows = await env.DB.prepare(
      `SELECT platform, platform_order_id, platform_item_id, sku_id, title, specification,
              quantity, unit_price_minor, line_total_minor, status
       FROM order_items WHERE order_pk IN (${placeholders})
       ORDER BY id ASC`
    ).bind(...ids).all();

    for (const item of itemRows.results ?? []) {
      const itemMapKey = `${item.platform}:${item.platform_order_id}`;
      if (!itemMap.has(itemMapKey)) itemMap.set(itemMapKey, []);
      itemMap.get(itemMapKey).push({
        item_id: item.platform_item_id,
        sku_id: item.sku_id,
        title: item.title,
        specification: item.specification,
        quantity: item.quantity,
        unit_price_minor: item.unit_price_minor,
        line_total_minor: item.line_total_minor,
        status: item.status,
      });
    }
  }

  const results = page.map((row) => ({
    platform: row.platform,
    order_id: row.platform_order_id,
    status: row.status,
    created_at: row.created_at,
    source_updated_at: row.source_updated_at,
    paid_at: row.paid_at,
    total_amount_minor: row.total_amount_minor,
    paid_amount_minor: row.paid_amount_minor,
    refund_amount_minor: row.refund_amount_minor,
    currency: row.currency,
    items: itemMap.get(`${row.platform}:${row.platform_order_id}`) ?? [],
  }));

  const last = page.at(-1);
  return jsonResponse({
    status: "ok",
    count: results.length,
    next_cursor: hasMore && last ? encodePageCursor({ created_at: last.created_at, id: last.id, scope }) : null,
    orders: results,
  });
}

async function handleOrderDetail(request, env, platform, orderId) {
  const authError = requireAuth(request, env, "READ_TOKEN");
  if (authError) return authError;
  if (!requireDb(env)) return error(503, "DATABASE_NOT_CONFIGURED", "D1 binding DB is not configured");
  if (!["pdd", "taobao", "jd"].includes(platform) || !orderId || orderId.length > 128) {
    return error(400, "INVALID_ORDER_REFERENCE", "A supported platform and order ID are required");
  }
  const order = await env.DB.prepare(
    `SELECT id, platform, platform_order_id, status, created_at, source_updated_at, paid_at,
            total_amount_minor, paid_amount_minor, refund_amount_minor, currency
     FROM orders WHERE platform = ? AND platform_order_id = ?`
  ).bind(platform, orderId).first();
  if (!order) return error(404, "ORDER_NOT_FOUND", "Order was not found");
  const itemRows = await env.DB.prepare(
    `SELECT platform_item_id, sku_id, title, specification, quantity,
            unit_price_minor, line_total_minor, status
     FROM order_items WHERE order_pk = ? ORDER BY id ASC`
  ).bind(order.id).all();
  return jsonResponse({
    status: "ok",
    order: {
      platform: order.platform,
      order_id: order.platform_order_id,
      status: order.status,
      created_at: order.created_at,
      source_updated_at: order.source_updated_at,
      paid_at: order.paid_at,
      total_amount_minor: order.total_amount_minor,
      paid_amount_minor: order.paid_amount_minor,
      refund_amount_minor: order.refund_amount_minor,
      currency: order.currency,
      items: (itemRows.results ?? []).map((item) => ({
        item_id: item.platform_item_id,
        sku_id: item.sku_id,
        title: item.title,
        specification: item.specification,
        quantity: item.quantity,
        unit_price_minor: item.unit_price_minor,
        line_total_minor: item.line_total_minor,
        status: item.status,
      })),
    },
  });
}

async function handleStats(request, env, url) {
  const authError = requireAuth(request, env, "READ_TOKEN");
  if (authError) return authError;
  if (!requireDb(env)) return error(503, "DATABASE_NOT_CONFIGURED", "D1 binding DB is not configured");
  let filters;
  try { filters = parseOrderFilters(url); }
  catch (e) { return error(400, "INVALID_FILTER", e.message); }
  const where = orderWhere(filters);
  const summary = await env.DB.prepare(
    `SELECT
       COUNT(*) AS order_count,
       SUM(CASE WHEN paid_amount_minor IS NOT NULL THEN 1 ELSE 0 END) AS orders_with_paid_amount,
       COALESCE(SUM(paid_amount_minor), 0) AS known_paid_amount_minor,
       SUM(CASE WHEN refund_amount_minor IS NOT NULL THEN 1 ELSE 0 END) AS orders_with_refund_amount,
       COALESCE(SUM(refund_amount_minor), 0) AS known_refund_amount_minor,
       SUM(CASE WHEN paid_amount_minor IS NOT NULL AND refund_amount_minor IS NOT NULL THEN 1 ELSE 0 END) AS orders_with_complete_net_amount,
       COALESCE(SUM(CASE WHEN paid_amount_minor IS NOT NULL AND refund_amount_minor IS NOT NULL
         THEN paid_amount_minor - refund_amount_minor ELSE 0 END), 0) AS known_net_paid_minor
     FROM orders o WHERE ${where.sql}`
  ).bind(...where.bindings).first();
  const statuses = await env.DB.prepare(
    `SELECT o.platform, o.status, COUNT(*) AS order_count
     FROM orders o WHERE ${where.sql}
     GROUP BY o.platform, o.status ORDER BY o.platform, o.status`
  ).bind(...where.bindings).all();
  const platforms = await env.DB.prepare(
    `SELECT o.platform, COUNT(*) AS order_count
     FROM orders o WHERE ${where.sql}
     GROUP BY o.platform ORDER BY o.platform`
  ).bind(...where.bindings).all();
  return jsonResponse({
    status: "ok",
    currency: "CNY",
    filters,
    summary: {
      order_count: Number(summary?.order_count ?? 0),
      orders_with_paid_amount: Number(summary?.orders_with_paid_amount ?? 0),
      known_paid_amount_minor: Number(summary?.known_paid_amount_minor ?? 0),
      orders_with_refund_amount: Number(summary?.orders_with_refund_amount ?? 0),
      known_refund_amount_minor: Number(summary?.known_refund_amount_minor ?? 0),
      orders_with_complete_net_amount: Number(summary?.orders_with_complete_net_amount ?? 0),
      known_net_paid_minor: Number(summary?.known_net_paid_minor ?? 0),
      net_amount_completeness: "Only orders with both paid_amount_minor and refund_amount_minor are included in known_net_paid_minor.",
    },
    by_platform: platforms.results ?? [],
    by_status: statuses.results ?? [],
  });
}

async function handleSyncStatus(request, env) {
  const authError = requireAuth(request, env, "READ_TOKEN");
  if (authError) return authError;
  if (!requireDb(env)) return error(503, "DATABASE_NOT_CONFIGURED", "D1 binding DB is not configured");

  const states = await env.DB.prepare(
    "SELECT platform, cursor_value, last_batch_id, last_synced_at_utc FROM sync_state ORDER BY platform"
  ).all();
  const batches = await env.DB.prepare(
    `SELECT platform, batch_id, status, attempt_count, created_at_utc, completed_at_utc
     FROM ingest_batches ORDER BY created_at_utc DESC LIMIT 20`
  ).all();

  return jsonResponse({
    status: "ok",
    sync_state: states.results ?? [],
    recent_batches: batches.results ?? [],
  });
}

async function handleCalculate(request, env) {
  const authError = requireAuth(request, env, "READ_TOKEN");
  if (authError) return authError;
  let input;
  try { input = await request.json(); }
  catch { return error(400, "INVALID_JSON", "Request body must be valid JSON"); }
  try {
    return jsonResponse({ status: "ok", ...calculateDiscounts(input) });
  } catch (e) {
    return error(400, "INVALID_CALCULATION_INPUT", e.message);
  }
}


function productLike(value) {
  return "%" + value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_") + "%";
}

function parseProductFilters(url) {
  const q = normalizeText(url.searchParams.get("q"));
  const brand = normalizeText(url.searchParams.get("brand"));
  const model = normalizeText(url.searchParams.get("model"));
  const platform = normalizeText(url.searchParams.get("platform"));
  if (q.length > 100 || brand.length > 100 || model.length > 160) throw new Error("q, brand, or model exceeds its length limit");
  if (platform && !["pdd", "taobao", "jd"].includes(platform)) throw new Error("platform must be pdd, taobao, or jd");
  if (!q && !brand && !model) throw new Error("provide at least one of q, brand, or model");
  return { q, brand, model, platform: platform || null };
}

function productWhere(filters) {
  const conditions = ["1 = 1"];
  const bindings = [];
  if (filters.platform) { conditions.push("platform = ?"); bindings.push(filters.platform); }
  if (filters.brand) { conditions.push("brand LIKE ? ESCAPE '\\'"); bindings.push(productLike(filters.brand)); }
  if (filters.model) { conditions.push("model LIKE ? ESCAPE '\\'"); bindings.push(productLike(filters.model)); }
  if (filters.q) {
    const like = productLike(filters.q);
    conditions.push("(title LIKE ? ESCAPE '\\' OR brand LIKE ? ESCAPE '\\' OR model LIKE ? ESCAPE '\\')");
    bindings.push(like, like, like);
  }
  return { sql: conditions.join(" AND "), bindings };
}

function presentProductOffer(row) {
  let specifications = {};
  try { specifications = JSON.parse(row.specifications_json ?? "{}"); } catch {}
  const expectedTotal = row.shipping_minor === null ? null : Number(row.price_minor) + Number(row.shipping_minor);
  return {
    platform: row.platform,
    offer_id: row.source_offer_id,
    title: row.title,
    brand: row.brand,
    model: row.model,
    specifications,
    package_quantity: row.package_quantity,
    condition: row.condition,
    seller: row.seller,
    seller_type: row.seller_type,
    product_url: row.product_url,
    currency: "CNY",
    price_minor: row.price_minor,
    shipping_minor: row.shipping_minor,
    observed_total_minor: expectedTotal,
    price_kind: row.price_kind,
    price_evidence: row.price_evidence,
    availability: row.availability,
    observed_at: row.observed_at,
    identity_quality: row.sku_signature ? "A" : row.model_signature ? "B" : "C",
  };
}

async function handleProductIngest(request, env) {
  const authError = requireAuth(request, env, "WRITE_TOKEN");
  if (authError) return authError;
  if (!requireDb(env)) return error(503, "DATABASE_NOT_CONFIGURED", "D1 binding DB is not configured");

  const declaredLength = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_REQUEST_BYTES) {
    return error(413, "PAYLOAD_TOO_LARGE", "Request body exceeds 512 KB");
  }
  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > MAX_REQUEST_BYTES) {
    return error(413, "PAYLOAD_TOO_LARGE", "Request body exceeds 512 KB");
  }

  let rawPayload;
  try { rawPayload = JSON.parse(raw); }
  catch { return error(400, "INVALID_JSON", "Request body must be valid JSON"); }

  let payload;
  try { payload = await validateProductOfferPayload(rawPayload); }
  catch (e) { return error(400, "INVALID_PRODUCT_PAYLOAD", e.message); }

  const requestHash = await sha256Hex(canonicalJson(payload));
  const timestamp = nowIso();
  let batch = await env.DB.prepare(
    "SELECT request_hash, status, result_json, created_at_utc FROM product_ingest_batches WHERE batch_id = ?"
  ).bind(payload.batch_id).first();

  if (batch) {
    if (batch.request_hash !== requestHash) {
      return error(409, "IDEMPOTENCY_KEY_REUSED", "batch_id was already used with a different product payload");
    }
    if (batch.status === "completed") {
      let result = {};
      try { result = JSON.parse(batch.result_json ?? "{}"); } catch {}
      return jsonResponse({ ...result, replayed: true });
    }
    if (batch.status === "processing") {
      const staleProcessing = Number.isFinite(Date.parse(batch.created_at_utc)) &&
        Date.now() - Date.parse(batch.created_at_utc) > STALE_PROCESSING_MS;
      if (!staleProcessing) return error(409, "BATCH_IN_PROGRESS", "This product batch is already being processed");
      const takeover = await env.DB.prepare(
        "UPDATE product_ingest_batches SET created_at_utc = ? WHERE batch_id = ? AND status = 'processing' AND created_at_utc = ?"
      ).bind(timestamp, payload.batch_id, batch.created_at_utc).run();
      if ((takeover.meta?.changes ?? 0) !== 1) return error(409, "BATCH_IN_PROGRESS", "This product batch is already being processed");
    } else {
      const reclaimed = await env.DB.prepare(
        "UPDATE product_ingest_batches SET status = 'processing', result_json = NULL, created_at_utc = ? WHERE batch_id = ? AND status = 'failed'"
      ).bind(timestamp, payload.batch_id).run();
      if ((reclaimed.meta?.changes ?? 0) !== 1) return error(409, "BATCH_IN_PROGRESS", "This product batch is already being processed");
    }
  } else {
    const reserved = await env.DB.prepare(
      "INSERT OR IGNORE INTO product_ingest_batches (batch_id, request_hash, status, created_at_utc) VALUES (?, ?, 'processing', ?)"
    ).bind(payload.batch_id, requestHash, timestamp).run();
    if ((reserved.meta?.changes ?? 0) !== 1) {
      batch = await env.DB.prepare(
        "SELECT request_hash, status, result_json FROM product_ingest_batches WHERE batch_id = ?"
      ).bind(payload.batch_id).first();
      if (batch?.request_hash !== requestHash) return error(409, "IDEMPOTENCY_KEY_REUSED", "batch_id was already used with a different product payload");
      if (batch?.status === "completed") {
        let result = {};
        try { result = JSON.parse(batch.result_json ?? "{}"); } catch {}
        return jsonResponse({ ...result, replayed: true });
      }
      return error(409, "BATCH_IN_PROGRESS", "This product batch is already being processed");
    }
  }

  const statements = [];
  const counts = { offers_received: payload.offers.length, offers_inserted: 0, offers_updated: 0, offers_unchanged: 0, offers_stale_ignored: 0 };
  try {
    for (const offer of payload.offers) {
      const current = await env.DB.prepare(
        `SELECT title, brand, model, model_signature, sku_signature, specifications_json, package_quantity,
                condition, seller, seller_type, product_url, price_minor, shipping_minor, price_kind,
                price_evidence, availability, observed_at
         FROM product_offers WHERE platform = ? AND source_offer_id = ?`
      ).bind(offer.platform, offer.offer_id).first();

      if (current && Date.parse(offer.observed_at) < Date.parse(current.observed_at)) {
        counts.offers_stale_ignored += 1;
        continue;
      }
      const fields = ["title", "brand", "model", "model_signature", "sku_signature", "specifications_json",
        "package_quantity", "condition", "seller", "seller_type", "product_url", "price_minor",
        "shipping_minor", "price_kind", "price_evidence", "availability", "observed_at"];
      if (!current) counts.offers_inserted += 1;
      else if (fields.every((field) => (current[field] ?? null) === (offer[field] ?? null))) counts.offers_unchanged += 1;
      else counts.offers_updated += 1;

      statements.push(env.DB.prepare(
        `INSERT INTO product_offers
         (platform, source_offer_id, title, brand, model, model_signature, sku_signature, specifications_json,
          package_quantity, condition, seller, seller_type, product_url, price_minor, shipping_minor,
          price_kind, price_evidence, availability, observed_at, created_at_utc, updated_at_utc)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(platform, source_offer_id) DO UPDATE SET
           title = excluded.title, brand = excluded.brand, model = excluded.model,
           model_signature = excluded.model_signature, sku_signature = excluded.sku_signature,
           specifications_json = excluded.specifications_json, package_quantity = excluded.package_quantity,
           condition = excluded.condition, seller = excluded.seller, seller_type = excluded.seller_type,
           product_url = excluded.product_url, price_minor = excluded.price_minor,
           shipping_minor = excluded.shipping_minor, price_kind = excluded.price_kind,
           price_evidence = excluded.price_evidence, availability = excluded.availability,
           observed_at = excluded.observed_at, updated_at_utc = excluded.updated_at_utc
         WHERE excluded.observed_at >= product_offers.observed_at`
      ).bind(
        offer.platform, offer.offer_id, offer.title, offer.brand, offer.model, offer.model_signature,
        offer.sku_signature, offer.specifications_json, offer.package_quantity, offer.condition,
        offer.seller, offer.seller_type, offer.product_url, offer.price_minor, offer.shipping_minor,
        offer.price_kind, offer.price_evidence, offer.availability, offer.observed_at, timestamp, timestamp
      ));
    }

    const result = { status: "ok", batch_id: payload.batch_id, ...counts, completed_at: timestamp };
    statements.push(env.DB.prepare(
      "UPDATE product_ingest_batches SET status = 'completed', result_json = ?, completed_at_utc = ? WHERE batch_id = ? AND request_hash = ? AND status = 'processing'"
    ).bind(JSON.stringify(result), timestamp, payload.batch_id, requestHash));
    await env.DB.batch(statements);
    return jsonResponse(result);
  } catch {
    try {
      await env.DB.prepare(
        "UPDATE product_ingest_batches SET status = 'failed' WHERE batch_id = ? AND request_hash = ? AND status = 'processing'"
      ).bind(payload.batch_id, requestHash).run();
    } catch {}
    return error(500, "PRODUCT_INGEST_FAILED", "Product batch was not committed. Retry with the same batch_id and identical payload.");
  }
}

async function loadProductRows(env, filters) {
  const where = productWhere(filters);
  const result = await env.DB.prepare(
    `SELECT platform, source_offer_id, title, brand, model, model_signature, sku_signature,
            specifications_json, package_quantity, condition, seller, seller_type, product_url,
            price_minor, shipping_minor, price_kind, price_evidence, availability, observed_at
     FROM product_offers WHERE ${where.sql}
     ORDER BY observed_at DESC, id DESC LIMIT 100`
  ).bind(...where.bindings).all();
  return (result.results ?? []).map(presentProductOffer);
}

function compareOffersByObservedTotal(a, b) {
  if (a.observed_total_minor === null && b.observed_total_minor !== null) return 1;
  if (a.observed_total_minor !== null && b.observed_total_minor === null) return -1;
  if (a.observed_total_minor !== null && b.observed_total_minor !== null && a.observed_total_minor !== b.observed_total_minor) {
    return a.observed_total_minor - b.observed_total_minor;
  }
  return a.price_minor - b.price_minor || Date.parse(b.observed_at) - Date.parse(a.observed_at);
}

async function handleProducts(request, env, url, compare = false) {
  const authError = requireAuth(request, env, "READ_TOKEN");
  if (authError) return authError;
  if (!requireDb(env)) return error(503, "DATABASE_NOT_CONFIGURED", "D1 binding DB is not configured");

  let filters;
  try { filters = parseProductFilters(url); }
  catch (e) { return error(400, "INVALID_PRODUCT_FILTER", e.message); }

  const offers = await loadProductRows(env, filters);
  if (!compare) {
    return jsonResponse({
      status: "ok",
      count: offers.length,
      offers,
      data_scope: "stored_offer_snapshots_only",
    });
  }

  const skuGroups = new Map();
  const modelGroups = new Map();
  const unverified = [];
  const normalizeIdentityPart = (value) => String(value ?? "").normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
  for (const offer of offers) {
    if (offer.identity_quality === "C") {
      unverified.push(offer);
      continue;
    }
    const modelKey = normalizeIdentityPart(offer.brand) + "\u0000" + normalizeIdentityPart(offer.model);
    if (!modelGroups.has(modelKey)) modelGroups.set(modelKey, []);
    modelGroups.get(modelKey).push(offer);
    if (offer.identity_quality !== "A") continue;
    const skuKey = JSON.stringify([normalizeIdentityPart(offer.brand), normalizeIdentityPart(offer.model), offer.specifications, offer.package_quantity, offer.condition]);
    if (!skuGroups.has(skuKey)) skuGroups.set(skuKey, []);
    skuGroups.get(skuKey).push(offer);
  }

  const sameSku = [];
  const singlePlatformSkus = [];
  for (const group of skuGroups.values()) {
    const platforms = [...new Set(group.map((offer) => offer.platform))];
    const sorted = [...group].sort(compareOffersByObservedTotal);
    const item = {
      match_tier: "A",
      offers: sorted,
      platform_count: platforms.length,
      lowest_observed_total_minor: sorted.find((offer) => offer.observed_total_minor !== null)?.observed_total_minor ?? null,
      comparable_across_platforms: platforms.length > 1,
    };
    if (platforms.length > 1) sameSku.push(item);
    else singlePlatformSkus.push(item);
  }

  const nearMatches = [];
  for (const group of modelGroups.values()) {
    const signatures = new Set(group.map((offer) => JSON.stringify([
      offer.specifications, offer.package_quantity, offer.condition
    ])));
    const platforms = new Set(group.map((offer) => offer.platform));
    if (signatures.size > 1 && platforms.size > 1) {
      nearMatches.push({
        match_tier: "B",
        reason: "same normalized brand/model but SKU specifications, package quantity, or condition differ",
        offers: [...group].sort(compareOffersByObservedTotal),
        platform_count: platforms.size,
        comparable_across_platforms: false,
      });
    }
  }

  sameSku.sort((a, b) => (a.lowest_observed_total_minor ?? Number.MAX_SAFE_INTEGER) -
    (b.lowest_observed_total_minor ?? Number.MAX_SAFE_INTEGER));
  return jsonResponse({
    status: "ok",
    data_scope: "stored_offer_snapshots_only",
    summary: {
      offers_examined: offers.length,
      exact_sku_groups: sameSku.length,
      near_match_groups: nearMatches.length,
      single_platform_sku_groups: singlePlatformSkus.length,
      unverified_offers: unverified.length,
    },
    same_sku: sameSku,
    near_matches: nearMatches,
    single_platform_skus: singlePlatformSkus,
    unverified,
    comparison_policy: {
      tier_a: "complete brand, model, specification map, package quantity, and condition; only these groups can be ranked across platforms",
      tier_b: "brand and model match but SKU identity differs; shown separately and never ranked as the same SKU",
      tier_c: "insufficient identity evidence; excluded from cross-platform ranking",
      shipping: "observed_total_minor is price plus shipping only when shipping is known; unknown shipping is never treated as zero",
      coupons: "coupon eligibility and stacking are not inferred by this endpoint",
    },
  });
}

const SAFE_PDD_CATEGORY_KEYS = new Set(["electronics", "computers", "home_appliances", "school_supplies"]);

function getPddCategoryMap(value) {
  try {
    const parsed = JSON.parse(String(value ?? "{}"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const safe = {};
    for (const key of SAFE_PDD_CATEGORY_KEYS) {
      const id = String(parsed[key] ?? "").trim();
      if (/^\d{1,20}$/.test(id)) safe[key] = id;
    }
    return safe;
  } catch { return {}; }
}

const RESTRICTED_PDD_QUERY_PATTERNS = [
  /\b(?:firearms?|guns?|ammunition|ammo|knives|knife|daggers?|swords?|switchblades?|tasers?|stun guns?|pepper spray|mace)\b/i,
  /(?:枪支|枪械|弹药|刀具|匕首|剑|弹簧刀|电击器|防身喷雾)/,
  /\b(?:cocaine|heroin|methamphetamine|fentanyl|marijuana|cannabis|mdma|lsd)\b/i,
  /(?:毒品|大麻|冰毒|海洛因|可卡因|芬太尼|迷幻药)/,
  /\b(?:betting|sportsbook|casino|gambling|prediction market)\b/i,
  /(?:赌博|博彩|赌球|彩票代购|预测市场)/,
  /\b(?:alcohol|liquor|beer|wine|cigarette|vape|nicotine)\b/i,
  /(?:白酒|啤酒|葡萄酒|香烟|电子烟|尼古丁)/,
  /\b(?:pornography|sex toys?)\b/i,
  /(?:色情|成人用品|性玩具)/,
  /\b(?:poison|toxic chemical|pesticide|explosive|detonator)\b/i,
  /(?:毒药|毒物|危险化学品|农药|爆炸物|雷管)/,
];

function isRestrictedPddQuery(query) {
  const normalized = String(query ?? "").normalize("NFKC").trim();
  return RESTRICTED_PDD_QUERY_PATTERNS.some((pattern) => pattern.test(normalized));
}

async function handlePddSearch(request, env, url) {
  const authError = requireAuth(request, env, "READ_TOKEN");
  if (authError) return authError;
  const keyword = normalizeText(url.searchParams.get("q"));
  if (keyword.length < 2 || keyword.length > 80) return error(400, "INVALID_QUERY", "q must contain 2-80 characters");
  if (isRestrictedPddQuery(keyword)) return error(400, "UNSUPPORTED_PRODUCT_QUERY", "This product category is not available through the shopping assistant.");
  const category = normalizeText(url.searchParams.get("category"));
  if (!SAFE_PDD_CATEGORY_KEYS.has(category)) return error(400, "INVALID_PDD_CATEGORY", "Select a supported consumer product category");
  const categoryId = getPddCategoryMap(env.PDD_SAFE_CATEGORY_MAP)[category];
  if (!categoryId) return error(503, "PDD_CATEGORY_NOT_CONFIGURED", "The selected safe category has not been mapped to a verified PDD category ID");
  const page = Number(url.searchParams.get("page") ?? 1);
  const pageSize = Number(url.searchParams.get("page_size") ?? 20);
  const withCouponRaw = url.searchParams.get("with_coupon") ?? "false";
  if (!Number.isInteger(page) || page < 1 || page > 10 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 20 || !["true", "false"].includes(withCouponRaw)) {
    return error(400, "INVALID_PDD_SEARCH_FILTER", "Invalid page, page_size, or with_coupon value");
  }
  try {
    const result = await searchPddOpenPlatform({ keyword, categoryId, page, pageSize, withCoupon: withCouponRaw === "true", env });
    return jsonResponse({ ...result, notice: "Limited official promotion-catalog search; not every Pinduoduo listing. Search-snippet price only; shipping and full SKU details may be unknown." });
  } catch (e) {
    const code = String(e?.message ?? "PDD_SEARCH_FAILED");
    if (code === "PDD_OPEN_PLATFORM_NOT_CONFIGURED") return error(503, "PDD_OPEN_PLATFORM_NOT_CONFIGURED", "PDD Open Platform credentials are not configured");
    if (code === "PDD_UPSTREAM_UNAVAILABLE") return error(502, "PDD_UPSTREAM_UNAVAILABLE", "PDD Open Platform could not be reached");
    if (code.startsWith("PDD_UPSTREAM_HTTP_")) return error(502, "PDD_UPSTREAM_HTTP_ERROR", "PDD Open Platform returned an HTTP error");
    if (code === "PDD_UPSTREAM_INVALID_JSON" || code === "PDD_UPSTREAM_INVALID_RESPONSE") return error(502, "PDD_UPSTREAM_INVALID_RESPONSE", "PDD Open Platform returned an unexpected response");
    return error(502, "PDD_API_ERROR", "PDD Open Platform rejected the request", { provider_code: code.replace("PDD_API_ERROR_", "") });
  }
}

const RESTRICTED_EBAY_QUERY_PATTERNS = [
  /\\b(?:firearms?|guns?|ammunition|ammo|knives|knife|daggers?|swords?|switchblades?|tasers?|stun guns?|pepper spray|mace)\\b/i,
  /(?:枪支|枪械|弹药|刀具|匕首|剑|弹簧刀|电击器|防身喷雾)/,
  /\\b(?:cocaine|heroin|methamphetamine|fentanyl|marijuana|cannabis|mdma|lsd)\\b/i,
  /(?:毒品|大麻|冰毒|海洛因|可卡因|芬太尼|迷幻药)/,
  /\\b(?:betting|sportsbook|casino|gambling|prediction market)\\b/i,
  /(?:赌博|博彩|赌球|彩票代购|预测市场)/,
  /\\b(?:alcohol|liquor|beer|wine|cigarette|vape|nicotine)\\b/i,
  /(?:白酒|啤酒|葡萄酒|香烟|电子烟|尼古丁)/,
  /\\b(?:pornography|sex toys?)\\b/i,
  /(?:色情|成人用品|性玩具)/,
  /\\b(?:poison|toxic chemical|pesticide|explosive|detonator)\\b/i,
  /(?:毒药|毒物|危险化学品|农药|爆炸物|雷管)/,
];

async function handleEbaySearch(request, env, url) {
  const authError = requireAuth(request, env, "READ_TOKEN");
  if (authError) return authError;
  const query = normalizeText(url.searchParams.get("q"));
  if (query.length < 2 || query.length > 80) return error(400, "INVALID_QUERY", "q must contain 2-80 characters");
  if (RESTRICTED_EBAY_QUERY_PATTERNS.some((pattern) => pattern.test(query.normalize("NFKC")))) {
    return error(400, "UNSUPPORTED_PRODUCT_QUERY", "This product category is not available through the shopping assistant.");
  }
  const category = normalizeText(url.searchParams.get("category"));
  const marketplaceId = normalizeText(url.searchParams.get("marketplace_id") || "EBAY_US");
  const limit = Number(url.searchParams.get("limit") ?? 20);
  try {
    const result = await searchEbayProducts({ query, category, marketplaceId, limit, env });
    return jsonResponse(result);
  } catch (e) {
    const code = String(e?.message ?? "EBAY_SEARCH_FAILED");
    const clientErrors = new Set(["EBAY_INVALID_QUERY", "EBAY_UNSUPPORTED_QUERY", "EBAY_INVALID_CATEGORY", "EBAY_INVALID_MARKETPLACE", "EBAY_INVALID_LIMIT"]);
    if (clientErrors.has(code)) return error(400, code, "Invalid or unsupported eBay search parameters");
    if (code === "EBAY_NOT_CONFIGURED") return error(503, code, "eBay Browse API credentials are not configured");
    if (code === "EBAY_CATEGORY_NOT_CONFIGURED") return error(503, code, "The selected safe category has no verified eBay category ID");
    if (code === "EBAY_PRODUCTION_ACCESS_NOT_CONFIRMED") return error(503, code, "eBay production Browse API access has not been confirmed; sandbox mode is test data only");
    if (code === "EBAY_AUTH_UNAVAILABLE" || code === "EBAY_UPSTREAM_UNAVAILABLE") return error(502, code, "eBay API is temporarily unavailable");
    if (code.startsWith("EBAY_AUTH_HTTP_") || code.startsWith("EBAY_UPSTREAM_HTTP_")) return error(502, "EBAY_API_REJECTED", "eBay API rejected the request");
    return error(502, "EBAY_UPSTREAM_INVALID_RESPONSE", "eBay returned an unexpected response");
  }
}

async function handleSitesEgress(request, env) {
  if (!env.SITES_TEST_TOKEN) return error(404, "NOT_FOUND", "Test endpoint is disabled");
  if (!authorized(request, env.SITES_TEST_TOKEN)) {
    return error(401, "UNAUTHORIZED", "A valid test Bearer token is required");
  }
  return jsonResponse({
    status: "ok",
    marker: "SITES_WORKERS_EGRESS_2026",
    authorization: "bearer_verified",
    method: request.method,
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/mcp/yuantoutao") {
      return handleYuantoutaoMcp(request, env, requireAuth);
    }

    if (url.pathname === "/mcp") {
      return handleMcpRequest(request, env, { requireAuth, handlePddSearch, handleEbaySearch, handleProducts });
    }

    if (url.pathname === "/healthz" && request.method === "GET") {
      return jsonResponse({ status: "ok", service: "cn-shopping-v1-api", marker: "WORKER_HTTPS_REACHABLE_2026" });
    }

    if (url.pathname === "/readyz" && request.method === "GET") {
      return handleReadiness(env);
    }

    if (url.pathname === "/api/test/sites-egress" && request.method === "GET") {
      return handleSitesEgress(request, env);
    }

    if (url.pathname === "/api/v1/ingest" && request.method === "POST") {
      return handleIngest(request, env);
    }

    if (url.pathname === "/api/v1/search/pdd" && request.method === "GET") {
      return handlePddSearch(request, env, url);
    }

    if (url.pathname === "/api/v1/search/ebay" && request.method === "GET") {
      return handleEbaySearch(request, env, url);
    }

    if (url.pathname === "/api/v1/products/ingest" && request.method === "POST") {
      return handleProductIngest(request, env);
    }

    if (url.pathname === "/api/v1/products/compare" && request.method === "GET") {
      return handleProducts(request, env, url, true);
    }

    if (url.pathname === "/api/v1/products" && request.method === "GET") {
      return handleProducts(request, env, url, false);
    }

    if (url.pathname === "/api/v1/orders" && request.method === "GET") {
      return handleOrders(request, env, url);
    }

    const detailMatch = url.pathname.match(/^\/api\/v1\/orders\/(pdd|taobao|jd)\/(.+)$/);
    if (detailMatch && request.method === "GET") {
      let orderId;
      try { orderId = decodeURIComponent(detailMatch[2]); }
      catch { return error(400, "INVALID_ORDER_REFERENCE", "Order ID is not valid URL encoding"); }
      return handleOrderDetail(request, env, detailMatch[1], orderId);
    }

    if (url.pathname === "/api/v1/stats" && request.method === "GET") {
      return handleStats(request, env, url);
    }

    if (url.pathname === "/api/v1/sync/status" && request.method === "GET") {
      return handleSyncStatus(request, env);
    }

    if (url.pathname === "/api/v1/calculate" && request.method === "POST") {
      return handleCalculate(request, env);
    }

    return error(404, "NOT_FOUND", "Route not found");
  },
};