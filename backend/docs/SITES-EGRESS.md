# Existing Sites MCP: outbound HTTPS verification

This is the follow-on test after the Worker is deployed. It does not read marketplace accounts or order data.

## Required Worker-side setup

Set a short-lived secret on the Worker:
```bash
npx wrangler secret put SITES_TEST_TOKEN
```

Use a newly generated temporary value. Do not reuse `READ_TOKEN` or `WRITE_TOKEN`.

## Existing private Site tool behavior

Update the existing private Site `MCP Mobile Test`; do not create another Site or plugin.

Keep the tool:
- named `mobile_test`
- no input parameters
- read-only

It must make these server-side HTTPS requests:

1. `GET <WORKER_URL>/healthz`
   - no Authorization header
   - expect HTTP 200 and marker `WORKER_HTTPS_REACHABLE_2026`

2. `GET <WORKER_URL>/api/test/sites-egress`
   - set `Authorization: Bearer <SITES_TEST_TOKEN>`
   - expect HTTP 200 and marker `SITES_WORKERS_EGRESS_2026`

3. `GET <WORKER_URL>/api/test/sites-egress`
   - omit Authorization
   - expect HTTP 401

Return only the three status codes and JSON response bodies. Never return or log the token itself.

The Site must keep the temporary token in a server-side secret/configuration facility if one is available. If the Site environment cannot store a secret securely, do not put a long-lived token into the Site source; use a disposable one-time test token and rotate/delete it immediately after the test.

## Acceptance

- HTTPS request succeeds from the Sites runtime.
- Correct Bearer header survives the outbound request.
- Missing Bearer is rejected with 401.
- No token value appears in tool output.

After acceptance, remove the Worker secret:
```bash
npx wrangler secret delete SITES_TEST_TOKEN
```
The probe endpoint then returns 404. The production API continues to use separate `READ_TOKEN` and `WRITE_TOKEN`.