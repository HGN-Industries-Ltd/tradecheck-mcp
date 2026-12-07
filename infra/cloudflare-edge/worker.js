const HOP_BY_HOP_HEADERS = new Set([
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
  "x-edge-secret",
]);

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
    const targetUrl = new URL(incomingUrl.pathname + incomingUrl.search, originBase);

    const forwardHeaders = new Headers();
    for (const [key, value] of request.headers.entries()) {
      if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
        forwardHeaders.set(key, value);
      }
    }
    forwardHeaders.set("x-forwarded-host", incomingUrl.host);
    forwardHeaders.set("x-forwarded-proto", "https");
    forwardHeaders.set("x-edge-secret", edgeOriginSecret);

    const clientIp = request.headers.get("cf-connecting-ip");
    if (clientIp) {
      forwardHeaders.set("x-forwarded-for", clientIp);
      forwardHeaders.set("x-real-ip", clientIp);
    }

    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    const upstreamResponse = await fetch(targetUrl.toString(), {
      method: request.method,
      headers: forwardHeaders,
      body: hasBody ? request.body : undefined,
      redirect: "manual",
    });

    const responseHeaders = new Headers(upstreamResponse.headers);
    responseHeaders.set("x-edge-proxy", "paidmcp-cloudflare");

    return new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: responseHeaders,
    });
  },
};
