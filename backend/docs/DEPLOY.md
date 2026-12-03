# Deploy guide

This project is a deployment-ready scaffold, not a deployed service. No Cloudflare account has been accessed and no production token has been created.

## 1. Create a separate D1 database

Create a dedicated `cn-shopping-db` database in the same Cloudflare account if desired. Do **not** bind this service to the existing Academic OS `ACADEMIC_DB` database; keep e-commerce data isolated from dorm-os academic records.


In Cloudflare Dashboard:
1. Open Workers & Pages → D1 SQL Database.
2. Create a database named `cn-shopping-db`.
3. Copy its database ID into `wrangler.toml` at `database_id`.

Or with Wrangler:
```bash
npx wrangler d1 create cn-shopping-db
```
Copy the returned `database_id` into `wrangler.toml`.

## 2. Install and migrate

```bash
npm install
npm run db:local
```

After local tests pass, apply to the remote D1:
```bash
npm run db:remote
```

## 3. Set secrets

Use three different randomly generated values:
```bash
npx wrangler secret put READ_TOKEN
npx wrangler secret put WRITE_TOKEN
npx wrangler secret put SITES_TEST_TOKEN
```

- `READ_TOKEN`: only ChatGPT Sites tools use this.
- `WRITE_TOKEN`: only a future Windows collector uses this.
- `SITES_TEST_TOKEN`: temporary egress test only; remove or rotate after the probe.

The future collector must send the current `previous_cursor` and each order's source-provided `source_updated_at`. See `docs/API.md` for the exact V1.1 contract.

Never put secrets in source files, `wrangler.toml`, fixtures, plugin instructions, or chat messages.

## 4. Deploy

```bash
npm run deploy
```

Check liveness and D1 readiness separately:
```bash
curl -i https://<worker-subdomain>.workers.dev/healthz
curl -i https://<worker-subdomain>.workers.dev/readyz
```
`/healthz` confirms the Worker is reachable. `/readyz` must return HTTP 200 with `database: "reachable"` before running ingest smoke tests; a 503 means the D1 binding or database needs attention.

## 5. Test auth boundaries

No token:
```bash
curl -i https://<worker-subdomain>.workers.dev/api/test/sites-egress
```
Expected: 401.

Wrong token:
```bash
curl -i -H "Authorization: Bearer wrong" \
  https://<worker-subdomain>.workers.dev/api/test/sites-egress
```
Expected: 401.

Correct temporary test token:
```bash
curl -i -H "Authorization: Bearer <SITES_TEST_TOKEN>" \
  https://<worker-subdomain>.workers.dev/api/test/sites-egress
```
Expected: 200 and marker `SITES_WORKERS_EGRESS_2026`.

Then ask the existing private Sites MCP tool to make server-side HTTPS fetches to `/healthz` and `/api/test/sites-egress`, and return only status codes and response JSON. Never ask it to print the Bearer token.

## 6. Seed simulation data

Use the fixtures in `fixtures/` with `POST /api/v1/ingest` and `WRITE_TOKEN`. Send the same fixture twice:
- First request inserts one order and one item.
- Second request with the same batch ID and identical body returns `replayed: true` and does not create duplicates.

For a second idempotency test, send the same batch ID with modified content; expected HTTP 409.

## 7. Remove the probe secret

After egress testing:
```bash
npx wrangler secret delete SITES_TEST_TOKEN
```
The test route becomes disabled (404). Keep READ_TOKEN and WRITE_TOKEN separate.


## 8. Windows smoke test

After deployment and after setting `READ_TOKEN` and `WRITE_TOKEN`, run from PowerShell 7 or Windows PowerShell:

```powershell
.\scripts\smoke-test.ps1 -WorkerUrl "https://<your-worker>.workers.dev"
```

The script prompts for both tokens as hidden input, creates one synthetic order with a random ID, sends the same batch twice, verifies replay/idempotency, verifies read/write token separation, and checks the saved sync cursor. It does not log token values and does not read any marketplace account.

## V1.3 product catalog migration

The V1.3 release adds `migrations/0002_product_catalog.sql`. Apply all pending migrations with the existing `npm run db:remote` command before enabling the product-offer API. This creates only the catalog tables and indexes; it does not connect to or fetch data from PDD, Taobao, or JD. Configure the existing separate `READ_TOKEN` and `WRITE_TOKEN` secrets as documented above. Do not put either token in a browser or mobile app.


## PDD Open Platform search setup (V1.4)

1. Create/approve an application through the official PDD Open Platform and obtain the application credentials.
2. Configure Worker secrets `PDD_CLIENT_ID` and `PDD_CLIENT_SECRET` with `wrangler secret put`; never put them in the repository or Site/browser code.
3. Retrieve official category IDs through the PDD category API and map only the supported safe category keys in `PDD_SAFE_CATEGORY_MAP`.
4. Keep the existing `READ_TOKEN` on the Worker and store it only in the Site MCP server's secret configuration.
5. Test `/api/v1/search/pdd` with one supported category. The adapter returns limited Duoduo Jinbao promotion-catalog results, not the entire marketplace.

The current PDD adapter does not persist search results to D1 and does not claim verified SKU identity or product detail URLs. The Site MCP server should expose it as a live search tool and label results as search-snippet evidence.


## V1.4 MCP endpoint smoke test

After deployment and after setting the Worker `READ_TOKEN`, test the MCP endpoint without exposing the token in logs:

