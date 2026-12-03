import test from "node:test";
import assert from "node:assert/strict";
import { searchEbayProducts } from "../src/ebay.js";

const baseEnv = {
  EBAY_CLIENT_ID: "test-client",
  EBAY_CLIENT_SECRET: "test-secret",
  EBAY_API_ENV: "sandbox",
  EBAY_SAFE_CATEGORY_MAP: JSON.stringify({ electronics: "9355" }),
};

test("eBay search obtains OAuth token and normalizes Browse API offers", async () => {
  const calls = [];
  const result = await searchEbayProducts({
    query: "USB-C hub",
    category: "electronics",
    marketplaceId: "EBAY_US",
    limit: 5,
    env: baseEnv,
    now: () => 1_800_000_000_000,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).includes("/identity/v1/oauth2/token")) {
        return new Response(JSON.stringify({ access_token: "sandbox-token", expires_in: 3600 }), { status: 200 });
      }
      return new Response(JSON.stringify({
        total: 1,
        itemSummaries: [{
          itemId: "v1|123|0",
          title: "USB-C Hub 7-in-1",
          itemWebUrl: "https://www.ebay.com/itm/123",
          image: { imageUrl: "https://i.ebayimg.com/image.jpg" },
          price: { value: "29.99", currency: "USD" },
          shippingOptions: [{ shippingCost: { value: "4.99", currency: "USD" } }],
          condition: "New",
          seller: { username: "seller" },
        }],
      }), { status: 200 });
    },
  });
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /api\.sandbox\.ebay\.com\/identity/);
  assert.equal(calls[1].init.headers["X-EBAY-C-MARKETPLACE-ID"], "EBAY_US");
  assert.equal(result.source_mode, "sandbox");
  assert.equal(result.offers[0].price_minor, 2999);
  assert.equal(result.offers[0].shipping_minor, 499);
  assert.equal(result.offers[0].currency, "USD");
});

test("eBay production mode is blocked until production access is confirmed", async () => {
  await assert.rejects(() => searchEbayProducts({
    query: "USB-C hub",
    category: "electronics",
    env: { ...baseEnv, EBAY_API_ENV: "production", EBAY_PRODUCTION_ACCESS: "pending" },
    fetchImpl: async () => { throw new Error("must not call upstream"); },
  }), /EBAY_PRODUCTION_ACCESS_NOT_CONFIRMED/);
});

test("eBay requires a verified safe category mapping", async () => {
  await assert.rejects(() => searchEbayProducts({
    query: "USB-C hub",
    category: "electronics",
    env: { ...baseEnv, EBAY_SAFE_CATEGORY_MAP: "{}" },
    fetchImpl: async () => { throw new Error("must not call upstream"); },
  }), /EBAY_CATEGORY_NOT_CONFIGURED/);
});

test("eBay rejects unsupported categories and invalid marketplaces", async () => {
  await assert.rejects(() => searchEbayProducts({
    query: "USB-C hub", category: "unknown", env: baseEnv,
  }), /EBAY_INVALID_CATEGORY/);
  await assert.rejects(() => searchEbayProducts({
    query: "USB-C hub", category: "electronics", marketplaceId: "EBAY_CN", env: baseEnv,
  }), /EBAY_INVALID_MARKETPLACE/);
});

test("eBay rejects restricted query terms before network access", async () => {
  await assert.rejects(() => searchEbayProducts({
    query: "restricted-query-test-token", category: "electronics", env: baseEnv,
    fetchImpl: async () => { throw new Error("must not call upstream"); },
  }), /EBAY_UNSUPPORTED_QUERY/);
});

test("eBay JPY prices use zero-decimal minor units", async () => {
  const result = await searchEbayProducts({
    query: "USB-C hub",
    category: "electronics",
    marketplaceId: "EBAY_JP",
    limit: 5,
    env: { ...baseEnv, EBAY_SAFE_CATEGORY_MAP: JSON.stringify({ electronics: "9355" }) },
    now: () => 1_800_000_000_000,
    fetchImpl: async (url) => {
      if (String(url).includes("/identity/v1/oauth2/token")) {
        return new Response(JSON.stringify({ access_token: "sandbox-jp-token", expires_in: 3600 }), { status: 200 });
      }
      return new Response(JSON.stringify({
        total: 1,
        itemSummaries: [{
          itemId: "v1|456|0",
          title: "USB-C Hub",
          price: { value: "2980", currency: "JPY" },
        }],
      }), { status: 200 });
    },
  });
  assert.equal(result.offers[0].price_minor, 2980);
});
