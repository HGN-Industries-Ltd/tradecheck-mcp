const HOP_BY_HOP_AND_SPOOFABLE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "cf-connecting-ip",
  "cf-ipcountry",
  "cf-ray",
  "cf-visitor",
  "x-real-ip",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-edge-secret",
]);

const STRICT_NO_STORE = "private, no-store, no-cache, max-age=0, must-revalidate";
const SENSITIVE_PATH_PREFIXES = ["/mcp", "/checkout", "/billing", "/webhooks/", "/health", "/ready"];

function isSensitivePath(pathname) {
  const lower = pathname.toLowerCase();
  return SENSITIVE_PATH_PREFIXES.some((prefix) => lower === prefix || lower.startsWith(prefix));
}

function makeNoStoreJsonResponse(status, bodyObj) {
  return new Response(JSON.stringify(bodyObj), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": STRICT_NO_STORE,
      pragma: "no-cache",
      "x-edge-proxy": "paidmcp-cloudflare",
    },
  });
}

export default {
  async fetch(request, env) {
    const originBase = env.ORIGIN_URL;
    if (!originBase) {
      return new Response(JSON.stringify({ error: "missing_origin_url" }), {
        status: 500,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }

    const edgeOriginSecret = env.EDGE_ORIGIN_SECRET;
    if (!edgeOriginSecret) {
      return new Response(JSON.stringify({ error: "missing_edge_origin_secret" }), {
        status: 500,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }

    const incomingUrl = new URL(request.url);
    const allowedHosts = new Set(
      String(env.ALLOWED_HOSTS || "mcp.hgn.industries")
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    );
    const requestHostname = incomingUrl.hostname.toLowerCase();
    if (!allowedHosts.has(requestHostname)) {
      return makeNoStoreJsonResponse(403, { error: "forbidden_host" });
    }

    const pathname = incomingUrl.pathname;
    const method = request.method.toUpperCase();
    const originHeader = request.headers.get("origin");
    if (
      originHeader !== null &&
      originHeader.trim().length > 0 &&
      (pathname.startsWith("/mcp") || (method === "POST" && !pathname.startsWith("/webhooks/")))
    ) {
      const allowedOrigins = new Set(
        String(env.ALLOWED_ORIGINS || "https://mcp.hgn.industries")
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      );
      if (!allowedOrigins.has(originHeader.trim().toLowerCase())) {
        return makeNoStoreJsonResponse(403, { error: "forbidden_origin" });
      }
    }

    const targetUrl = new URL(incomingUrl.pathname + incomingUrl.search, originBase);

    const forwardHeaders = new Headers();
    for (const [key, value] of request.headers.entries()) {
      if (!HOP_BY_HOP_AND_SPOOFABLE_HEADERS.has(key.toLowerCase())) {
        forwardHeaders.set(key, value);
      }
    }
    forwardHeaders.set("x-forwarded-host", incomingUrl.host);
    forwardHeaders.set("x-forwarded-proto", "https");
    forwardHeaders.set("x-edge-secret", edgeOriginSecret);

    const clientIp = request.headers.get("cf-connecting-ip");
    if (clientIp) {
      forwardHeaders.set("cf-connecting-ip", clientIp);
      forwardHeaders.set("x-forwarded-for", clientIp);
      forwardHeaders.set("x-real-ip", clientIp);
    }

    const hasBody = method !== "GET" && method !== "HEAD";
    const upstreamResponse = await fetch(targetUrl.toString(), {
      method: request.method,
      headers: forwardHeaders,
      body: hasBody ? request.body : undefined,
      redirect: "manual",
    });

    const responseHeaders = new Headers(upstreamResponse.headers);
    responseHeaders.set("x-edge-proxy", "paidmcp-cloudflare");
    if (isSensitivePath(pathname)) {
      responseHeaders.set("cache-control", STRICT_NO_STORE);
      responseHeaders.set("pragma", "no-cache");
    }

    return new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: responseHeaders,
    });
  },
};
