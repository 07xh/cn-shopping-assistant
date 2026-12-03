# CN Shopping Assistant

Personal cross-platform shopping comparison backend.

## Current release

The V1.3.0 backend source is committed under [`backend/`](backend/README.md).

- Runtime target: Cloudflare Workers + D1
- Includes Worker API, D1 migration, OpenAPI 3.1 contract, fixtures, smoke test, and automated tests
- Current scope: order ingestion/query, sync state, statistics, deterministic coupon calculation, and a normalized stored product-offer catalog with A/B/C SKU comparison
- Product search endpoints query stored snapshots only; live marketplace search integrations are not yet implemented or verified

## Development

Run the test suite from `backend/`:

```bash
npm test
```

Node.js 22+ and Python 3 are required. GitHub Actions runs the same test command on pushes and pull requests.

## Security

Never commit real API keys, access tokens, cookies, account credentials, or production `.dev.vars` files. Use `.dev.vars.example` only as a template and configure production secrets through Cloudflare secret bindings.

## License

No license has been added yet. Until a license is selected, the source is publicly viewable but reuse and redistribution are not granted by default.
