import test from "node:test";
import assert from "node:assert/strict";
import {
  calculateDiscounts,
  constantTimeEqual,
  decodePageCursor,
  encodePageCursor,
  validateIngestPayload,
} from "../src/core.js";

test("constantTimeEqual accepts exact token and rejects wrong token", () => {
  assert.equal(constantTimeEqual("Bearer abc", "Bearer abc"), true);
  assert.equal(constantTimeEqual("Bearer abc", "Bearer abd"), false);
  assert.equal(constantTimeEqual("short", "longer"), false);
});

test("ingest validation accepts minimal Taobao and JD-shaped payloads", () => {
  const payload = {
    schema_version: 1,
    platform: "taobao",
    batch_id: "fixture-batch-001",
    next_cursor: "cursor-next",
    orders: [{
      order_id: "TB-ORDER-001",
      status: "paid",
      created_at: "2026-11-30T10:00:00+08:00",
      source_updated_at: "2026-11-30T10:00:00+08:00",
      paid_at: null,
      total_amount_minor: 2599,
      currency: "CNY",
      items: [{
        item_id: "TB-LINE-001",
        sku_id: "SKU-USB-C-2M",
        title: "USB-C cable",
        specification: "2m",
        quantity: 1,
        unit_price_minor: 2599,
        line_total_minor: 2599,
        status: "normal"
      }]
    }]
  };
  assert.equal(validateIngestPayload(payload).orders.length, 1);
  assert.equal(validateIngestPayload({ ...payload, platform: "pdd" }).platform, "pdd");
  const normalized = validateIngestPayload({
    ...payload,
    orders: [{ ...payload.orders[0], created_at: "2026-11-30T18:00:00+08:00", source_updated_at: "2026-11-30T18:00:00+08:00", paid_at: "2026-11-30T18:03:00+08:00" }]
  });
  assert.equal(normalized.orders[0].created_at, "2026-11-30T10:00:00.000Z");
  assert.equal(normalized.orders[0].paid_at, "2026-11-30T10:03:00.000Z");
});

test("ingest validation rejects duplicate item IDs and missing stable line IDs", () => {
  const base = {
    schema_version: 1,
    platform: "jd",
    batch_id: "fixture-batch-002",
    orders: [{
      order_id: "JD-ORDER-001",
      status: "paid",
      created_at: "2026-11-30T10:00:00+08:00",
      source_updated_at: "2026-11-30T10:00:00+08:00",
      total_amount_minor: 1000,
      items: [
        { item_id: "line-1", title: "Item", quantity: 1, unit_price_minor: 1000, line_total_minor: 1000 },
        { item_id: "line-1", title: "Item", quantity: 1, unit_price_minor: 1000, line_total_minor: 1000 }
      ]
    }]
  };
  assert.throws(() => validateIngestPayload(base), /Duplicate item_id/);
  delete base.orders[0].items[0].item_id;
  assert.throws(() => validateIngestPayload(base), /stable platform order-line ID/);
  const invalidRefund = {
    schema_version: 1, platform: "pdd", batch_id: "refund-check",
    orders: [{
      order_id: "PDD-1", status: "refunded", created_at: "2026-11-30T10:00:00Z", source_updated_at: "2026-11-30T10:00:00Z",
      total_amount_minor: 1000, paid_amount_minor: 500, refund_amount_minor: 600,
      items: [{ item_id: "line-1", title: "Item", quantity: 1, unit_price_minor: 1000, line_total_minor: 1000 }]
    }]
  };
  assert.throws(() => validateIngestPayload(invalidRefund), /cannot exceed paid_amount_minor/);
});

test("page cursor round-trips", () => {
  const cursor = { created_at: "2026-11-30T10:00:00.000Z", id: 42 };
  assert.deepEqual(decodePageCursor(encodePageCursor(cursor)), cursor);
  assert.throws(() => decodePageCursor("not-a-cursor"), /Invalid pagination cursor/);
});

test("coupon calculation applies one best coupon per group and stacks groups in priority order", () => {
  const result = calculateDiscounts({
    items: [{ unit_price_minor: 10000, quantity: 1 }],
    discounts: [
      { id: "store-20", label: "Store coupon 20", kind: "fixed", value: 2000, stack_group: "store", priority: 10 },
      { id: "store-15", label: "Store coupon 15", kind: "fixed", value: 1500, stack_group: "store", priority: 20 },
      { id: "platform-10", label: "Platform 10%", kind: "percent", value: 1000, stack_group: "platform", priority: 30 },
      { id: "redpacket-300", label: "Red packet", kind: "fixed", value: 300, stack_group: "redpacket", priority: 40 }
    ]
  });
  assert.equal(result.subtotal_minor, 10000);
  assert.equal(result.savings_minor, 3100);
  assert.equal(result.payable_minor, 6900);
  assert.deepEqual(result.applied_discounts.map((x) => x.id), ["store-20", "platform-10", "redpacket-300"]);
  assert.equal(result.skipped_discounts[0].id, "store-15");
});

test("coupon calculation rejects duplicate coupon IDs across stacking groups", () => {
  assert.throws(() => calculateDiscounts({
    items: [{ unit_price_minor: 1000, quantity: 1 }],
    discounts: [
      { id: "same", label: "Coupon A", kind: "fixed", value: 100, stack_group: "a" },
      { id: "same", label: "Coupon B", kind: "fixed", value: 200, stack_group: "b" }
    ]
  }), /duplicate id/);
});

test("coupon calculation reports next threshold without inventing a coupon", () => {
  const result = calculateDiscounts({
    items: [{ unit_price_minor: 7990, quantity: 1 }],
    discounts: [
      { id: "threshold", label: "满100减10", kind: "threshold_fixed", value: 1000, threshold_minor: 10000, stack_group: "platform" }
    ]
  });
  assert.deepEqual(result.next_threshold, { threshold_minor: 10000, shortfall_minor: 2010 });
  assert.equal(result.payable_minor, 7990);
});