```bash
curl -i -X POST "https://<worker-subdomain>.workers.dev/mcp" \
  -H "Authorization: Bearer <READ_TOKEN>" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"smoke-test","version":"1.0.0"}}}'
```

Then list tools:

```bash
curl -i -X POST "https://<worker-subdomain>.workers.dev/mcp" \
  -H "Authorization: Bearer <READ_TOKEN>" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  --data '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'
```

Expected: only the read-only `search_pdd_products` tool is listed. Missing `READ_TOKEN` must return 401; missing PDD credentials or an unconfigured safe-category mapping must return an explicit unavailable/configuration error. Do not treat a successful MCP handshake as proof that upstream PDD search is configured.

The existing private ChatGPT Site has a separate Site-side registration step. Preserve its current App identity and `mobile_test` tool; do not create a duplicate Site. The Site must be configured to call the deployed Worker endpoint with `READ_TOKEN` stored server-side. The Site/plugin metadata archive does not contain the Site's MCP tool implementation, so publishing a plugin metadata update alone does not register a new tool.


## GitHub Actions deployment (V1.5)

A manual deployment workflow is available at \`.github/workflows/deploy-worker.yml\`. It runs only when manually dispatched with the exact confirmation text \`DEPLOY\`. Before using it:

1. Create a **dedicated** Cloudflare D1 database named \`cn-shopping-db\`. Do not reuse the Academic OS database.
2. Add these repository Actions secrets:
   - \`CLOUDFLARE_API_TOKEN\` — scoped to the target account with Workers Scripts edit and D1 edit permissions.
   - \`CLOUDFLARE_ACCOUNT_ID\`.
   - \`CN_SHOPPING_D1_DATABASE_ID\` — the UUID of the dedicated database.
   - \`CN_SHOPPING_READ_TOKEN\` and \`CN_SHOPPING_WRITE_TOKEN\` — distinct, randomly generated tokens.
   - \`CN_SHOPPING_PDD_CLIENT_ID\` and \`CN_SHOPPING_PDD_CLIENT_SECRET\` — approved Open Platform application credentials.
   - \`CN_SHOPPING_PDD_SAFE_CATEGORY_MAP\` — JSON object containing only supported category keys mapped to category IDs verified from the official platform API.
3. Review the D1 target and category mapping. The workflow validates the mapping, replaces only the placeholder D1 ID in a temporary runner copy, runs the full test suite, writes secrets to the Worker, applies remote migrations, and deploys.
4. Dispatch **Deploy Cloudflare Worker** from the Actions tab and enter \`DEPLOY\`.

The workflow never prints secret values. Do not paste API tokens or credentials into ChatGPT. If the secrets or verified category mapping are not ready, do not dispatch the workflow.


Optional repository variable for post-deploy smoke tests:

- `CN_SHOPPING_WORKER_URL` — the deployed Worker base URL, for example your own `workers.dev` hostname. When this variable is set, the workflow checks `/healthz`, `/readyz`, performs an authenticated MCP initialization, and verifies that `search_pdd_products` is listed. When it is absent, deployment can still complete, but this post-deploy smoke test is skipped.


## Yuantoutao MCP read-only bridge

1. Obtain a free Yuantoutao agent key from the provider's official developer console or
   trial flow. Review the provider's terms and privacy policy before use.
2. For GitHub Actions deployment, save it as the repository Actions secret
   `CN_SHOPPING_YUANTOUTAO_API_KEY`. The deploy workflow writes it to the Worker as
   `YUANTOUTAO_API_KEY` only when the optional secret is present. For a manual Wrangler
   deployment, run `npx wrangler secret put YUANTOUTAO_API_KEY` and enter the key locally.
3. Keep the existing `READ_TOKEN` configured. The private ChatGPT Site authenticates
   to the Worker with `READ_TOKEN`; the Worker alone attaches `YUANTOUTAO_API_KEY`
   to upstream requests.
4. The new read-only MCP endpoint is
   `https://<worker-host>/mcp/yuantoutao`. It proxies Streamable HTTP MCP and filters
   upstream tool discovery/calls to search and comparison tools only.
5. Verify `tools/list` contains the approved search/comparison tools and excludes
   transaction/fulfillment tools. Test a normal consumer-electronics search and a
   comparison. Do not enable order creation, payment, logistics, or after-sales tools.

Do not put the Yuantoutao key in GitHub, `.dev.vars.example`, browser code, the ChatGPT
Site definition, or chat messages. For local development only, place a test key in the
ignored `.dev.vars` file.


## Optional eBay Browse API provider

The Worker includes an eBay Browse API adapter. Production access to eBay Buy APIs is limited-release and requires eBay approval; developer credentials alone do not prove production access. Sandbox results are test data only.

For a future authorized deployment, add these optional GitHub Actions repository secrets:

- `CN_SHOPPING_EBAY_CLIENT_ID`
- `CN_SHOPPING_EBAY_CLIENT_SECRET`
- `CN_SHOPPING_EBAY_SAFE_CATEGORY_MAP` — JSON mapping of approved consumer categories to verified eBay category IDs.
- `CN_SHOPPING_EBAY_API_ENV` — `sandbox` or `production`.
- `CN_SHOPPING_EBAY_PRODUCTION_ACCESS` — set to `confirmed` only after eBay grants production Buy API access.

The deploy workflow writes the eBay secrets only when the client ID, client secret, and category map are all present. Production search is blocked unless the explicit production-access confirmation is configured. Never mark sandbox data as live listings.
