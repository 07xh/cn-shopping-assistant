import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const CATEGORIES = [
  "electronics",
  "computers",
  "home_appliances",
  "school_supplies",
];

function jsonToolResult(response) {
  return response.json().then((payload) => ({
    isError: !response.ok,
    content: [{ type: "text", text: JSON.stringify(payload) }],
  }));
}

function internalRequest(path, requestInfo) {
  const origin = requestInfo instanceof Request
    ? new URL(requestInfo.url).origin
    : "https://worker.internal";
  const headers = new Headers();
  const authorization = requestInfo instanceof Request
    ? requestInfo.headers.get("authorization")
    : null;
  if (authorization) headers.set("authorization", authorization);
  return new Request(new URL(path, origin), { method: "GET", headers });
}

export async function handleMcpRequest(request, env, handlers) {
  const authError = handlers.requireAuth(request, env, "READ_TOKEN");
  if (authError) return authError;

  const handler = createMcpHandler(({ requestInfo }) => {
    const server = new McpServer({
      name: "cn-shopping-assistant",
      version: "1.4.0",
    });

    server.registerTool(
      "search_pdd_products",
      {
        description:
          "Search the limited official Duoduo Jinbao promotion catalog on Pinduoduo. This is not a search of every Pinduoduo listing. Returns search-snippet prices, group prices, coupon conditions, evidence, and observation time. Shipping and full SKU details may be unknown. Only supported safe consumer-product categories are available.",
        inputSchema: z.object({
          query: z.string().min(2).max(80),
          category: z.enum(CATEGORIES),
          page: z.number().int().min(1).max(10).optional(),
          page_size: z.number().int().min(1).max(20).optional(),
          with_coupon: z.boolean().optional(),
        }),
      },
      async (args) => {
        const url = new URL("/api/v1/search/pdd", requestInfo.url);
        url.searchParams.set("q", args.query);
        url.searchParams.set("category", args.category);
        if (args.page !== undefined) url.searchParams.set("page", String(args.page));
        if (args.page_size !== undefined) url.searchParams.set("page_size", String(args.page_size));
        if (args.with_coupon !== undefined) url.searchParams.set("with_coupon", String(args.with_coupon));
        const apiRequest = internalRequest(url.pathname + url.search, requestInfo);
        const response = await handlers.handlePddSearch(apiRequest, env, url);
        return jsonToolResult(response);
      },
    );


    server.registerTool(
      "search_ebay_products",
      {
        description:
          "Search eBay Browse API item summaries in a selected marketplace. Only configured supported consumer categories are available. Prices remain in the listing currency; shipping may be unknown. Sandbox results are test data, never real offers.",
        inputSchema: z.object({
          query: z.string().min(2).max(80),
          category: z.enum(CATEGORIES),
          marketplace_id: z.enum(["EBAY_US", "EBAY_GB", "EBAY_DE", "EBAY_AU", "EBAY_CA", "EBAY_FR", "EBAY_IT", "EBAY_ES"]).optional(),
          limit: z.number().int().min(1).max(20).optional(),
        }),
      },
      async (args) => {
        const url = new URL("/api/v1/search/ebay", requestInfo.url);
        url.searchParams.set("q", args.query);
        url.searchParams.set("category", args.category);
        if (args.marketplace_id) url.searchParams.set("marketplace_id", args.marketplace_id);
        if (args.limit !== undefined) url.searchParams.set("limit", String(args.limit));
        const apiRequest = internalRequest(url.pathname + url.search, requestInfo);
        const response = await handlers.handleEbaySearch(apiRequest, env, url);
        return jsonToolResult(response);
      },
    );

    server.registerTool(
      "search_products_multi_source",
      {
        description:
          "Search the configured official Pinduoduo promotion catalog and eBay Browse API in parallel. Requires a supported consumer category. Results preserve source, marketplace, currency, observation time, and unknown shipping; do not compare different currencies without a separate FX quote.",
        inputSchema: z.object({
          query: z.string().min(2).max(80),
          category: z.enum(CATEGORIES),
          marketplace_id: z.enum(["EBAY_US", "EBAY_GB", "EBAY_DE", "EBAY_AU", "EBAY_CA", "EBAY_FR", "EBAY_IT", "EBAY_ES"]).optional(),
          limit: z.number().int().min(1).max(20).optional(),
        }),
      },
      async (args) => {
        const pddUrl = new URL("/api/v1/search/pdd", requestInfo.url);
        pddUrl.searchParams.set("q", args.query);
        pddUrl.searchParams.set("category", args.category);
        pddUrl.searchParams.set("page_size", String(args.limit ?? 10));
        const ebayUrl = new URL("/api/v1/search/ebay", requestInfo.url);
        ebayUrl.searchParams.set("q", args.query);
        ebayUrl.searchParams.set("category", args.category);
        ebayUrl.searchParams.set("marketplace_id", args.marketplace_id ?? "EBAY_US");
        ebayUrl.searchParams.set("limit", String(args.limit ?? 10));

        const [pddResponse, ebayResponse] = await Promise.all([
          handlers.handlePddSearch(internalRequest(pddUrl.pathname + pddUrl.search, requestInfo), env, pddUrl),
          handlers.handleEbaySearch(internalRequest(ebayUrl.pathname + ebayUrl.search, requestInfo), env, ebayUrl),
        ]);
        const [pddPayload, ebayPayload] = await Promise.all([
          pddResponse.json().catch(() => ({ error: { code: "INVALID_RESPONSE" } })),
          ebayResponse.json().catch(() => ({ error: { code: "INVALID_RESPONSE" } })),
        ]);
        if (Array.isArray(pddPayload.offers)) {
          pddPayload.offers = pddPayload.offers.map((offer) => ({
            ...offer,
            source: "pdd_open_platform",
            currency: "CNY",
            price_amount: Number.isFinite(offer.price_minor) ? offer.price_minor / 100 : null,
          }));
        }
        const sources = [
          { provider: "pdd_open_platform", http_status: pddResponse.status, status: pddResponse.ok ? "ok" : "unavailable", result: pddPayload },
          { provider: "ebay_browse_api", http_status: ebayResponse.status, status: ebayResponse.ok ? "ok" : "unavailable", result: ebayPayload },
        ];
        const available = sources.filter((source) => source.status === "ok");
        return {
          isError: available.length === 0,
          content: [{ type: "text", text: JSON.stringify({
            query: args.query,
            category: args.category,
            sources,
            available_source_count: available.length,
            notice: "Source results are not automatically same-SKU matches. Currency, shipping, coupon eligibility, and observation times remain source-specific.",
          }) }],
        };
      },
    );

    server.registerTool(
      "list_shopping_sources",
      {
        description:
          "List configured shopping data providers and their verification state. This reports configuration only, not proof that live search has succeeded.",
        inputSchema: z.object({}),
      },
      async () => ({
        content: [{ type: "text", text: JSON.stringify({
          providers: [
            { id: "pdd_open_platform", configured: Boolean(env.PDD_CLIENT_ID && env.PDD_CLIENT_SECRET), category_map_configured: Boolean(env.PDD_SAFE_CATEGORY_MAP), verification: "configuration_only" },
            { id: "yuantoutao_mcp", configured: Boolean(env.YUANTOUTAO_API_KEY), endpoint: "/mcp/yuantoutao", verification: "configuration_only" },
            { id: "ebay_browse_api", configured: Boolean(env.EBAY_CLIENT_ID && env.EBAY_CLIENT_SECRET), category_map_configured: Boolean(env.EBAY_SAFE_CATEGORY_MAP), api_env: env.EBAY_API_ENV === "sandbox" ? "sandbox" : "production", production_access_confirmed: env.EBAY_PRODUCTION_ACCESS === "confirmed", verification: "configuration_only" },
            { id: "shopme_agent", configured: false, verification: "disabled_pending_privacy_and_contract_review" },
            { id: "amazon_creators_api", configured: false, verification: "not_implemented_pending_eligibility" },
          ],
        }) }],
      }),
    );

    return server;
  });

  return handler.fetch(request);
}
