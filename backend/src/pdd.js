const GATEWAY = "https://gw-api.pinduoduo.com/api/router";

function md5Hex(input) {
  const bytes = new TextEncoder().encode(input);
  const bitLength = bytes.length * 8;
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const data = new Uint8Array(paddedLength);
  data.set(bytes);
  data[bytes.length] = 0x80;
  const view = new DataView(data.buffer);
  view.setUint32(paddedLength - 8, bitLength >>> 0, true);
  view.setUint32(paddedLength - 4, Math.floor(bitLength / 0x100000000), true);

  const shifts = [
    7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,
    5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,
    4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,
    6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21,
  ];
  const constants = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0);
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;

  for (let offset = 0; offset < paddedLength; offset += 64) {
    const words = new Uint32Array(16);
    for (let i = 0; i < 16; i += 1) words[i] = view.getUint32(offset + i * 4, true);
    let a = a0, b = b0, c = c0, d = d0;
    for (let i = 0; i < 64; i += 1) {
      let f, g;
      if (i < 16) { f = (b & c) | (~b & d); g = i; }
      else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) % 16; }
      else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) % 16; }
      else { f = c ^ (b | ~d); g = (7 * i) % 16; }
      const sum = (a + f + constants[i] + words[g]) >>> 0;
      const rotated = ((sum << shifts[i]) | (sum >>> (32 - shifts[i]))) >>> 0;
      a = d; d = c; c = b; b = (b + rotated) >>> 0;
    }
    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }

  const out = new Uint8Array(16);
  const output = new DataView(out.buffer);
  output.setUint32(0, a0, true);
  output.setUint32(4, b0, true);
  output.setUint32(8, c0, true);
  output.setUint32(12, d0, true);
  return [...out].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export function pddSignature(params, clientSecret) {
  const pairs = Object.entries(params)
    .filter(([key, value]) => key !== "sign" && value !== undefined && value !== null)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, value]) => key + String(value));
  return md5Hex(clientSecret + pairs.join("") + clientSecret).toUpperCase();
}

function safeMinor(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

function unixSecondsToIso(value) {
  const seconds = Number(value);
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return null;
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export function normalizePddGoods(goods, observedAt, searchId = null) {
  if (!goods || typeof goods !== "object") return null;
  const offerId = String(goods.goods_sign ?? goods.goods_id ?? "").trim();
  const title = String(goods.goods_name ?? "").trim();
  const priceMinor = safeMinor(goods.min_normal_price);
  if (!offerId || !title || priceMinor === null) return null;

  const couponDiscount = goods.has_coupon ? safeMinor(goods.coupon_discount ?? goods.coupon_price) : null;
  const couponThreshold = goods.has_coupon ? safeMinor(goods.coupon_min_order_amount) : null;
  const groupPrice = safeMinor(goods.min_group_price);
  const image = typeof goods.goods_image_url === "string" && goods.goods_image_url.startsWith("https://")
    ? goods.goods_image_url : null;

  return {
    platform: "pdd",
    offer_id: offerId,
    title: title.slice(0, 300),
    brand: typeof goods.brand_name === "string" && goods.brand_name.trim() ? goods.brand_name.trim().slice(0, 100) : null,
    model: null,
    specifications: {},
    package_quantity: null,
    condition: "unknown",
    seller: typeof goods.mall_name === "string" && goods.mall_name.trim() ? goods.mall_name.trim().slice(0, 160) : null,
    seller_type: "unknown",
    product_url: null,
    image_url: image,
    price_minor: priceMinor,
    shipping_minor: null,
    group_price_minor: groupPrice,
    coupon_discount_minor: couponDiscount,
    coupon_min_order_minor: couponThreshold,
    coupon_start_at: unixSecondsToIso(goods.coupon_start_time),
    coupon_end_at: unixSecondsToIso(goods.coupon_end_time),
    price_kind: "listing",
    price_evidence: "search_snippet",
    availability: "unknown",
    observed_at: observedAt,
    source_metadata: {
      category_name: typeof goods.category_name === "string" ? goods.category_name.slice(0, 100) : null,
      cat_id: goods.cat_id ?? null,
      opt_id: goods.opt_id ?? null,
      goods_sign: goods.goods_sign ?? null,
      goods_id: goods.goods_id ?? null,
      sales_tip: typeof goods.sales_tip === "string" ? goods.sales_tip.slice(0, 80) : null,
      has_coupon: Boolean(goods.has_coupon),
      search_id: searchId ?? goods.search_id ?? null,
      merchant_type: goods.merchant_type ?? null,
      unified_tags: Array.isArray(goods.unified_tags) ? goods.unified_tags.slice(0, 12).map((x) => String(x).slice(0, 60)) : [],
    },
  };
}

export async function searchPddOpenPlatform({
  keyword,
  categoryId,
  page = 1,
  pageSize = 20,
  withCoupon = false,
  env,
  fetchImpl = fetch,
  now = Date.now,
}) {
  if (!env.PDD_CLIENT_ID || !env.PDD_CLIENT_SECRET) {
    throw new Error("PDD_OPEN_PLATFORM_NOT_CONFIGURED");
  }
  const params = {
    type: "pdd.ddk.goods.search",
    client_id: env.PDD_CLIENT_ID,
    timestamp: String(Math.floor(now() / 1000)),
    data_type: "JSON",
    keyword,
    cat_id: String(categoryId),
    page: String(page),
    page_size: String(pageSize),
    sort_type: "0",
    use_customized: "false",
    with_coupon: withCoupon ? "true" : "false",
  };
  params.sign = pddSignature(params, env.PDD_CLIENT_SECRET);

  const url = new URL(GATEWAY);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  let response;
  try {
    response = await fetchImpl(url.toString(), { method: "GET", signal: AbortSignal.timeout(10000) });
  } catch {
    throw new Error("PDD_UPSTREAM_UNAVAILABLE");
  }
  if (!response.ok) throw new Error("PDD_UPSTREAM_HTTP_" + response.status);
  let body;
  try { body = await response.json(); } catch { throw new Error("PDD_UPSTREAM_INVALID_JSON"); }
  if (body?.error_response) {
    const code = String(body.error_response.error_code ?? "UNKNOWN");
    throw new Error("PDD_API_ERROR_" + code);
  }
  const result = body?.goods_search_response;
  if (!result || !Array.isArray(result.goods_list)) throw new Error("PDD_UPSTREAM_INVALID_RESPONSE");
  const observedAt = new Date(now()).toISOString();
  const offers = result.goods_list.map((item) => normalizePddGoods(item, observedAt, result.search_id)).filter(Boolean);
  return {
    status: "ok",
    platform: "pdd",
    source: "pdd_open_platform",
    data_scope: "duoduo_jinbao_search_catalog",
    observed_at: observedAt,
    search_id: result.search_id ?? null,
    total_count: Number.isSafeInteger(Number(result.total_count)) ? Number(result.total_count) : null,
    offers,
  };
}
