# Security boundaries

- No login automation is included.
- No passwords, SMS codes, cookies, browser profiles, or session tokens are accepted by any endpoint.
- V1 order records intentionally exclude recipient names, phone numbers, shipping addresses, and payment credentials.
- `READ_TOKEN` is for ChatGPT read/calculation access only.
- `WRITE_TOKEN` is for a future local collector only.
- `SITES_TEST_TOKEN` is temporary and must be removed after the egress probe.
- The Worker does not echo authorization headers or tokens.
- Do not enable permissive CORS by default. The planned Sites → Worker call is server-to-server HTTPS.
- Keep order IDs and item IDs scoped by platform.
- D1 writes use unique constraints and idempotency records.
- This scaffold is not production-hardened until deployed with secrets, rate limits, monitoring, and remote D1 migration verification.