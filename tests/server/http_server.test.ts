import { request as httpRequest } from "node:http";
import { createConnection, type AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { composeRegistry } from "../../src/packs/composer.js";
import {
  MAX_MCP_BODY_BYTES,
  createPaidMcpHttpServer,
  type PaymentGateHandler,
} from "../../src/server/http_server.js";
import { ReadOnlySnapshotStore } from "../../src/storage/snapshot_store.js";

const FIXTURE_DB = "data/paidmcp_test_fixture.sqlite";
const FIXTURE_MANIFEST = "data/paidmcp_test_fixture.manifest.json";

async function startTestServer(paymentGate?: PaymentGateHandler, extraEnv: Record<string, string> = {}) {
  const config = loadConfig({
    NODE_ENV: "test",
    HTTP_MAX_RETRIES: "0",
    ACTIVE_PACKS: "all",
    PUBLIC_BASE_URL: "https://api.paidmcp.dev",
    STRIPE_CHECKOUT_URL: "https://buy.stripe.com/test_paidmcp",
    ...extraEnv,
  });
  const snapshotStore = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
  const registry = composeRegistry(config.ACTIVE_PACKS, snapshotStore);
  const server = createPaidMcpHttpServer(
    paymentGate
      ? { config, registry, snapshotStore, paymentGate }
      : { config, registry, snapshotStore }
  );

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    port: addr.port,
    server,
    registry,
    close: async () => {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
      snapshotStore.close();
    },
  };
}

