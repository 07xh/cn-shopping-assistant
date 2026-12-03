# Existing ChatGPT Sites MCP integration

## Goal

Reuse the existing private MCP Mobile Test Site and its existing App/plugin identity. Do not create another Site or plugin. The existing mobile_test tool remains available as a connectivity check.

## Worker MCP endpoint

Endpoint: https://<deployed-worker-host>/mcp
Transport: Streamable HTTP
Authentication: Bearer READ_TOKEN, held only in the Site server's secret configuration.

The Worker exposes one initial read-only business tool:

### search_pdd_products

Inputs:
- query: 2-80 characters
- category: electronics, computers, home_appliances, or school_supplies
- page: optional integer 1-10
- page_size: optional integer 1-20
- with_coupon: optional boolean

Behavior:
- Calls the Worker's limited PDD Open Platform promotion-catalog search.
- Preserves source, evidence grade, observed_at, normal price, group price, coupon conditions, and unknown shipping.
- Never describes the promotion catalog as all Pinduoduo listings.
- Does not infer a full SKU or invent a product detail URL.
- Has no purchase, checkout, account, or write capability.

Stored-snapshot search and cross-platform comparison tools are intentionally not exposed in this first MCP release. Add them only after category-level safety controls and platform adapters have been verified.

## Authentication and privacy

- Keep READ_TOKEN only in the Site server's secret configuration.
- Never put READ_TOKEN, WRITE_TOKEN, PDD_CLIENT_SECRET, or platform tokens in browser code, mobile clients, skills, logs, or tool output.
- Do not expose product ingestion or administrative endpoints as ChatGPT tools.
- Keep the existing Site private and preserve its current sharing/access settings.

## Site editor steps

1. Open the existing MCP Mobile Test Site in its editor.
2. Preserve the existing mobile_test tool and App identity.
3. Add the search_pdd_products tool using the input schema and behavior above.
4. Configure the deployed Worker URL and READ_TOKEN as server-side settings, not client-side variables.
5. Publish the existing Site, not a new Site.
6. Verify the plugin lists both mobile_test and search_pdd_products.
7. Test a safe consumer-electronics query in ChatGPT Web and ChatGPT Android.
8. Verify missing credentials or upstream errors are returned as unavailable, never replaced with fabricated results.


## Yuantoutao read-only MCP bridge

A separate authenticated endpoint is available at `POST /mcp/yuantoutao`. It proxies MCP
messages to the official `https://mcp.yuantoutao.com/mcp` endpoint and injects
`YUANTOUTAO_API_KEY` on the Worker side. The ChatGPT Site must send its existing
`READ_TOKEN` to this endpoint; the Yuantoutao key must never be stored in Site/client
configuration.

The bridge filters `tools/list` and permits only:
- `cps_smart_search`
- `cps_compare`
- `shelf_search` / `shelf_item`
- `cps_search_shops` / `cps_item_info`
- `cps_jd_goods_search` / `cps_pdd_goods_search`

Conversion, order, checkout, payment, logistics, and after-sales tools are deliberately
not exposed. The existing `/mcp` endpoint and its `search_pdd_products` tool remain
unchanged. The Site-side integration must add the second MCP endpoint/tool source while
preserving the existing Site/App identity and `mobile_test` tool.
