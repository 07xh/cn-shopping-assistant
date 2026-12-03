# Product catalog and comparison API (V1.3.0)

## Scope and data provenance

V1.3 adds a normalized offer-snapshot catalog. It stores product offers that have already been collected by an authorized source or explicitly supplied by the user. The Worker does **not** search Pinduoduo, Taobao/Tmall, or JD by itself, does not log into marketplace accounts, and does not bypass access controls.

Every offer records:
- marketplace and source offer ID;
- title, brand, model, normalized specification map, package quantity, and condition;
- seller and seller classification (only when evidenced by the source);
- product detail URL (HTTPS and marketplace-host validated);
- listing/promotion/group-buy/subsidy/user-reported price type;
- price and shipping as integer fen, with unknown shipping stored as null;
- evidence grade and source observation timestamp;
- availability as observed, or unknown.

Currency is fixed to CNY. The database does not collect account cookies, login credentials, phone numbers, recipient names, or delivery addresses.

## Write endpoint

POST /api/v1/products/ingest

Requires Authorization: Bearer WRITE_TOKEN. One request accepts 1–100 offers and a stable batch_id. Replaying the same batch and payload returns the saved result with replayed=true; reusing the ID with changed content returns 409. Offers are uniquely identified by (platform, offer_id). An older observed_at snapshot cannot overwrite a newer stored offer.

Minimal example:

    {
      "schema_version": 1,
      "batch_id": "collector-run-20261203-001",
      "offers": [{
        "platform": "pdd",
        "offer_id": "source-offer-123",
        "title": "Example Phone 256GB Black",
        "brand": "ExampleBrand",
        "model": "Model-X",
        "specifications": {"color": "Black", "storage": "256 GB"},
        "package_quantity": 1,
        "condition": "new",
        "seller": "Seller name",
        "seller_type": "unknown",
        "product_url": "https://mobile.pinduoduo.com/goods.html?goods_id=123",
        "price_minor": 258000,
        "shipping_minor": null,
        "price_kind": "listing",
        "price_evidence": "detail_page",
        "availability": "unknown",
        "observed_at": "2026-12-03T09:00:00+08:00"
      }]
    }

product_url may be null when no trustworthy detail URL is available. If supplied, its HTTPS hostname must belong to the declared marketplace:
- PDD: pinduoduo.com or yangkeduo.com
- Taobao/Tmall: taobao.com or tmall.com
- JD: jd.com or 3.cn

The URL check prevents obvious cross-platform link attribution errors; it does not prove that the page exists or that the offer fields match the page.

## Read endpoints

Both require Authorization: Bearer READ_TOKEN.

### GET /api/v1/products

Search stored offers using at least one of q, brand, or model. Optional platform=pdd|taobao|jd narrows results. Returns up to 100 newest matching snapshots with price evidence, shipping, and identity quality.

### GET /api/v1/products/compare

Uses the same filters and returns separate groups:

- **A — exact SKU identity:** brand, model, specification map, package quantity, and condition are all present. Only identical normalized SKU groups found on multiple platforms are placed in same_sku and are eligible for cross-platform comparison.
- **B — near match:** brand and model are known, but specifications, package quantity, or condition differ. Returned in near_matches; never ranked as the same SKU.
- **C — unverified:** insufficient identity information. Returned in unverified; excluded from cross-platform ranking.
- Complete SKUs seen on only one platform are returned in single_platform_skus.

observed_total_minor is price_minor + shipping_minor only when shipping is known. Unknown shipping remains null, never zero. lowest_observed_total_minor is an observed value, not a universal checkout price. Coupon eligibility, stacking, membership, new-user, regional, and payment-method conditions are not inferred here.

## Evidence grades

- detail_page: the corresponding offer and SKU were checked on a product detail page.
- search_snippet: the value came from a marketplace search card/snippet and was not checked on the detail page.
- user_provided: the value was supplied by the user.

The API stores the submitted grade; it does not independently verify the collector's claim. Consumers must display the grade and observation timestamp.

## Current release boundary

V1.3.0 delivers the catalog schema, validated ingestion, idempotency, stale-snapshot protection, search, exact-SKU grouping, near-match separation, and automated tests. Live marketplace search adapters, product page verification, coupon discovery, and mobile UI are not included in this release.
