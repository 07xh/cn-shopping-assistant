export const SUPPORTED_PLATFORMS = new Set(["pdd", "taobao", "jd"]);
export const MAX_ORDERS_PER_BATCH = 25;
export const MAX_ITEMS_PER_ORDER = 20;
export const MAX_REQUEST_BYTES = 512_000;

export function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

export function constantTimeEqual(a, b) {
  const encoder = new TextEncoder();
  const left = encoder.encode(String(a ?? ""));
  const right = encoder.encode(String(b ?? ""));
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

export function isIsoDate(value) {
  if (typeof value !== "string" || value.length > 40) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && /^\d{4}-\d{2}-\d{2}T/.test(value);
}

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export async function sha256Hex(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function validString(value, max, allowEmpty = false) {
  return typeof value === "string" && value.length <= max && (allowEmpty || value.trim().length > 0);
}

function validMinor(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function normalizeOrder(order, index) {
  if (!order || typeof order !== "object" || Array.isArray(order)) {
    throw new Error(`orders[${index}] must be an object`);
  }
  if (!validString(order.order_id, 128)) throw new Error(`orders[${index}].order_id is required (max 128 chars)`);
  if (!validString(order.status, 40)) throw new Error(`orders[${index}].status is required (max 40 chars)`);
  if (!isIsoDate(order.created_at)) throw new Error(`orders[${index}].created_at must be an ISO timestamp`);
  if (!isIsoDate(order.source_updated_at)) throw new Error(`orders[${index}].source_updated_at must be an ISO timestamp from the source record`);
  if (order.paid_at !== undefined && order.paid_at !== null && !isIsoDate(order.paid_at)) {
    throw new Error(`orders[${index}].paid_at must be null or an ISO timestamp`);
  }
  if (!validMinor(order.total_amount_minor)) throw new Error(`orders[${index}].total_amount_minor must be a non-negative integer`);
  if (order.paid_amount_minor !== undefined && order.paid_amount_minor !== null && !validMinor(order.paid_amount_minor)) {
    throw new Error(`orders[${index}].paid_amount_minor must be null or a non-negative integer`);
  }
  if (order.refund_amount_minor !== undefined && order.refund_amount_minor !== null && !validMinor(order.refund_amount_minor)) {
    throw new Error(`orders[${index}].refund_amount_minor must be null or a non-negative integer`);
  }
  if (order.paid_amount_minor != null && order.refund_amount_minor != null && order.refund_amount_minor > order.paid_amount_minor) {
    throw new Error(`orders[${index}].refund_amount_minor cannot exceed paid_amount_minor`);
  }
  if (order.items_complete !== undefined && typeof order.items_complete !== "boolean") {
    throw new Error(`orders[${index}].items_complete must be a boolean`);
  }
  if (order.currency !== undefined && order.currency !== "CNY") throw new Error("V1 only accepts currency CNY");
  if (!Array.isArray(order.items) || order.items.length < 1 || order.items.length > MAX_ITEMS_PER_ORDER) {
    throw new Error(`orders[${index}].items must contain 1-${MAX_ITEMS_PER_ORDER} items`);
  }

  const seenItemIds = new Set();
  const items = order.items.map((item, itemIndex) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`orders[${index}].items[${itemIndex}] must be an object`);
    }
    if (!validString(item.item_id, 128)) {
      throw new Error(`orders[${index}].items[${itemIndex}].item_id is required; use a stable platform order-line ID`);
    }
    if (seenItemIds.has(item.item_id)) throw new Error(`Duplicate item_id ${item.item_id} in order ${order.order_id}`);
    seenItemIds.add(item.item_id);
    if (!validString(item.title, 300)) throw new Error(`orders[${index}].items[${itemIndex}].title is required`);
    if (item.sku_id !== undefined && item.sku_id !== null && !validString(item.sku_id, 128, true)) {
      throw new Error(`orders[${index}].items[${itemIndex}].sku_id is invalid`);
    }
    if (item.specification !== undefined && !validString(item.specification, 300, true)) {
      throw new Error(`orders[${index}].items[${itemIndex}].specification is invalid`);
    }
    if (!Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 1000) {
      throw new Error(`orders[${index}].items[${itemIndex}].quantity must be an integer from 1 to 1000`);
    }
    if (!validMinor(item.unit_price_minor) || !validMinor(item.line_total_minor)) {
      throw new Error(`orders[${index}].items[${itemIndex}] prices must be non-negative integer fen`);
    }
    if (item.status !== undefined && !validString(item.status, 40)) {
      throw new Error(`orders[${index}].items[${itemIndex}].status is invalid`);
    }
    return {
      item_id: item.item_id,
      sku_id: item.sku_id ?? null,
      title: item.title,
      specification: item.specification ?? "",
      quantity: item.quantity,
      unit_price_minor: item.unit_price_minor,
      line_total_minor: item.line_total_minor,
      status: item.status ?? "unknown",
    };
  });

  return {
    order_id: order.order_id,
    status: order.status,
    created_at: new Date(order.created_at).toISOString(),
    source_updated_at: new Date(order.source_updated_at).toISOString(),
    paid_at: order.paid_at == null ? null : new Date(order.paid_at).toISOString(),
    total_amount_minor: order.total_amount_minor,
    paid_amount_minor: order.paid_amount_minor ?? null,
    refund_amount_minor: order.refund_amount_minor ?? null,
    items_complete: order.items_complete ?? false,
    currency: "CNY",
    items,
  };
}

