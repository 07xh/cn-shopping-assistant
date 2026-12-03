# CN Shopping Assistant

Personal cross-platform shopping comparison backend.

## Current baseline

- Version: 1.2.0 backend baseline
- Runtime target: Cloudflare Workers + D1
- Includes API routes, D1 migration, OpenAPI specification, sample ingestion fixtures, smoke tests, and unit tests.
- Current scope: backend foundation and order/price ingestion primitives. Live marketplace search integrations are not yet implemented or verified.

## Source archive

See [`releases/cn-shopping-v1.2.0-backend.zip`](releases/cn-shopping-v1.2.0-backend.zip) for the complete baseline source package.

## Security

Never commit real API keys, access tokens, cookies, account credentials, or production `.dev.vars` files. Use `.dev.vars.example` only as a template and configure production secrets through Cloudflare secret bindings.

## Status

This is an early-stage project. Do not treat sample fixtures or tests as evidence of live marketplace connectivity.
