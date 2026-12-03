# ChatGPT integration plan

This file describes the API contract that a private ChatGPT Site/MCP tool or a custom connector can call after the Worker is deployed.

## Tool mapping

Use only the read token for the assistant-facing tools:

| Tool | API call | Purpose |
|---|---|---|
| `search_orders` | `GET /api/v1/orders` | Search by platform, status, dates, order ID, title, or SKU |
| `get_order` | `GET /api/v1/orders/{platform}/{order_id}` | Inspect one order and its lines |
| `get_order_stats` | `GET /api/v1/stats` | Summarize known paid/refund amounts and order status |
| `get_sync_status` | `GET /api/v1/sync/status` | Diagnose import cursor and batch state |
| `calculate_discounts` | `POST /api/v1/calculate` | Calculate user-supplied coupon candidates |

The local collector is the only component that receives the write token and calls `POST /api/v1/ingest`.

## Tool behavior rules

- Never ask the user for marketplace passwords, SMS codes, payment PINs, or cookies.
- Never claim a platform account is connected merely because the Worker is reachable.
- Never claim an order exists unless it was returned by the API or supplied by the user.
- Keep unknown paid/refund amounts unknown; do not replace `null` with zero.
- Coupon stacking groups and priorities must come from verified source rules or user input; do not infer them from promotional copy.
- The assistant-facing tool should return order fields and item lines, but never return authorization headers or secret values.
- Product search remains a separate live search workflow; order history is not a product catalog.

## Current integration status

The OpenAPI contract is prepared in `openapi.yaml`. The Worker has not been deployed and no endpoint URL or token has been configured. Therefore no live ChatGPT Site/MCP call is active yet.