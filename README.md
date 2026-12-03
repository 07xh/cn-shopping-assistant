# CN Shopping Assistant

Personal cross-platform shopping comparison backend.

## Project status

This is an early-stage project. The public repository has been initialized; the complete V1.2.0 source package is being prepared for publication after source-level security review.

## Planned baseline

- Runtime target: Cloudflare Workers + D1
- Backend foundation: API routes, D1 migration, OpenAPI specification, sample ingestion fixtures, smoke tests, and unit tests
- Current scope: backend foundation and order/price ingestion primitives
- Live marketplace search integrations are not yet implemented or verified

## Security

Never commit real API keys, access tokens, cookies, account credentials, or production `.dev.vars` files. Use `.dev.vars.example` only as a template and configure production secrets through Cloudflare secret bindings.

## Development

The initial V1.2.0 package has passed its local Node and SQLite schema test suite (10 Node tests plus schema validation). CI will be enabled when the reviewed source files are published.

## License

No license has been added yet. Until a license is selected, the source is publicly viewable but reuse and redistribution are not granted by default.
