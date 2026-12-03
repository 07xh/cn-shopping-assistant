# API contract V1.3

All monetary values are integer fen (`*_minor`) and currency is CNY. Supported order platforms are `pdd`, `taobao`, and `jd`. V1.1 stores order headers and line items; it deliberately does not collect account credentials, cookies, recipient names, phone numbers, shipping addresses, or browser profiles.

## Authentication

- Read endpoints: `Authorization: Bearer <READ_TOKEN>`
- Write endpoint: `Authorization: Bearer <WRITE_TOKEN>`
- Tokens are independent Cloudflare Worker secrets.
- The Sites connectivity probe uses a third, temporary `SITES_TEST_TOKEN`.
- Do not reuse one token for multiple roles.

## `GET /healthz`

Public liveness check. Does not reveal database or secret configuration.

## `GET /readyz`

Public readiness check. Executes a minimal `SELECT 1` against D1. Returns `200` only when the D1 binding is present and responsive; returns `503` with a generic error code otherwise. It does not expose database identifiers or secret configuration.

## `POST /api/v1/ingest`

Write token required. Accepts at most 25 orders per batch and 20 lines per order.

```json
{
  "schema_version": 1,
  "platform": "pdd",
  "batch_id": "unique-source-batch-id",
  "previous_cursor": null,
  "next_cursor": "opaque-next-cursor",
  "orders": [
    {
      "order_id": "platform-order-id",
      "status": "paid",
      "created_at": "2026-11-30T10:00:00+08:00",
      "source_updated_at": "2026-11-30T10:03:00+08:00",
      "paid_at": "2026-11-30T10:01:00+08:00",
      "total_amount_minor": 2599,
      "paid_amount_minor": 2499,
      "refund_amount_minor": 0,
      "currency": "CNY",
      "items_complete": true,
      "items": [
        {
          "item_id": "stable-platform-order-line-id",
          "sku_id": "optional-sku-id",
          "title": "USB-C cable",
          "specification": "2m",
          "quantity": 1,
          "unit_price_minor": 2599,
          "line_total_minor": 2599,
          "status": "normal"
        }
      ]
    }
  ]
}
```

Required fields:
- `platform`: `pdd`, `taobao`, or `jd`.
- `batch_id`: stable unique ID for this source batch.
- `previous_cursor`: cursor used to fetch this batch; `null` for the first batch.
- `next_cursor`: cursor to use for the next source read; may be `null` when no cursor is available.
- `source_updated_at`: source record's own last-update timestamp. Incoming records older than the stored timestamp are ignored, including their item lines. All timestamps are normalized to UTC before storage.
- `item_id`: stable platform order-line identifier, not merely a SKU ID. An order may contain multiple lines for the same SKU. If the source has no stable line identifier, the collector must construct a deterministic per-line key and document its collision strategy before production use.

Optional monetary fields:
- `paid_amount_minor`: actual amount paid, or `null` when the source does not provide it.
- `refund_amount_minor`: cumulative confirmed refund amount, or `null` when unknown. The API never infers a refund amount from the order status. If both paid and refund amounts are known, refund cannot exceed paid amount.
- `total_amount_minor`: platform order total before/after discounts according to the source's own field semantics; the collector must preserve the source meaning and must not silently substitute it for actual paid amount.

Snapshot behavior:
- `items_complete: true` means `items` is a complete snapshot of all current order lines. Lines absent from this snapshot are removed.
- `items_complete: false` or omitted means partial/delta data; absent lines are preserved.
- Never set `items_complete: true` unless the source response is known to contain every order line.

Idempotency and ordering:
- Idempotency key: `platform + batch_id`. Repeating the same batch and same payload returns the saved result with `replayed: true`. Reusing a batch ID with different content returns HTTP 409.
- A new batch's `previous_cursor` must match the last saved cursor for that platform. A mismatch returns `SYNC_CURSOR_CONFLICT` (409), so the collector must refresh sync status and continue from the latest cursor.
- A source record whose `source_updated_at` is older than the stored version is ignored and counted in `orders_stale_ignored` / `items_stale_ignored`.
- A batch stuck in `processing` for more than five minutes can be reclaimed using a compare-and-set update. The order upserts and cursor advancement are committed together in a D1 batch.
- Run one collector per platform sequentially. The cursor check detects out-of-order batches, but V1.1 does not implement a distributed per-platform lease for multiple concurrent collectors.

