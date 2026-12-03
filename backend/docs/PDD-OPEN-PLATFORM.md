# Pinduoduo Open Platform search adapter

## Scope

The Worker queries the official Duoduo Jinbao goods-search API. This is a limited promotion-catalog search, not a complete search of every Pinduoduo listing.

Official references:
- https://open.pinduoduo.com/application/document/api?id=pdd.ddk.goods.search
- https://open.pinduoduo.com/

The adapter uses the official router gateway and key-sorted MD5 signing. It does not log in to consumer accounts, read browser sessions, request cookies, or bypass platform access controls.

## Endpoints

- GET /api/v1/search/pdd — authenticated REST endpoint.
- POST /mcp — authenticated Streamable HTTP MCP endpoint.

The initial MCP release exposes only search_pdd_products. It accepts a keyword, page settings, coupon preference, and one of four supported consumer categories: electronics, computers, home_appliances, or school_supplies.

## Worker configuration

Set these as Worker secrets; never commit values:
- PDD_CLIENT_ID
- PDD_CLIENT_SECRET
- READ_TOKEN

Set PDD_SAFE_CATEGORY_MAP as a Worker secret after verifying numeric category IDs through the official category API. Only map the supported category keys to matching verified categories. Do not add this binding to [vars] in wrangler.toml; the deployment workflow installs it with the other Worker secrets.

## Data and limitations

Returned records include a stable goods sign/ID when supplied, title, optional brand and seller, optional image, normal price and group price in integer fen, coupon conditions, search ID, and observation timestamp.

The adapter does not invent a product detail URL. It leaves product_url null until a trustworthy detail URL or official link-generation flow is implemented.

Search results do not reliably provide complete SKU specifications. Model, specification, package quantity, and shipping remain unverified where not returned. Search-snippet prices are not checkout-confirmed prices. Coupon values are not silently deducted from normal price, and group price remains separate.

## Rate and error behavior

- Page is limited to 1-10 and page size to 1-20.
- No automatic retry loop is used.
- Credentials and signatures are never included in responses.
- Results are live responses and are not persisted to D1 in this stage.
- The MCP endpoint requires the server-side READ_TOKEN and exposes no write or purchase tools.
