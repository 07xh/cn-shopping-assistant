import test from "node:test";
import assert from "node:assert/strict";
import { normalizePddGoods, pddSignature, searchPddOpenPlatform } from "../src/pdd.js";
import worker from "../src/index.js";

test("PDD signature follows sorted key-value MD5 signing", () => {
  assert.equal(pddSignature({ foo: "bar" }, "secret"), "1395482FE1E44903B2635F35B2516581");
  assert.equal(
    pddSignature({ b: "2", a: "1" }, "s"),
    "5EE29085AF57D942F21F1C5BA3C2A90A"
  );
  assert.equal(
    pddSignature({ a: "1", b: "2" }, "s"),
    "5EE29085AF57D942F21F1C5BA3C2A90A"
  );
});

test("PDD goods are normalized without inventing a product URL or SKU", () => {
  const offer = normalizePddGoods({
    goods_sign: "stable-goods-sign",
    goods_name: "Example Router AX3000",
    brand_name: "ExampleBrand",
    mall_name: "Example Official Store",
    min_normal_price: 129900,
    min_group_price: 119900,
    has_coupon: true,
    coupon_discount: 1000,
    coupon_min_order_amount: 100000,
    coupon_start_time: 1796256000,
    coupon_end_time: 1796342400,
    goods_image_url: "https://img.example.com/router.png",
    category_name: "Consumer Electronics",
    cat_id: 1001,
    sales_tip: "1k+ sold",
    unified_tags: ["same SKU"],
  }, "2026-12-03T00:00:00.000Z", "search-1");

  assert.equal(offer.offer_id, "stable-goods-sign");
  assert.equal(offer.price_minor, 129900);
  assert.equal(offer.group_price_minor, 119900);
  assert.equal(offer.coupon_discount_minor, 1000);
  assert.equal(offer.coupon_min_order_minor, 100000);
  assert.equal(offer.price_evidence, "search_snippet");
  assert.equal(offer.condition, "unknown");
  assert.equal(offer.model, null);
  assert.equal(offer.product_url, null);
  assert.equal(offer.image_url, "https://img.example.com/router.png");
  assert.equal(offer.source_metadata.search_id, "search-1");
});

test("PDD search uses the official gateway, category scope, and server-side credentials", async () => {
  let requestedUrl = null;
  const result = await searchPddOpenPlatform({
    keyword: "Example Router AX3000",
    categoryId: "1001",
    page: 1,
    pageSize: 10,
    withCoupon: true,
    env: { PDD_CLIENT_ID: "client-test", PDD_CLIENT_SECRET: "secret-test" },
    now: () => Date.parse("2026-12-03T00:00:00.000Z"),
    fetchImpl: async (url, options) => {
      requestedUrl = new URL(url);
      assert.equal(options.method, "GET");
      return {
        ok: true,
        json: async () => ({
          goods_search_response: {
            search_id: "search-1",
            total_count: 1,
            goods_list: [{
              goods_sign: "goods-1",
              goods_name: "Example Router AX3000",
              min_normal_price: 129900,
              min_group_price: 119900,
              has_coupon: false,
            }],
          },
        }),
      };
    },
  });

  assert.equal(requestedUrl.origin + requestedUrl.pathname, "https://gw-api.pinduoduo.com/api/router");
  assert.equal(requestedUrl.searchParams.get("type"), "pdd.ddk.goods.search");
  assert.equal(requestedUrl.searchParams.get("cat_id"), "1001");
  assert.equal(requestedUrl.searchParams.get("use_customized"), "false");
  assert.equal(requestedUrl.searchParams.get("with_coupon"), "true");
  assert.ok(requestedUrl.searchParams.get("sign"));
  assert.equal(result.source, "pdd_open_platform");
  assert.equal(result.offers.length, 1);
});

test("PDD search fails closed without server-side credentials", async () => {
  await assert.rejects(
    searchPddOpenPlatform({
      keyword: "Example Router",
      categoryId: "1001",
      env: {},
      fetchImpl: async () => { throw new Error("must not call network"); },
    }),
    /PDD_OPEN_PLATFORM_NOT_CONFIGURED/
  );
});


test("PDD Worker search is authenticated and restricted to configured safe categories", async () => {
  const env = {
    READ_TOKEN: "read-test-token",
    PDD_SAFE_CATEGORY_MAP: JSON.stringify({ electronics: "1001" }),
  };
  const unauthorized = await worker.fetch(new Request(
    "https://worker.test/api/v1/search/pdd?q=router&category=electronics"
  ), env);
  assert.equal(unauthorized.status, 401);

  const unsupported = await worker.fetch(new Request(
    "https://worker.test/api/v1/search/pdd?q=router&category=other",
    { headers: { authorization: "Bearer read-test-token" } }
  ), env);
  assert.equal(unsupported.status, 400);

  const missingCredentials = await worker.fetch(new Request(
    "https://worker.test/api/v1/search/pdd?q=router&category=electronics",
    { headers: { authorization: "Bearer read-test-token" } }
  ), env);
  assert.equal(missingCredentials.status, 503);
  assert.equal((await missingCredentials.json()).error.code, "PDD_OPEN_PLATFORM_NOT_CONFIGURED");
});
