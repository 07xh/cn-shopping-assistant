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
