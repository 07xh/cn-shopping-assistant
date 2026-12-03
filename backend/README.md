# 国内电商助手 V1.4 后端

Cloudflare Workers + D1. V1.3 adds a product-offer catalog and exact-SKU comparison layer. The Worker searches stored offer snapshots and includes a limited, read-only PDD Open Platform search adapter. It is not a complete PDD marketplace search, and Taobao/JD live adapters are not included. No account login, cookie collection, or personal order access.

## Included
- D1 schema and migrations (orders plus product catalog)
- OpenAPI 3.1 contract for the future private ChatGPT tool
- Workers API: liveness and D1 readiness checks, ingest, filtered order search, exact order detail, statistics, sync status, coupon calculation
- Independent READ/WRITE Bearer tokens
- Temporary Sites egress probe route
- Idempotent ingest batches, source-version protection, sequential cursor checks, and stable order-line keys
- Filter-bound keyset pagination
- Sample PDD, Taobao, and JD order fixture payloads
- Product-offer ingestion with source attribution, URL host checks, idempotency, and stale-snapshot protection
- Stored product-offer search and A/B/C SKU identity comparison
- Limited PDD Open Platform search with server-side signing and safe category allowlisting
- Windows PowerShell smoke-test script
- Secret-safe local variables example and `.gitignore`
- Node unit/integration tests and SQLite schema tests

## Requirements
- Node.js 22 or newer for the local integration test suite.
- A Cloudflare account with permission to create a Worker and D1 database for deployment.

## Local checks
```bash
npm test
```

## Deployment
See [docs/DEPLOY.md](docs/DEPLOY.md), [docs/API.md](docs/API.md), [docs/PRODUCT-CATALOG.md](docs/PRODUCT-CATALOG.md), [docs/PDD-OPEN-PLATFORM.md](docs/PDD-OPEN-PLATFORM.md), [docs/SITES-MCP-INTEGRATION.md](docs/SITES-MCP-INTEGRATION.md), [docs/CHATGPT-INTEGRATION.md](docs/CHATGPT-INTEGRATION.md), and [docs/SITES-EGRESS.md](docs/SITES-EGRESS.md).

## Important status
This repository contains source code only. V1.4 includes a limited, read-only PDD Open Platform promotion-catalog search adapter and an authenticated Streamable HTTP MCP endpoint. Neither is deployed yet. Cloudflare production deployment, remote D1 migrations, Worker secrets, and verified PDD safe-category mappings remain unconfigured. No credentials were requested or stored.

## ChatGPT MCP endpoint

The Worker includes an authenticated Streamable HTTP MCP endpoint at POST /mcp. The first release exposes only the read-only search_pdd_products tool and is restricted to verified consumer product categories. See docs/SITES-MCP-INTEGRATION.md for the existing private Site integration contract. Deployment and Site-side configuration are still required before the tool is callable from ChatGPT.