export function validateIngestPayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Request body must be a JSON object");
  }
  if (payload.schema_version !== 1) throw new Error("schema_version must be 1");
  if (!SUPPORTED_PLATFORMS.has(payload.platform)) throw new Error("platform must be pdd, taobao, or jd");
  if (!validString(payload.batch_id, 100)) throw new Error("batch_id is required (max 100 chars)");
  if (!Array.isArray(payload.orders) || payload.orders.length > MAX_ORDERS_PER_BATCH) {
    throw new Error(`orders must be an array with at most ${MAX_ORDERS_PER_BATCH} entries`);
  }
  if (payload.next_cursor !== undefined && payload.next_cursor !== null && !validString(payload.next_cursor, 2048, true)) {
    throw new Error("next_cursor must be null or a string up to 2048 chars");
  }
  if (payload.previous_cursor !== undefined && payload.previous_cursor !== null && !validString(payload.previous_cursor, 2048, true)) {
    throw new Error("previous_cursor must be null or a string up to 2048 chars");
  }

  const seenOrderIds = new Set();
  const orders = payload.orders.map((order, index) => {
    const normalized = normalizeOrder(order, index);
    if (seenOrderIds.has(normalized.order_id)) throw new Error(`Duplicate order_id ${normalized.order_id} in batch`);
    seenOrderIds.add(normalized.order_id);
    return normalized;
  });

  return {
    schema_version: 1,
    platform: payload.platform,
    batch_id: payload.batch_id,
    previous_cursor: payload.previous_cursor ?? null,
    next_cursor: payload.next_cursor ?? null,
    orders,
  };
}

