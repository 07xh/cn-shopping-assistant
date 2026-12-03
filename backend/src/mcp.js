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

    return server;
  });

  return handler.fetch(request);
}