describe("PaidMCP Streamable HTTP server", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const close of closers.splice(0)) {
      await close();
    }
  });

  it("serves /health and /llms.txt with Glama security headers and rejects bad routes/methods", async () => {
    const srv = await startTestServer();
    closers.push(srv.close);

    const health = await fetch(`${srv.baseUrl}/health`);
    expect(health.status).toBe(200);
    expect(health.headers.get("x-content-type-options")).toBe("nosniff");
    expect(health.headers.get("x-frame-options")).toBe("DENY");
    expect(health.headers.get("cache-control")).toBe("no-store");
    const healthJson = (await health.json()) as { status: string; toolCount: number };
    expect(healthJson.status).toBe("ok");
    expect(healthJson.toolCount).toBe(11);

    const llms = await fetch(`${srv.baseUrl}/llms.txt`);
    expect(llms.status).toBe(200);
    expect(llms.headers.get("content-type")).toContain("text/plain");
    const llmsBody = await llms.text();
    expect(llmsBody).toContain("tariff_lookup");
    expect(llmsBody).toContain("gpdo_class_a_rear_extension");

    const notFound = await fetch(`${srv.baseUrl}/nonexistent`);
    expect(notFound.status).toBe(404);

    const badMethod = await fetch(`${srv.baseUrl}/health`, { method: "POST" });
    expect(badMethod.status).toBe(405);

    const badLlmsMethod = await fetch(`${srv.baseUrl}/llms.txt`, { method: "POST" });
    expect(badLlmsMethod.status).toBe(405);

    const badMcpMethod = await fetch(`${srv.baseUrl}/mcp`, { method: "PUT" });
    expect(badMcpMethod.status).toBe(405);
  });

  it("serves GET / and HEAD / HTML landing page with hash-pinned CSP and rejects POST /", async () => {
    const srv = await startTestServer();
    closers.push(srv.close);

    const home = await fetch(`${srv.baseUrl}/`);
    expect(home.status).toBe(200);
    expect(home.headers.get("content-type")).toContain("text/html");
    expect(home.headers.get("cache-control")).toBe("public, max-age=300");
    expect(home.headers.get("x-content-type-options")).toBe("nosniff");
    expect(home.headers.get("x-frame-options")).toBe("DENY");
    const csp = home.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("style-src 'sha256-");
    expect(csp).not.toContain("unsafe-inline");
    const html = await home.text();
    expect(html).toContain("PaidMCP");
    expect(html).toContain("tariff_lookup_batch");
    expect(html).toContain("/llms.txt");

    const headHome = await fetch(`${srv.baseUrl}/`, { method: "HEAD" });
    expect(headHome.status).toBe(200);
    expect(headHome.headers.get("content-type")).toContain("text/html");
    expect(await headHome.text()).toBe("");

    const postHome = await fetch(`${srv.baseUrl}/`, { method: "POST" });
    expect(postHome.status).toBe(405);
    expect(postHome.headers.get("allow")).toBe("GET, HEAD");
    expect(postHome.headers.get("content-security-policy")).toBe(
      "default-src 'none'; frame-ancestors 'none'"
    );
  });

  it("redirects human browsers on GET /mcp with Accept: text/html to Stripe Checkout", async () => {
    const srv = await startTestServer();
    closers.push(srv.close);

    const browserRes = await fetch(`${srv.baseUrl}/mcp`, {
      method: "GET",
      headers: { Accept: "text/html,application/xhtml+xml" },
      redirect: "manual",
    });
    expect(browserRes.status).toBe(303);
    expect(browserRes.headers.get("location")).toBe("https://buy.stripe.com/test_paidmcp");

    const apiGet = await fetch(`${srv.baseUrl}/mcp`, {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    expect(apiGet.status).toBe(405);
  });

  it("enforces Content-Type, 256KiB payload cap, JSON syntax, and unknown-tool pre-charge guard", async () => {
    const gateSpy = vi.fn<PaymentGateHandler>(() => ({ action: "allow" }));
    const srv = await startTestServer(gateSpy);
    closers.push(srv.close);

    const wrongCt = await fetch(`${srv.baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "hello",
    });
    expect(wrongCt.status).toBe(415);

    const badJson = await fetch(`${srv.baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{bad",
    });
    expect(badJson.status).toBe(400);

    const oversized = await fetch(`${srv.baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pad: "a".repeat(MAX_MCP_BODY_BYTES + 1024) }),
    });
    expect(oversized.status).toBe(413);

    const unknownTool = await fetch(`${srv.baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "nonexistent_tool", arguments: {} },
      }),
    });
    expect(unknownTool.status).toBe(404);
    expect(gateSpy).not.toHaveBeenCalled();
  });

  it("handles stateless MCP tools/list free and executes deterministic tools/call through paymentGate", async () => {
    const gateSpy = vi.fn<PaymentGateHandler>(() => ({
      action: "allow",
      responseHeaders: { "X-MCP-Settlement-Id": "settle_test_1" },
    }));
    const srv = await startTestServer(gateSpy);
    closers.push(srv.close);

    const listRes = await fetch(`${srv.baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(listRes.status).toBe(200);
    expect(gateSpy).not.toHaveBeenCalled();
    const listJson = (await listRes.json()) as {
      result: { tools: Array<{ name: string; inputSchema: { type: string } }> };
    };
    expect(listJson.result.tools).toHaveLength(11);
    expect(listJson.result.tools[0]?.inputSchema.type).toBe("object");

    const callRes = await fetch(`${srv.baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "tariff_lookup",
          arguments: { jurisdiction: "GB", code: "3209100000" },
        },
      }),
    });
    expect(callRes.status).toBe(200);
    expect(callRes.headers.get("x-mcp-settlement-id")).toBe("settle_test_1");
    expect(gateSpy).toHaveBeenCalledTimes(1);
    const callJson = (await callRes.json()) as {
      result: { content: Array<{ text: string }>; isError?: boolean };
    };
    expect(callJson.result.isError).toBeUndefined();
    const parsedOutput = JSON.parse(callJson.result.content[0]?.text ?? "{}") as {
      baseDutyRatePct: number;
      vatRatePct: number;
    };
    expect(parsedOutput.baseDutyRatePct).toBe(6);
    expect(parsedOutput.vatRatePct).toBe(20);

    // Deterministic domain errors (SnapshotMissError & ZodError) surface cleanly as MCP isError=true
    const missRes = await fetch(`${srv.baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "tariff_lookup",
          arguments: { jurisdiction: "GB", code: "9999999999" },
        },
      }),
    });
    expect(missRes.status).toBe(200);
    const missJson = (await missRes.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(missJson.result.isError).toBe(true);
    expect(missJson.result.content[0]?.text).toContain("SnapshotMissError");

    const invalidArgsRes = await fetch(`${srv.baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "tariff_lookup",
          arguments: { jurisdiction: "FR", code: "bad" },
        },
      }),
    });
    expect(invalidArgsRes.status).toBe(200);
    const invalidJson = (await invalidArgsRes.json()) as { result: { isError?: boolean } };
    expect(invalidJson.result.isError).toBe(true);
    // Pre-payment validation ensures invalid args did NOT invoke paymentGate again (only call 1 + call 2 ran gateSpy)
    expect(gateSpy).toHaveBeenCalledTimes(2);
  });

  it("rejects JSON-RPC batch arrays on POST /mcp with HTTP 400 -32600 before paymentGate or MCP dispatch", async () => {
    const gateSpy = vi.fn<PaymentGateHandler>(() => ({ action: "allow" }));
    const srv = await startTestServer(gateSpy);
    closers.push(srv.close);

    const batchToolCalls = await fetch(`${srv.baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify([
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "tariff_lookup", arguments: { jurisdiction: "GB", code: "3209100000" } },
        },
      ]),
    });
    expect(batchToolCalls.status).toBe(400);
    const batchBody = (await batchToolCalls.json()) as {
      error: { code: number; message: string };
    };
    expect(batchBody.error.code).toBe(-32600);
    expect(batchBody.error.message).toBe("JSON-RPC batch requests are not supported.");
    expect(gateSpy).not.toHaveBeenCalled();

    const batchList = await fetch(`${srv.baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify([
        { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      ]),
    });
    expect(batchList.status).toBe(400);
    const batchListBody = (await batchList.json()) as { error: { code: number } };
    expect(batchListBody.error.code).toBe(-32600);
  });

  it("fails closed in production when paymentGate is omitted and sanitizes malformed URLs and HTTP 500 errors", async () => {
    const prodConfig = loadConfig({
      NODE_ENV: "production",
      HTTP_MAX_RETRIES: "0",
      PUBLIC_BASE_URL: "https://api.paidmcp.dev",
      X402_RECEIVER_ADDRESS: "0x1111111111111111111111111111111111111111",
    });
    const snapshotStore = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    try {
      const registry = composeRegistry(prodConfig.ACTIVE_PACKS, snapshotStore);
      expect(() =>
        createPaidMcpHttpServer({ config: prodConfig, registry, snapshotStore })
      ).toThrow(/paymentGate/i);
    } finally {
      snapshotStore.close();
    }

    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const throwingGate: PaymentGateHandler = () => {
      throw new Error("Upstream HTTP 500 from 'https://private-verify.internal/v1': secret_diag_token");
    };
    const srv = await startTestServer(throwingGate);
    closers.push(srv.close);

    try {
      const errRes = await fetch(`${srv.baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "tariff_lookup", arguments: { jurisdiction: "GB", code: "3209100000" } },
        }),
      });
      expect(errRes.status).toBe(500);
      const errJson = (await errRes.json()) as { error: string; message: string };
      expect(errJson).toEqual({
        error: "internal_server_error",
        message: "Internal server error",
      });
      expect(JSON.stringify(errJson)).not.toContain("private-verify.internal");
      expect(JSON.stringify(errJson)).not.toContain("secret_diag_token");
      expect(stderrSpy).toHaveBeenCalled();

      // Malformed request target (invalid URL) returns 400 invalid_request_url instead of 500
      const rawResponse = await new Promise<string>((resolve, reject) => {
        const socket = createConnection({ host: "127.0.0.1", port: srv.port }, () => {
          socket.write("GET //[::1 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
        });
        let data = "";
        socket.setEncoding("utf8");
        socket.on("data", (chunk) => {
          data += chunk;
        });
        socket.on("end", () => resolve(data));
        socket.on("error", reject);
      });
      expect(rawResponse).toContain("HTTP/1.1 400");
      expect(rawResponse).toContain("invalid_request_url");
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("rejects oversized Content-Length upfront with Connection: close and cancels paymentGate on client disconnect", async () => {
    let observedSignal: AbortSignal | undefined;
    let signalAborted = false;
    let resolveGate!: () => void;
    const slowGate: PaymentGateHandler = (ctx) => {
      observedSignal = ctx.signal;
      ctx.signal?.addEventListener("abort", () => {
        signalAborted = true;
      });
      return new Promise((resolve) => {
        resolveGate = () => resolve({ action: "allow" });
      });
    };

    const srv = await startTestServer(slowGate);
    closers.push(srv.close);

    // Upfront Content-Length > MAX_MCP_BODY_BYTES returns 413 + Connection: close immediately without reading body
    const upfront413 = await new Promise<{ statusCode: number; connection: string | undefined }>((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port: srv.port,
          path: "/mcp",
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(MAX_MCP_BODY_BYTES + 10_000),
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => {
            resolve({
              statusCode: res.statusCode ?? 0,
              connection: res.headers.connection,
            });
          });
        }
      );
      req.on("error", () => {
        // Expected socket close after 413 Connection: close if client hasn't finished writing
      });
      req.flushHeaders();
      req.on("close", () => {
        // Wait for response callback
      });
      setTimeout(() => reject(new Error("Timed out waiting for upfront 413")), 3_000);
    });
    expect(upfront413.statusCode).toBe(413);
    expect(upfront413.connection).toBe("close");

    // Chunked oversized upload (no Content-Length) returns 413 + Connection: close mid-stream
    const chunked413 = await new Promise<{ statusCode: number; connection: string | undefined }>((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port: srv.port,
          path: "/mcp",
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Transfer-Encoding": "chunked",
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => {
            resolve({
              statusCode: res.statusCode ?? 0,
              connection: res.headers.connection,
            });
          });
        }
      );
      req.on("error", () => {
        // Expected once server closes connection after 413
      });
      req.write(`{"pad":"${"a".repeat(MAX_MCP_BODY_BYTES + 4096)}`);
      setTimeout(() => reject(new Error("Timed out waiting for chunked 413")), 3_000);
    });
    expect(chunked413.statusCode).toBe(413);
    expect(chunked413.connection).toBe("close");

    // Client disconnect during paymentGate aborts context.signal and skips MCP dispatch
    await new Promise<void>((resolve) => {
      const socket = createConnection({ host: "127.0.0.1", port: srv.port }, () => {
        const body = JSON.stringify({
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: { name: "tariff_lookup", arguments: { jurisdiction: "GB", code: "3209100000" } },
        });
        socket.write(
          `POST /mcp HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
        );
        setTimeout(() => {
          socket.destroy();
          resolve();
        }, 40);
      });
    });

    await new Promise((r) => setTimeout(r, 60));
    expect(observedSignal).toBeDefined();
    expect(signalAborted).toBe(true);
    expect(observedSignal?.aborted).toBe(true);
    resolveGate();
    await new Promise((r) => setTimeout(r, 20));
  });

  it("caches tools/list JSON schemas across repeated discovery requests and configures tight server timeouts", async () => {
    const srv = await startTestServer();
    closers.push(srv.close);

    const listToolsSpy = vi.spyOn(srv.registry, "listTools");
    try {
      const first = await fetch(`${srv.baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      expect(first.status).toBe(200);

      const second = await fetch(`${srv.baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      });
      expect(second.status).toBe(200);
      expect(listToolsSpy).not.toHaveBeenCalled();
    } finally {
      listToolsSpy.mockRestore();
    }

    expect(srv.server.headersTimeout).toBe(10_000);
    expect(srv.server.requestTimeout).toBe(30_000);
    expect(srv.server.keepAliveTimeout).toBe(5_000);
  });

  it("serves /icon.png, /icon.svg, and /favicon.ico with security headers and documents every tools/list input property", async () => {
    const srv = await startTestServer();
    closers.push(srv.close);

    const pngRes = await fetch(`${srv.baseUrl}/icon.png`);
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get("content-type")).toBe("image/png");
    expect(pngRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(pngRes.headers.get("cache-control")).toBe("public, max-age=86400");
    const pngBytes = new Uint8Array(await pngRes.arrayBuffer());
    expect(Array.from(pngBytes.slice(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    const headPng = await fetch(`${srv.baseUrl}/icon.png`, { method: "HEAD" });
    expect(headPng.status).toBe(200);
    expect(await headPng.text()).toBe("");

    const postPng = await fetch(`${srv.baseUrl}/icon.png`, { method: "POST" });
    expect(postPng.status).toBe(405);

    const svgRes = await fetch(`${srv.baseUrl}/icon.svg`);
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get("content-type")).toContain("image/svg+xml");
    const svgText = await svgRes.text();
    expect(svgText).toContain("<svg");
    expect(svgText).not.toContain("<script");

    const favRes = await fetch(`${srv.baseUrl}/favicon.ico`);
    expect(favRes.status).toBe(200);
    expect(favRes.headers.get("content-type")).toBe("image/png");

    const listRes = await fetch(`${srv.baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      result: { tools: Array<{ name: string; description?: string; inputSchema: Record<string, unknown> }> };
    };
    expect(listJson.result.tools).toHaveLength(11);

    const missingDescriptions: string[] = [];
    const visitSchema = (schema: unknown, path: string): void => {
      if (typeof schema !== "object" || schema === null) {
        return;
      }
      const obj = schema as Record<string, unknown>;
      const props = obj["properties"];
      if (typeof props === "object" && props !== null) {
        for (const [key, propSchema] of Object.entries(props as Record<string, unknown>)) {
          const propPath = `${path}.${key}`;
          const propObj = propSchema as Record<string, unknown> | null;
          if (!propObj || typeof propObj["description"] !== "string" || propObj["description"].trim().length < 8) {
            missingDescriptions.push(propPath);
          }
          visitSchema(propSchema, propPath);
        }
      }
      if (obj["items"] !== undefined) {
        visitSchema(obj["items"], `${path}[]`);
      }
    };

    for (const tool of listJson.result.tools) {
      expect(tool.description && tool.description.trim().length).toBeGreaterThan(15);
      visitSchema(tool.inputSchema, tool.name);
    }
    expect(missingDescriptions).toEqual([]);
  });
});
