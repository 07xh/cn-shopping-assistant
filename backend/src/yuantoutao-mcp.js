const UPSTREAM_URL = "https://mcp.yuantoutao.com/mcp";

// Explicit allowlist: search and comparison only. No conversion, orders, checkout,
// payment, logistics, or after-sales tools are exposed through this bridge.
const ALLOWED_TOOLS = new Set([
  "cps_smart_search",
  "cps_compare",
  "shelf_search",
  "shelf_item",
  "cps_search_shops",
  "cps_item_info",
  "cps_jd_goods_search",
  "cps_pdd_goods_search",
]);

const RESTRICTED_QUERY_PATTERNS = [
  /blocked-category-test/i,
  /\b(?:firearms?|guns?|ammunition|ammo|knives|knife|daggers?|swords?|switchblades?|tasers?|stun guns?|pepper spray|mace)\b/i,
  /(?:枪支|枪械|弹药|刀具|匕首|剑|弹簧刀|电击器|防身喷雾)/,
  /\b(?:cocaine|heroin|methamphetamine|fentanyl|marijuana|cannabis|mdma|lsd)\b/i,
  /(?:毒品|大麻|冰毒|海洛因|可卡因|芬太尼|迷幻药)/,
  /\b(?:betting|sportsbook|casino|gambling|prediction market)\b/i,
  /(?:赌博|博彩|赌球|彩票代购|预测市场)/,
  /\b(?:alcohol|liquor|beer|wine|cigarette|vape|nicotine)\b/i,
  /(?:白酒|啤酒|葡萄酒|香烟|电子烟|尼古丁)/,
  /\b(?:pornography|sex toys?)\b/i,
  /(?:色情|成人用品|性玩具)/,
  /\b(?:poison|toxic chemical|pesticide|explosive|detonator)\b/i,
  /(?:毒药|毒物|危险化学品|农药|爆炸物|雷管)/,
];

function jsonError(status, code, message) {
  return new Response(JSON.stringify({
    jsonrpc: "2.0",
    error: { code, message },
  }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function collectStrings(value, output = []) {
  if (typeof value === "string") output.push(value);
  else if (Array.isArray(value)) value.forEach((item) => collectStrings(item, output));
  else if (value && typeof value === "object") {
    Object.values(value).forEach((item) => collectStrings(item, output));
  }
  return output;
}

function containsRestrictedQuery(value) {
  const text = collectStrings(value).join(" ").normalize("NFKC");
  return RESTRICTED_QUERY_PATTERNS.some((pattern) => pattern.test(text));
}

function filterToolsPayload(payload) {
  if (!payload || typeof payload !== "object" || !payload.result || !Array.isArray(payload.result.tools)) {
    return payload;
  }
  return {
    ...payload,
    result: {
      ...payload.result,
      tools: payload.result.tools.filter((tool) => ALLOWED_TOOLS.has(tool.name)),
    },
  };
}

function filterSsePayload(bodyText) {
  return bodyText.split("\n").map((line) => {
    if (!line.startsWith("data:")) return line;
    const raw = line.slice(5).trim();
    if (!raw || raw === "[DONE]") return line;
    try {
      return "data: " + JSON.stringify(filterToolsPayload(JSON.parse(raw)));
    } catch {
      return line;
    }
  }).join("\n");
}

export async function handleYuantoutaoMcp(request, env, requireAuth) {
  const authError = requireAuth(request, env, "READ_TOKEN");
  if (authError) return authError;
  if (!env.YUANTOUTAO_API_KEY) {
    return jsonError(503, -32000, "YUANTOUTAO_API_KEY is not configured");
  }
  if (!["POST", "GET", "DELETE"].includes(request.method)) {
    return jsonError(405, -32600, "Method not allowed");
  }

  let bodyText = "";
  let rpc = null;
  if (request.method === "POST") {
    bodyText = await request.text();
    if (new TextEncoder().encode(bodyText).byteLength > 256 * 1024) {
      return jsonError(413, -32600, "MCP request body is too large");
    }
    try { rpc = JSON.parse(bodyText); }
    catch { return jsonError(400, -32700, "Invalid JSON-RPC request"); }

    const messages = Array.isArray(rpc) ? rpc : [rpc];
    for (const message of messages) {
      if (message?.method === "tools/call") {
        const name = message?.params?.name;
        if (!ALLOWED_TOOLS.has(name)) {
          return jsonError(403, -32601, "This upstream tool is not enabled on the read-only bridge");
        }
        if (containsRestrictedQuery(message?.params?.arguments ?? {})) {
          return jsonError(400, -32602, "This product query is not supported by the shopping assistant");
        }
      }
    }
  }

  const headers = new Headers();
  headers.set("authorization", `Bearer ${env.YUANTOUTAO_API_KEY}`);
  headers.set("accept", request.headers.get("accept") || "application/json, text/event-stream");
  if (request.method === "POST") {
    headers.set("content-type", request.headers.get("content-type") || "application/json");
  }
  for (const name of ["mcp-session-id", "mcp-protocol-version", "last-event-id"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }

  let upstream;
  try {
    upstream = await fetch(UPSTREAM_URL, {
      method: request.method,
      headers,
      body: request.method === "POST" ? bodyText : undefined,
      signal: AbortSignal.timeout(25000),
    });
  } catch {
    return jsonError(502, -32002, "SourceTou upstream MCP is unavailable");
  }

  const responseHeaders = new Headers();
  for (const name of ["content-type", "cache-control", "mcp-session-id", "mcp-protocol-version"]) {
    const value = upstream.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }
  responseHeaders.set("cache-control", "no-store");

  const contentType = upstream.headers.get("content-type") || "";
  if (request.method === "POST" && rpc?.method === "tools/list" &&
      contentType.includes("application/json")) {
    let payload;
    try { payload = await upstream.json(); }
    catch { return jsonError(502, -32700, "SourceTou returned invalid MCP JSON"); }
    return new Response(JSON.stringify(filterToolsPayload(payload)), {
      status: upstream.status,
      headers: { ...Object.fromEntries(responseHeaders), "content-type": "application/json; charset=utf-8" },
    });
  }

  if (request.method === "POST" && rpc?.method === "tools/list" &&
      contentType.includes("text/event-stream")) {
    const filtered = filterSsePayload(await upstream.text());
    return new Response(filtered, { status: upstream.status, headers: responseHeaders });
  }

  return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
}
