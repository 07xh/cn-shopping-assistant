const MARKETPLACE_IDS = new Set([
  "EBAY_US", "EBAY_GB", "EBAY_DE", "EBAY_AU", "EBAY_CA", "EBAY_FR", "EBAY_IT", "EBAY_ES", "EBAY_JP",
]);
const SAFE_CATEGORIES = new Set(["electronics", "computers", "home_appliances", "school_supplies"]);
const TOKEN_CACHE = new Map();

const RESTRICTED_QUERY_PATTERNS = [
  /restricted-query-test-token/i,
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

function restricted(query) {
  const value = String(query ?? "").normalize("NFKC").trim();
  return RESTRICTED_QUERY_PATTERNS.some((pattern) => pattern.test(value));
}

function parseCategoryMap(value) {
  try {
    const parsed = JSON.parse(String(value ?? "{}"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result = {};
    for (const key of SAFE_CATEGORIES) {
      const id = String(parsed[key] ?? "").trim();
      if (/^\d{1,12}$/.test(id)) result[key] = id;
    }
    return result;
  } catch { return {}; }
}

const ZERO_DECIMAL_CURRENCIES = new Set(["BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW", "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF"]);
const THREE_DECIMAL_CURRENCIES = new Set(["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"]);

function minorUnits(value, currency) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 1e12) return null;
  const exponent = ZERO_DECIMAL_CURRENCIES.has(currency) ? 0 : THREE_DECIMAL_CURRENCIES.has(currency) ? 3 : 2;
  return Math.round(number * (10 ** exponent));
}

async function getAccessToken(env, fetchImpl, now) {
  const clientId = String(env.EBAY_CLIENT_ID ?? "");
  const clientSecret = String(env.EBAY_CLIENT_SECRET ?? "");
  if (!clientId || !clientSecret) throw new Error("EBAY_NOT_CONFIGURED");

  const apiEnv = env.EBAY_API_ENV === "sandbox" ? "sandbox" : "production";
  if (apiEnv === "production" && env.EBAY_PRODUCTION_ACCESS !== "confirmed") {
    throw new Error("EBAY_PRODUCTION_ACCESS_NOT_CONFIRMED");
  }

  const cacheKey = apiEnv + ":" + clientId;
  const cached = TOKEN_CACHE.get(cacheKey);
  if (cached && cached.expiresAt > now() + 60_000) return { ...cached, apiEnv };

  const root = apiEnv === "sandbox" ? "https://api.sandbox.ebay.com" : "https://api.ebay.com";
  const credentials = btoa(clientId + ":" + clientSecret);
  const form = new URLSearchParams({
    grant_type: "client_credentials",
    scope: "https://api.ebay.com/oauth/api_scope",
  });
  let response;
  try {
    response = await fetchImpl(root + "/identity/v1/oauth2/token", {
      method: "POST",
      headers: {
        authorization: "Basic " + credentials,
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: form.toString(),
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    throw new Error("EBAY_AUTH_UNAVAILABLE");
  }
  if (!response.ok) throw new Error("EBAY_AUTH_HTTP_" + response.status);
  let payload;
  try { payload = await response.json(); }
  catch { throw new Error("EBAY_AUTH_INVALID_RESPONSE"); }
  const token = String(payload.access_token ?? "");
  const expiresIn = Number(payload.expires_in ?? 0);
  if (!token || !Number.isFinite(expiresIn) || expiresIn <= 0) throw new Error("EBAY_AUTH_INVALID_RESPONSE");
  const entry = { token, expiresAt: now() + expiresIn * 1000 };
  TOKEN_CACHE.set(cacheKey, entry);
  return { ...entry, apiEnv };
}

function normalizeItem(item, observedAt, marketplaceId, apiEnv) {
  if (!item || typeof item !== "object") return null;
  const itemId = String(item.itemId ?? "").trim();
  const title = String(item.title ?? "").trim();
  const price = item.price && typeof item.price === "object" ? item.price : null;
  const amount = price ? Number(price.value) : NaN;
  const currency = String(price?.currency ?? "").trim().toUpperCase();
  if (!itemId || !title || !Number.isFinite(amount) || amount < 0 || !/^[A-Z]{3}$/.test(currency)) return null;

  const shipping = Array.isArray(item.shippingOptions) ? item.shippingOptions[0]?.shippingCost : null;
  const shippingAmount = shipping && String(shipping.currency ?? "").toUpperCase() === currency
    ? Number(shipping.value) : NaN;

  return {
    source: "ebay_browse_api",
    source_mode: apiEnv,
    platform: "ebay",
    offer_id: itemId,
    title: title.slice(0, 300),
    brand: null,
    model: null,
    specifications: item.localizedAspects ?? {},
    condition: String(item.condition ?? "unknown").slice(0, 80),
    seller: String(item.seller?.username ?? "").slice(0, 160) || null,
    product_url: typeof item.itemWebUrl === "string" && item.itemWebUrl.startsWith("https://") ? item.itemWebUrl : null,
    image_url: typeof item.image?.imageUrl === "string" && item.image.imageUrl.startsWith("https://") ? item.image.imageUrl : null,
    price_amount: amount,
    price_minor: minorUnits(amount, currency),
    currency,
    shipping_amount: Number.isFinite(shippingAmount) && shippingAmount >= 0 ? shippingAmount : null,
    shipping_minor: Number.isFinite(shippingAmount) && shippingAmount >= 0 ? minorUnits(shippingAmount, currency) : null,
    price_kind: "listing",
    price_evidence: "browse_api_listing",
    availability: "unknown",
    observed_at: observedAt,
    marketplace_id: marketplaceId,
    source_metadata: {
      buying_options: Array.isArray(item.buyingOptions) ? item.buyingOptions : [],
      item_location_country: item.itemLocation?.country ?? null,
      categories: Array.isArray(item.categories) ? item.categories.slice(0, 5) : [],
    },
  };
}

export async function searchEbayProducts({
  query,
  category,
  marketplaceId = "EBAY_US",
  limit = 20,
  env,
  fetchImpl = fetch,
  now = Date.now,
}) {
  const keyword = String(query ?? "").normalize("NFKC").trim();
  if (keyword.length < 2 || keyword.length > 80) throw new Error("EBAY_INVALID_QUERY");
  if (restricted(keyword)) throw new Error("EBAY_UNSUPPORTED_QUERY");
  if (!SAFE_CATEGORIES.has(category)) throw new Error("EBAY_INVALID_CATEGORY");
  if (!MARKETPLACE_IDS.has(marketplaceId)) throw new Error("EBAY_INVALID_MARKETPLACE");
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error("EBAY_INVALID_LIMIT");

  const categoryId = parseCategoryMap(env.EBAY_SAFE_CATEGORY_MAP)[category];
  if (!categoryId) throw new Error("EBAY_CATEGORY_NOT_CONFIGURED");

  const auth = await getAccessToken(env, fetchImpl, now);
  const root = auth.apiEnv === "sandbox" ? "https://api.sandbox.ebay.com" : "https://api.ebay.com";
  const url = new URL(root + "/buy/browse/v1/item_summary/search");
  url.searchParams.set("q", keyword);
  url.searchParams.set("category_ids", categoryId);
  url.searchParams.set("limit", String(limit));

  let response;
  try {
    response = await fetchImpl(url.toString(), {
      method: "GET",
      headers: {
        authorization: "Bearer " + auth.token,
        "X-EBAY-C-MARKETPLACE-ID": marketplaceId,
        accept: "application/json",
      },
      signal: AbortSignal.timeout(12000),
    });
  } catch {
    throw new Error("EBAY_UPSTREAM_UNAVAILABLE");
  }
  if (!response.ok) throw new Error("EBAY_UPSTREAM_HTTP_" + response.status);
  let payload;
  try { payload = await response.json(); }
  catch { throw new Error("EBAY_UPSTREAM_INVALID_RESPONSE"); }

  const observedAt = new Date(now()).toISOString();
  const items = Array.isArray(payload.itemSummaries) ? payload.itemSummaries : [];
  return {
    status: "ok",
    source: "ebay_browse_api",
    source_mode: auth.apiEnv,
    platform: "ebay",
    marketplace_id: marketplaceId,
    data_scope: "ebay_browse_item_summary_search",
    observed_at: observedAt,
    total: Number.isSafeInteger(Number(payload.total)) ? Number(payload.total) : null,
    offers: items.map((item) => normalizeItem(item, observedAt, marketplaceId, auth.apiEnv)).filter(Boolean),
    notice: auth.apiEnv === "sandbox"
      ? "Sandbox data only; not real marketplace listings."
      : "Browse API listing prices. Shipping is only included when returned in the first shipping option; currency is not converted.",
  };
}
