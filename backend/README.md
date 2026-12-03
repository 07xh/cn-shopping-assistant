# 国内电商助手 V1.2 后端

Cloudflare Workers + D1. Current scope: simulated PDD/Taobao/JD order records only. No account login, no cookie collection, no real personal order access.

## Included
- D1 schema and migration
- OpenAPI 3.1 contract for the future private ChatGPT tool
- Workers API: liveness and D1 readiness checks, ingest, filtered order search, exact order detail, statistics, sync status, coupon calculation
- Independent READ/WRITE Bearer tokens
- Temporary Sites egress probe route
- Idempotent ingest batches, source-version protection, sequential cursor checks, and stable order-line keys
- Filter-bound keyset pagination
- Sample PDD, Taobao, and JD fixture payloads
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
See [docs/DEPLOY.md](docs/DEPLOY.md), [docs/API.md](docs/API.md), [docs/CHATGPT-INTEGRATION.md](docs/CHATGPT-INTEGRATION.md), and [docs/SITES-EGRESS.md](docs/SITES-EGRESS.md).

## Important status
This archive is source code only. It has not been deployed to Cloudflare, connected to a D1 database, or connected to the existing Sites MCP plugin. No credentials were requested or stored.