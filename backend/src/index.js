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