## `GET /api/v1/orders`

Read token required.

Query parameters:
- `platform=pdd|taobao|jd` (optional)
- `status=<source status>` (optional; exact match)
- `q=keyword` searches order ID, item title, and SKU ID
- `from=<ISO timestamp>` inclusive
- `to=<ISO timestamp>` inclusive
- `limit=1..100` (default 20)
- `cursor=<opaque pagination cursor>`

Returns order headers with line items. Uses stable keyset pagination. The cursor is bound to the original filter set; changing platform/status/keyword/date filters while reusing the cursor returns HTTP 400 `CURSOR_FILTER_MISMATCH`.

## `GET /api/v1/orders/{platform}/{order_id}`

Read token required. Returns one order with its line items. Example: `/api/v1/orders/pdd/PDD-123`. URL-encode special characters in the order ID. Returns 404 if not found.

## `GET /api/v1/stats`

Read token required. Accepts the same platform/status/keyword/date filters as the order list (except pagination). Returns:
- order count;
- count and sum of records with known actual paid amounts;
- count and sum of records with known cumulative refunds;
- known net paid amount, but only for orders where both paid and refund amounts are present;
- platform and status breakdowns.

Missing paid/refund values remain unknown; they are not silently treated as zero for net-spend calculation. The response includes completeness counts and an explanation.

## `GET /api/v1/sync/status`

Read token required. Returns saved per-platform cursors and the 20 most recent ingest batch statuses.

## `POST /api/v1/calculate`

Read token required. Stateless deterministic calculator.

```json
{
  "items": [{ "unit_price_minor": 10000, "quantity": 1 }],
  "discounts": [
    { "id": "store-20", "label": "Store coupon 20", "kind": "fixed", "value": 2000, "stack_group": "store", "priority": 10 },
    { "id": "platform-10", "label": "Platform 10%", "kind": "percent", "value": 1000, "stack_group": "platform", "priority": 20 },
    { "id": "redpacket-300", "label": "Red packet", "kind": "fixed", "value": 300, "stack_group": "redpacket", "priority": 30 }
  ]
}
```

Discount kinds:
- `fixed`: `value` is fen off.
- `percent`: `value` is basis points (1000 = 10%, 10000 = 100%).
- `threshold_fixed`: `threshold_minor` is the original-subtotal threshold and `value` is fen off.

Optional fields: `min_spend_minor`, `max_discount_minor`, `priority` (default 100).

Stacking policy:
- Only one discount is selected from each `stack_group` (the largest eligible saving wins).
- Different groups stack in ascending priority order.
- Thresholds are checked against the original subtotal.
- Percentage discounts apply to the remaining balance.
- Duplicate coupon IDs are rejected.
- The API does not infer whether real platform coupons can stack. The caller must provide verified groups and priorities. This prevents the assistant from inventing compatibility rules.

## Sites → Workers egress probe

`GET /api/test/sites-egress` is disabled unless `SITES_TEST_TOKEN` is configured. With the correct temporary Bearer token it returns marker `SITES_WORKERS_EGRESS_2026`; absent or incorrect tokens return 401. Do not reuse this token as either production token.

## Product catalog (V1.3)

See [PRODUCT-CATALOG.md](PRODUCT-CATALOG.md) for the full product-offer schema, write contract, search filters, SKU A/B/C comparison rules, evidence grades, and live-search limitations.


## Live PDD search (V1.4)

See [PDD-OPEN-PLATFORM.md](PDD-OPEN-PLATFORM.md) for the official PDD Open Platform adapter, server-side signing, safe category mapping, price/coupon fields, and known coverage limits. Endpoint: `GET /api/v1/search/pdd`. It is read-only and requires `READ_TOKEN`, `PDD_CLIENT_ID`, `PDD_CLIENT_SECRET`, and a verified `PDD_SAFE_CATEGORY_MAP`.

## ChatGPT Sites MCP bridge

See [SITES-MCP-INTEGRATION.md](SITES-MCP-INTEGRATION.md) for the exact read-only MCP tool contract to expose through the existing private Sites project. The Site source must be updated and republished separately; the Worker API alone does not create or refresh MCP tools.