export function encodePageCursor(cursor) {
  const raw = JSON.stringify(cursor);
  const bytes = new TextEncoder().encode(raw);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export function decodePageCursor(value) {
  if (!value) return null;
  if (typeof value !== "string" || value.length > 500) throw new Error("Invalid pagination cursor");
  try {
    const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
    const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    if (!Number.isSafeInteger(parsed.id) || parsed.id < 1 || !isIsoDate(parsed.created_at) ||
        (parsed.scope !== undefined && typeof parsed.scope !== "string")) {
      throw new Error("Invalid cursor fields");
    }
    return parsed;
  } catch {
    throw new Error("Invalid pagination cursor");
  }
}

export function calculateDiscounts(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Body must be an object");
  if (!Array.isArray(input.items) || input.items.length < 1 || input.items.length > 50) {
    throw new Error("items must contain 1-50 entries");
  }
  if (!Array.isArray(input.discounts) || input.discounts.length > 30) {
    throw new Error("discounts must contain at most 30 entries");
  }

  let subtotal = 0;
  for (const [index, item] of input.items.entries()) {
    if (!item || !Number.isSafeInteger(item.unit_price_minor) || item.unit_price_minor < 0 ||
        !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 1000) {
      throw new Error(`items[${index}] requires non-negative unit_price_minor and quantity 1-1000`);
    }
    subtotal += item.unit_price_minor * item.quantity;
    if (!Number.isSafeInteger(subtotal)) throw new Error("Subtotal exceeds safe integer range");
  }

  const seenDiscountIds = new Set();
  const discounts = input.discounts.map((discount, index) => {
    if (!discount || typeof discount !== "object" || Array.isArray(discount)) throw new Error(`discounts[${index}] must be an object`);
    if (!validString(discount.id, 100) || !validString(discount.label, 120)) throw new Error(`discounts[${index}] requires id and label`);
    if (seenDiscountIds.has(discount.id)) throw new Error(`discounts contains duplicate id ${discount.id}`);
    seenDiscountIds.add(discount.id);
    if (!["fixed", "percent", "threshold_fixed"].includes(discount.kind)) throw new Error(`discounts[${index}].kind is unsupported`);
    if (!validString(discount.stack_group, 60)) throw new Error(`discounts[${index}].stack_group is required`);
    if (!Number.isSafeInteger(discount.priority ?? 100)) throw new Error(`discounts[${index}].priority must be an integer`);
    if (!Number.isSafeInteger(discount.value) || discount.value < 0) throw new Error(`discounts[${index}].value must be a non-negative integer`);
    if (discount.kind === "percent" && discount.value > 10000) throw new Error(`discounts[${index}].value is basis points from 0 to 10000`);
    if (discount.kind === "threshold_fixed" && !validMinor(discount.threshold_minor)) {
      throw new Error(`discounts[${index}].threshold_minor is required for threshold_fixed`);
    }
    if (discount.min_spend_minor !== undefined && !validMinor(discount.min_spend_minor)) {
      throw new Error(`discounts[${index}].min_spend_minor must be a non-negative integer`);
    }
    if (discount.max_discount_minor !== undefined && !validMinor(discount.max_discount_minor)) {
      throw new Error(`discounts[${index}].max_discount_minor must be a non-negative integer`);
    }
    return {
      id: discount.id,
      label: discount.label,
      kind: discount.kind,
      value: discount.value,
      threshold_minor: discount.threshold_minor ?? null,
      min_spend_minor: discount.min_spend_minor ?? 0,
      max_discount_minor: discount.max_discount_minor ?? null,
      stack_group: discount.stack_group,
      priority: discount.priority ?? 100,
    };
  });

  const groups = new Map();
  for (const discount of discounts) {
    if (!groups.has(discount.stack_group)) groups.set(discount.stack_group, []);
    groups.get(discount.stack_group).push(discount);
  }

  const orderedGroups = [...groups.entries()].sort((a, b) => {
    const pa = Math.min(...a[1].map((d) => d.priority));
    const pb = Math.min(...b[1].map((d) => d.priority));
    return pa - pb || a[0].localeCompare(b[0]);
  });

  let remaining = subtotal;
  const applied = [];
  const skipped = [];

  for (const [groupName, groupDiscounts] of orderedGroups) {
    const candidates = [];
    for (const discount of groupDiscounts) {
      if (subtotal < discount.min_spend_minor) {
        skipped.push({ id: discount.id, reason: "minimum_spend_not_met", shortfall_minor: discount.min_spend_minor - subtotal });
        continue;
      }
      if (discount.kind === "threshold_fixed" && subtotal < discount.threshold_minor) {
        skipped.push({ id: discount.id, reason: "threshold_not_met", shortfall_minor: discount.threshold_minor - subtotal });
        continue;
      }

      let amount = 0;
      if (discount.kind === "fixed" || discount.kind === "threshold_fixed") amount = discount.value;
      if (discount.kind === "percent") amount = Math.floor((remaining * discount.value) / 10000);
      if (discount.max_discount_minor !== null) amount = Math.min(amount, discount.max_discount_minor);
      amount = Math.min(amount, remaining);
      candidates.push({ discount, amount });
    }

    candidates.sort((a, b) =>
      b.amount - a.amount ||
      a.discount.priority - b.discount.priority ||
      a.discount.id.localeCompare(b.discount.id)
    );
    const winner = candidates[0];
    if (!winner || winner.amount <= 0) {
      for (const candidate of candidates) skipped.push({ id: candidate.discount.id, reason: "zero_discount_or_no_remaining_balance" });
      continue;
    }

    remaining -= winner.amount;
    applied.push({
      id: winner.discount.id,
      label: winner.discount.label,
      stack_group: groupName,
      kind: winner.discount.kind,
      discount_minor: winner.amount,
    });
    for (const candidate of candidates.slice(1)) {
      skipped.push({ id: candidate.discount.id, reason: "lower_saving_in_exclusive_stack_group" });
    }
  }

  const possibleThresholds = discounts
    .flatMap((d) => [d.threshold_minor, d.min_spend_minor])
    .filter((value) => Number.isSafeInteger(value) && value > subtotal)
    .sort((a, b) => a - b);
  const savings = subtotal - remaining;

  return {
    currency: "CNY",
    subtotal_minor: subtotal,
    savings_minor: savings,
    payable_minor: remaining,
    applied_discounts: applied,
    skipped_discounts: skipped,
    next_threshold: possibleThresholds.length
      ? { threshold_minor: possibleThresholds[0], shortfall_minor: possibleThresholds[0] - subtotal }
      : null,
    calculation_policy: {
      one_discount_per_stack_group: true,
      different_stack_groups_stack_in_priority_order: true,
      thresholds_checked_against_original_subtotal: true,
      percent_discounts_applied_to_remaining_balance: true,
      note: "The caller must supply verified platform stacking groups and priorities. This engine does not infer platform coupon compatibility.",
    },
  };
}

const PRODUCT_URL_HOSTS = {
  pdd: ["pinduoduo.com", "yangkeduo.com"],
  taobao: ["taobao.com", "tmall.com"],
  jd: ["jd.com", "3.cn"],
};

const PRODUCT_EVIDENCE = new Set(["detail_page", "search_snippet", "user_provided"]);
const PRODUCT_PRICE_KINDS = new Set(["listing", "promotion", "group_buy", "subsidy", "user_reported"]);
const PRODUCT_CONDITIONS = new Set(["new", "used", "refurbished"]);
const PRODUCT_SELLER_TYPES = new Set(["official", "self_operated", "authorized", "unknown"]);
const PRODUCT_AVAILABILITY = new Set(["in_stock", "out_of_stock", "unknown"]);

function normalizedIdentityText(value) {
  return String(value ?? "").normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

function validMarketplaceUrl(platform, value) {
  if (value === undefined || value === null || value === "") return null;
  if (!validString(value, 2048)) throw new Error("product_url must be a valid HTTPS marketplace URL");
  let parsed;
  try { parsed = new URL(value); } catch { throw new Error("product_url must be a valid HTTPS marketplace URL"); }
  const allowed = PRODUCT_URL_HOSTS[platform] ?? [];
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol !== "https:" || parsed.username || parsed.password ||
      !allowed.some((domain) => host === domain || host.endsWith("." + domain))) {
    throw new Error("product_url host does not match the declared marketplace");
  }
  return parsed.toString();
}

function normalizeProductOffer(offer, index) {
  if (!offer || typeof offer !== "object" || Array.isArray(offer)) {
    throw new Error("offers[" + index + "] must be an object");
  }
  if (!validString(offer.platform, 20) || !SUPPORTED_PLATFORMS.has(offer.platform)) {
    throw new Error("offers[" + index + "].platform must be pdd, taobao, or jd");
  }
  if (!validString(offer.offer_id, 160)) throw new Error("offers[" + index + "].offer_id is required");
  if (!validString(offer.title, 300)) throw new Error("offers[" + index + "].title is required");
  if (!validMinor(offer.price_minor)) throw new Error("offers[" + index + "].price_minor must be non-negative integer fen");
  if (offer.shipping_minor !== undefined && offer.shipping_minor !== null && !validMinor(offer.shipping_minor)) {
    throw new Error("offers[" + index + "].shipping_minor must be null or non-negative integer fen");
  }
  if (offer.shipping_minor !== undefined && offer.shipping_minor !== null && !Number.isSafeInteger(offer.price_minor + offer.shipping_minor)) {
    throw new Error("offers[" + index + "] price plus shipping must remain within the safe integer range");
  }
  if (!isIsoDate(offer.observed_at)) throw new Error("offers[" + index + "].observed_at must be an ISO timestamp");
  if (!PRODUCT_CONDITIONS.has(offer.condition)) throw new Error("offers[" + index + "].condition must be new, used, or refurbished");
  if (!PRODUCT_EVIDENCE.has(offer.price_evidence)) throw new Error("offers[" + index + "].price_evidence is unsupported");
  if (!PRODUCT_PRICE_KINDS.has(offer.price_kind)) throw new Error("offers[" + index + "].price_kind is unsupported");

  if (offer.brand !== undefined && offer.brand !== null && !validString(offer.brand, 100, true)) throw new Error("offers[" + index + "].brand is invalid");
  if (offer.model !== undefined && offer.model !== null && !validString(offer.model, 160, true)) throw new Error("offers[" + index + "].model is invalid");
  const brand = validString(offer.brand, 100) ? offer.brand.trim() : null;
  const model = validString(offer.model, 160) ? offer.model.trim() : null;
  const packageQuantity = offer.package_quantity ?? null;
  if (packageQuantity !== null && (!Number.isSafeInteger(packageQuantity) || packageQuantity < 1 || packageQuantity > 10000)) {
    throw new Error("offers[" + index + "].package_quantity must be null or an integer from 1 to 10000");
  }

  const inputSpecs = offer.specifications ?? {};
  if (!inputSpecs || typeof inputSpecs !== "object" || Array.isArray(inputSpecs)) {
    throw new Error("offers[" + index + "].specifications must be an object");
  }
  const specEntries = Object.entries(inputSpecs);
  if (specEntries.length > 20) throw new Error("offers[" + index + "].specifications supports at most 20 fields");
  const specifications = {};
  for (const [key, value] of specEntries) {
    const normalizedKey = normalizedIdentityText(key);
    const normalizedValue = normalizedIdentityText(value);
    if (!normalizedKey || normalizedKey.length > 40 || typeof value !== "string" || !normalizedValue || normalizedValue.length > 120) {
      throw new Error("offers[" + index + "].specifications keys and values must be non-empty strings within limits");
    }
    if (Object.hasOwn(specifications, normalizedKey)) throw new Error("offers[" + index + "].specifications contains duplicate normalized keys");
    specifications[normalizedKey] = normalizedValue;
  }

  const condition = offer.condition;
  const normalizedBrand = brand ? normalizedIdentityText(brand) : null;
  const normalizedModel = model ? normalizedIdentityText(model) : null;
  const hasModelIdentity = Boolean(normalizedBrand && normalizedModel);
  const hasSkuIdentity = hasModelIdentity && Object.keys(specifications).length > 0 && packageQuantity !== null;
  const modelIdentity = hasModelIdentity ? { brand: normalizedBrand, model: normalizedModel } : null;
  const skuIdentity = hasSkuIdentity
    ? { ...modelIdentity, specifications, package_quantity: packageQuantity, condition }
    : null;

  const sellerType = offer.seller_type ?? "unknown";
  const availability = offer.availability ?? "unknown";
  if (!PRODUCT_SELLER_TYPES.has(sellerType)) throw new Error("offers[" + index + "].seller_type is unsupported");
  if (!PRODUCT_AVAILABILITY.has(availability)) throw new Error("offers[" + index + "].availability is unsupported");
  if (offer.seller !== undefined && offer.seller !== null && !validString(offer.seller, 160, true)) {
    throw new Error("offers[" + index + "].seller is invalid");
  }

  return {
    platform: offer.platform,
    offer_id: offer.offer_id.trim(),
    title: offer.title.trim(),
    brand,
    model,
    model_signature: modelIdentity ? canonicalJson(modelIdentity) : null,
    sku_signature: skuIdentity ? canonicalJson(skuIdentity) : null,
    specifications_json: canonicalJson(specifications),
    package_quantity: packageQuantity,
    condition,
    seller: offer.seller?.trim?.() || null,
    seller_type: sellerType,
    product_url: validMarketplaceUrl(offer.platform, offer.product_url),
    price_minor: offer.price_minor,
    shipping_minor: offer.shipping_minor ?? null,
    price_kind: offer.price_kind,
    price_evidence: offer.price_evidence,
    availability,
    observed_at: new Date(offer.observed_at).toISOString(),
  };
}

export async function validateProductOfferPayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Request body must be a JSON object");
  if (payload.schema_version !== 1) throw new Error("schema_version must be 1");
  if (!validString(payload.batch_id, 100)) throw new Error("batch_id is required (max 100 chars)");
  if (!Array.isArray(payload.offers) || payload.offers.length < 1 || payload.offers.length > 100) {
    throw new Error("offers must contain 1-100 entries");
  }
  const seen = new Set();
  const offers = payload.offers.map((offer, index) => {
    const normalized = normalizeProductOffer(offer, index);
    const key = normalized.platform + ":" + normalized.offer_id;
    if (seen.has(key)) throw new Error("Duplicate offer_id " + normalized.offer_id + " for platform " + normalized.platform);
    seen.add(key);
    return normalized;
  });
  return { schema_version: 1, batch_id: payload.batch_id, offers };
}
