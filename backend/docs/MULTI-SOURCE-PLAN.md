# Multi-source shopping data providers

This document records provider contracts and the evidence required before enabling live traffic.
A listed marketplace is not considered integrated merely because an MCP tool or SDK exists.

## Provider status

| Provider | Scope | Auth / approval | Current status | Decision |
|---|---|---|---|---|
| Pinduoduo Duoduo Jinbao | Limited affiliate catalog search | Open Platform app credentials, Duoduo Jinbao binding, approved API permission, verified safe category map | Existing adapter; live use depends on deployment secrets and platform quota | Keep |
| Yuantoutao MCP | Aggregated Taobao/JD/PDD search and comparison tools | Provider-issued agent key and provider terms | Separate read-only bridge implemented; live handshake not yet verified | Keep as aggregate source |
| eBay Browse API | Marketplace item search and summaries | Free developer account credentials; production Buy API access is limited-release / partner approval | Adapter implemented; sandbox tests only; production gated | Add after approval |
| Shopme Agent | Hosted 8-marketplace product index (per its community wrapper) | Shopme account connection, approval and quota; hosted service processes queries | Third-party hosted service; privacy and terms require review | Optional, disabled by default |
| Amazon Creators API | Amazon product catalog search and details | Associates enrollment, API registration and eligibility (10 qualifying sales within trailing 30 days, per current docs) | No adapter; eligibility must be met | Later |
| Taobao Alliance | Affiliate material search | Taobao Alliance publisher account, AppKey/secret, approved permissions and media/PID setup | Candidate; reuse audited official API adapter after credentials and permission probe | Later |
| JD Union | Affiliate catalog/search | JD Union publisher account, app credentials, approved API permission and placement IDs | Candidate; public sample reports search permission blocked | Later |
| AliExpress | Affiliate product catalog | Current developer/affiliate access and current API contract required | Older Affiliate API documentation is marked deprecated | Do not implement from legacy docs |
| 1688 | Wholesale catalog | Buyer/supplier account and approved Open Platform API scope | No general public product-search contract verified | Research only |
| Douyin / Xiaohongshu | Consumer marketplace discovery | Official partner/seller scope varies; no general public consumer-search API verified | No scraper or unofficial session reuse | Research only |
| Walmart | Marketplace product catalog | Marketplace/supplier or approved partner access | Seller-oriented APIs are not equivalent to public consumer search | Research only |
| Shopify | Independent merchant catalogs | Per-store Storefront API access and merchant domain/token | Store-specific, not a global marketplace index | Future store connector |

## eBay adapter

- backend/src/ebay.js implements OAuth client-credentials and Browse API item-summary search.
- Only configured safe consumer categories are queryable; category IDs must be verified from eBay taxonomy.
- Supported marketplaces: US, GB, DE, AU, CA, FR, IT, ES, JP.
- Sandbox mode is explicitly marked as test data and must never be presented as live offers.
- Production mode is blocked unless EBAY_PRODUCTION_ACCESS=confirmed.
- Prices remain in source currency. No implicit FX conversion or shipping-as-zero assumptions.
- The adapter is read-only; it does not access carts, checkout, bids, or orders.

## Secret configuration

- EBAY_CLIENT_ID
- EBAY_CLIENT_SECRET
- EBAY_API_ENV (sandbox or production; defaults to production)
- EBAY_PRODUCTION_ACCESS (must equal confirmed for production)
- EBAY_SAFE_CATEGORY_MAP (JSON map of supported category keys to verified eBay category IDs)

Never commit provider secrets or place them in chat messages. Use Cloudflare Worker Secrets.

## Admission criteria for any additional provider

1. Official API or explicit provider authorization; no login-cookie scraping.
2. Written or public terms permit the intended personal search use.
3. Exact tool/API contract and auth model inspected.
4. Live response fixture captured with timestamp, currency, shipping, and product URL.
5. Rate limits, quotas, retention, and privacy impact documented.
6. Adapter unit tests and provider contract tests pass.
7. Search results identify source and observation time; incomplete data stays unknown.
8. Provider cannot execute purchases, payments, account changes, or fulfilment.

## Important source findings

- Shopme is a hosted service. Its published privacy policy says search text and submitted reference images are sent to its service, usage/authorization records are retained, and the MCP service runs on US infrastructure. It is not treated as a local no-key data source.
- mcp-cn-commerce targets seller-authorized business data, not a universal public product catalog; its own README marks live merchant verification as incomplete.
- EastMG dsh-shopping-mcp is a useful MIT reference for official affiliate API adapters. Its README reports real PDD and Taobao tests, but JD product search is blocked by API permission. Reuse only after code/license review; do not assume all three platforms are live.