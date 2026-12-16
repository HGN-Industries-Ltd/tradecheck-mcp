import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../../infra/cloudflare-edge/worker.js";

describe("Cloudflare Edge Proxy Worker", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("fails closed with 500 when EDGE_ORIGIN_SECRET is missing or empty", async () => {
    const fetchSpy = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchSpy);

    const res = await worker.fetch(new Request("https://mcp.hgn.industries/health"), {
      ORIGIN_URL: "https://paidmcp-api-j7cpz2cyjq-nw.a.run.app",
    });

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "missing_edge_origin_secret" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("strips spoofed client IP/secret headers, injects EDGE_ORIGIN_SECRET, and forwards cf-connecting-ip when present", async () => {
    const capturedHeaders: Headers[] = [];
    const fetchSpy = vi.fn<typeof fetch>(async (_input, init) => {
      capturedHeaders.push(new Headers(init?.headers));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "cache-control": "public, max-age=600",
        },
      });
    });
    vi.stubGlobal("fetch", fetchSpy);

    const reqWithCfIp = new Request("https://mcp.hgn.industries/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.42",
        "x-real-ip": "203.0.113.99",
        "x-forwarded-for": "203.0.113.99, 10.0.0.1",
        "x-forwarded-host": "evil.example",
        "x-edge-secret": "attacker-forged-secret",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });

    const res1 = await worker.fetch(reqWithCfIp, {
      ORIGIN_URL: "https://paidmcp-api-j7cpz2cyjq-nw.a.run.app",
      EDGE_ORIGIN_SECRET: "real-edge-secret-0123456789abcdef",
    });
    expect(res1.status).toBe(200);
    expect(res1.headers.get("x-edge-proxy")).toBe("paidmcp-cloudflare");
    expect(res1.headers.get("cache-control")).toBe(
      "private, no-store, no-cache, max-age=0, must-revalidate"
    );
    expect(res1.headers.get("pragma")).toBe("no-cache");

    const h1 = capturedHeaders[0]!;
    expect(h1.get("cf-connecting-ip")).toBe("198.51.100.42");
    expect(h1.get("x-real-ip")).toBe("198.51.100.42");
    expect(h1.get("x-forwarded-for")).toBe("198.51.100.42");
    expect(h1.get("x-forwarded-host")).toBe("mcp.hgn.industries");
    expect(h1.get("x-edge-secret")).toBe("real-edge-secret-0123456789abcdef");

    const reqWithoutCfIp = new Request("https://mcp.hgn.industries/try", {
      method: "GET",
      headers: {
        "x-real-ip": "203.0.113.77",
        "x-forwarded-for": "203.0.113.77",
        "x-edge-secret": "attacker-forged-secret",
      },
    });

    const res2 = await worker.fetch(reqWithoutCfIp, {
      ORIGIN_URL: "https://paidmcp-api-j7cpz2cyjq-nw.a.run.app",
      EDGE_ORIGIN_SECRET: "real-edge-secret-0123456789abcdef",
    });
    expect(res2.status).toBe(200);

    const h2 = capturedHeaders[1]!;
    expect(h2.has("cf-connecting-ip")).toBe(false);
    expect(h2.has("x-real-ip")).toBe(false);
    expect(h2.has("x-forwarded-for")).toBe(false);
    expect(h2.get("x-edge-secret")).toBe("real-edge-secret-0123456789abcdef");
  });

  it("blocks untrusted Host and Origin with 403 and enforces no-store across /checkout, /billing, and /webhooks/*", async () => {
    const fetchSpy = vi.fn<typeof fetch>(async () => {
      return new Response("ok", {
        status: 200,
        headers: { "cache-control": "public, max-age=3600" },
      });
    });
    vi.stubGlobal("fetch", fetchSpy);

    const env = {
      ORIGIN_URL: "https://paidmcp-api-j7cpz2cyjq-nw.a.run.app",
      EDGE_ORIGIN_SECRET: "real-edge-secret-0123456789abcdef",
    };

    const badHost = await worker.fetch(new Request("https://evil.example/mcp"), env);
    expect(badHost.status).toBe(403);
    expect(await badHost.json()).toEqual({ error: "forbidden_host" });

    const badOrigin = await worker.fetch(
      new Request("https://mcp.hgn.industries/mcp", {
        method: "POST",
        headers: { origin: "https://evil.example" },
        body: "{}",
      }),
      env
    );
    expect(badOrigin.status).toBe(403);
    expect(await badOrigin.json()).toEqual({ error: "forbidden_origin" });
    expect(fetchSpy).not.toHaveBeenCalled();

    for (const path of ["/checkout", "/billing", "/webhooks/stripe"]) {
      const res = await worker.fetch(
        new Request(`https://mcp.hgn.industries${path}`, {
          method: path === "/webhooks/stripe" ? "POST" : "GET",
          body: path === "/webhooks/stripe" ? "{}" : undefined,
        }),
        env
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe(
        "private, no-store, no-cache, max-age=0, must-revalidate"
      );
      expect(res.headers.get("pragma")).toBe("no-cache");
    }
  });
});
