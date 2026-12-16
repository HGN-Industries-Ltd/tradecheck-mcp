import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createConnection, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Stripe from "stripe";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { composeRegistry } from "../../src/packs/composer.js";
import { InMemoryApiKeyStore, type ApiKeyStore } from "../../src/payments/api_key_store.js";
import { InMemoryFreeTrialStore, type FreeTrialStore } from "../../src/payments/free_trial_store.js";
import { AppendOnlySettlementLedger } from "../../src/payments/ledger.js";
import { createHybridPaymentGate } from "../../src/payments/middleware.js";
import type { WelcomeEmailSender } from "../../src/payments/key_email_sender.js";
import {
  MAX_MCP_BODY_BYTES,
  createPaidMcpHttpServer,
  type PaidMcpServerDeps,
  type PaymentGateHandler,
} from "../../src/server/http_server.js";
import { ReadOnlySnapshotStore } from "../../src/storage/snapshot_store.js";

const FIXTURE_DB = "data/paidmcp_test_fixture.sqlite";
const FIXTURE_MANIFEST = "data/paidmcp_test_fixture.manifest.json";

async function startTestServer(
  paymentGate?: PaymentGateHandler,
  extraEnv: Record<string, string> = {},
  extraDeps?: {
    readonly apiKeyStore?: ApiKeyStore;
    readonly freeTrialStore?: FreeTrialStore;
    readonly welcomeEmailSender?: WelcomeEmailSender;
    readonly isReady?: () => boolean;
    readonly rateLimits?: PaidMcpServerDeps["rateLimits"];
  }
) {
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
  const server = createPaidMcpHttpServer({
    config,
    registry,
    snapshotStore,
    ...(paymentGate ? { paymentGate } : {}),
    ...(extraDeps?.apiKeyStore ? { apiKeyStore: extraDeps.apiKeyStore } : {}),
    ...(extraDeps?.freeTrialStore ? { freeTrialStore: extraDeps.freeTrialStore } : {}),
    ...(extraDeps?.welcomeEmailSender ? { welcomeEmailSender: extraDeps.welcomeEmailSender } : {}),
    ...(extraDeps?.isReady ? { isReady: extraDeps.isReady } : {}),
    ...(extraDeps?.rateLimits !== undefined ? { rateLimits: extraDeps.rateLimits } : {}),
  });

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
    expect(health.headers.get("cache-control")).toBe("private, no-store, no-cache, max-age=0, must-revalidate");
    const healthJson = (await health.json()) as { status: string; toolCount: number };
    expect(healthJson.status).toBe("ok");
    expect(healthJson.toolCount).toBe(srv.registry.listTools().length);
    expect(healthJson.toolCount).toBeGreaterThanOrEqual(11);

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
    expect(html).toContain("Tariffbench MCP");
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

  it("serves Glama connector ownership verification at /.well-known/glama.json and /mcp/.well-known/glama.json", async () => {
    const srv = await startTestServer();
    closers.push(srv.close);

    for (const path of ["/.well-known/glama.json", "/mcp/.well-known/glama.json"]) {
      const res = await fetch(`${srv.baseUrl}${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(res.headers.get("cache-control")).toBe("public, max-age=300");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      const json = (await res.json()) as { $schema: string; claim: string };
      expect(json.$schema).toBe("https://glama.ai/mcp/schemas/connector.json");
      expect(json.claim).toBe("glama_claim_GK8Tas2nB2Jr4iV25aAnG1RMkQWVKG2U");

      const headRes = await fetch(`${srv.baseUrl}${path}`, { method: "HEAD" });
      expect(headRes.status).toBe(200);
      expect(await headRes.text()).toBe("");
      expect(Number(headRes.headers.get("content-length"))).toBeGreaterThan(0);

      const postRes = await fetch(`${srv.baseUrl}${path}`, { method: "POST" });
      expect(postRes.status).toBe(405);
      expect(postRes.headers.get("allow")).toBe("GET, HEAD");
    }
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

    const initRes = await fetch(`${srv.baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
      }),
    });
    expect(initRes.status).toBe(200);
    expect(gateSpy).not.toHaveBeenCalled();
    const initJson = (await initRes.json()) as {
      result: { serverInfo: { name: string; version: string } };
    };
    expect(initJson.result.serverInfo).toEqual({
      name: "tariffbench-mcp",
      version: "0.2.1",
    });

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
    expect(listJson.result.tools).toHaveLength(srv.registry.listTools().length);
    expect(listJson.result.tools.length).toBeGreaterThanOrEqual(11);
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
    expect(svgText).toContain('aria-label="Tariffbench MCP"');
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
      result: {
        tools: Array<{
          name: string;
          title?: string;
          description?: string;
          inputSchema: Record<string, unknown>;
          annotations?: {
            title?: string;
            readOnlyHint?: boolean;
            destructiveHint?: boolean;
            idempotentHint?: boolean;
            openWorldHint?: boolean;
          };
        }>;
      };
    };
    expect(listJson.result.tools).toHaveLength(srv.registry.listTools().length);
    expect(listJson.result.tools.length).toBe(20);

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
      expect(tool.title).toBeDefined();
      expect(tool.title?.trim().length).toBeGreaterThan(5);
      expect(tool.title).not.toBe(tool.name);
      expect(tool.annotations).toEqual({
        title: tool.title,
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
      expect(tool.description && tool.description.trim().length).toBeGreaterThan(15);
      visitSchema(tool.inputSchema, tool.name);
    }
    expect(missingDescriptions).toEqual([]);
  });

  it("serves GET and HEAD /privacy with hash-pinned CSP and rejects POST /privacy", async () => {
    const srv = await startTestServer();
    closers.push(srv.close);

    const res = await fetch(`${srv.baseUrl}/privacy`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("style-src 'sha256-");
    expect(csp).not.toContain("unsafe-inline");
    const html = await res.text();
    expect(html).toContain("Privacy Policy");
    expect(html).toContain("HGN Industries Ltd");
    expect(html).toContain("SC910709");
    expect(html).toContain("Office 857, 18 Young Street");
    expect(html).toContain("Art. 6(1)");
    expect(html).toContain("6 years");
    expect(html).toContain("ico.org.uk");
    expect(html).toContain("IDTA");
    expect(html).toContain("Data Processing Addendum");
    expect(html).toContain("top-nav");
    expect(html).toContain('href="/status"');
    expect(html).toContain("ops@hgn.industries");
    expect(html).toContain("zero-LLM");
    expect(html).not.toContain("<script");

    const headRes = await fetch(`${srv.baseUrl}/privacy`, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await headRes.text()).toBe("");

    const postRes = await fetch(`${srv.baseUrl}/privacy`, { method: "POST" });
    expect(postRes.status).toBe(405);
    expect(postRes.headers.get("allow")).toBe("GET, HEAD");
  });

  it("serves GET and HEAD /status with hash-pinned CSP and rejects POST /status", async () => {
    const srv = await startTestServer();
    closers.push(srv.close);

    const res = await fetch(`${srv.baseUrl}/status`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("style-src 'sha256-");
    expect(csp).not.toContain("unsafe-inline");
    const html = await res.text();
    expect(html).toContain("Operational");
    expect(html).toContain("SC910709");
    expect(html).toContain('href="/health"');
    expect(html).toContain('href="/ready"');
    expect(html).not.toContain("<script");

    const headRes = await fetch(`${srv.baseUrl}/status`, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await headRes.text()).toBe("");

    const postRes = await fetch(`${srv.baseUrl}/status`, { method: "POST" });
    expect(postRes.status).toBe(405);
    expect(postRes.headers.get("allow")).toBe("GET, HEAD");
    expect(postRes.headers.get("cache-control")).toBe("private, no-store, no-cache, max-age=0, must-revalidate");
  });

  it.each([
    {
      path: "/terms",
      markers: [
        "Terms of Service",
        "United Kingdom",
        "SC910709",
        "Office 857, 18 Young Street",
        "business-to-business",
        "sole reliance",
        "SnapshotMissError",
        "Pro Monthly",
        "Credit Pack",
        "Unfair Contract Terms Act 1977",
        "indemnify",
        "Scots law",
        "courts of Scotland",
      ],
    },
    {
      path: "/refunds",
      markers: [
        "Refund",
        "SC910709",
        "14 days",
        "Credit Pack",
        "Pro Monthly",
        "Consumer Contracts",
        "revokes",
      ],
    },
    {
      path: "/support",
      markers: [
        "Support",
        "SC910709",
        "/status",
        "/health",
        "/try",
        "https://github.com/HGN-Industries-Ltd/tradecheck-mcp",
      ],
    },
  ])("serves GET and HEAD $path with hash-pinned CSP and rejects POST $path", async ({ path, markers }) => {
    const srv = await startTestServer();
    closers.push(srv.close);

    const res = await fetch(`${srv.baseUrl}${path}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("style-src 'sha256-");
    expect(csp).not.toContain("unsafe-inline");
    const html = await res.text();
    expect(html).not.toContain("<script");
    expect(html).toContain("HGN Industries Ltd");
    expect(html).toContain("ops@hgn.industries");
    for (const marker of markers) {
      expect(html).toContain(marker);
    }

    const headRes = await fetch(`${srv.baseUrl}${path}`, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await headRes.text()).toBe("");

    const postRes = await fetch(`${srv.baseUrl}${path}`, { method: "POST" });
    expect(postRes.status).toBe(405);
    expect(postRes.headers.get("allow")).toBe("GET, HEAD");
    expect(postRes.headers.get("cache-control")).toBe("private, no-store, no-cache, max-age=0, must-revalidate");
  });

  it("handles POST /webhooks/stripe and GET/HEAD /checkout/success with strict methods, validation, CSP, no-store, and one-time key reveal", async () => {
    // Unconfigured webhook & checkout routes return 503
    const unconfigured = await startTestServer();
    closers.push(unconfigured.close);

    expect((await fetch(`${unconfigured.baseUrl}/webhooks/stripe`, { method: "GET" })).status).toBe(405);
    expect((await fetch(`${unconfigured.baseUrl}/webhooks/stripe`, { method: "POST", body: "{}" })).status).toBe(503);
    expect((await fetch(`${unconfigured.baseUrl}/checkout/success`, { method: "POST" })).status).toBe(405);
    expect((await fetch(`${unconfigured.baseUrl}/checkout/success?session_id=bad_id`)).status).toBe(400);
    expect((await fetch(`${unconfigured.baseUrl}/checkout/success?session_id=cs_test_valid123456`)).status).toBe(503);

    // Configured server with InMemoryApiKeyStore + webhook secret + mock email sender
    const webhookSecret = "whsec_http_test_secret_123456";
    const apiKeyStore = new InMemoryApiKeyStore();
    const sendApiKeyEmail = vi.fn<WelcomeEmailSender["sendApiKeyEmail"]>(async () => undefined);
    const srv = await startTestServer(
      undefined,
      {
        API_KEY_STORE_MODE: "memory",
        STRIPE_WEBHOOK_SECRET: webhookSecret,
        STRIPE_PRO_PAYMENT_LINK_ID: "plink_test_pro",
      },
      {
        apiKeyStore,
        welcomeEmailSender: { sendApiKeyEmail },
      }
    );
    closers.push(srv.close);

    // Invalid signature -> 400
    const badSig = await fetch(`${srv.baseUrl}/webhooks/stripe`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Stripe-Signature": "t=1,v1=bad" },
      body: JSON.stringify({ id: "evt_bad" }),
    });
    expect(badSig.status).toBe(400);

    // Oversized webhook body -> 413
    const oversizedWebhook = await fetch(`${srv.baseUrl}/webhooks/stripe`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Stripe-Signature": "t=1,v1=bad" },
      body: "a".repeat(MAX_MCP_BODY_BYTES + 1024),
    });
    expect(oversizedWebhook.status).toBe(413);

    // Foreign BidGrade checkout via HTTP webhook returns 200 ignored_event without provisioning or emailing
    const foreignPayload = JSON.stringify({
      id: "evt_http_bidgrade_ignored",
      object: "event",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_live_bidgrade_http_1",
          object: "checkout.session",
          mode: "subscription",
          payment_status: "paid",
          payment_link: "plink_1Ui0Vv209Bk5gWYXCSxUacqn",
          amount_total: 9900,
          customer: "cus_bg_http_1",
          subscription: "sub_bg_http_1",
          customer_details: { email: "paving@contractor.com" },
          metadata: {},
        },
      },
    });
    const foreignSig = Stripe.webhooks.generateTestHeaderString({
      payload: foreignPayload,
      secret: webhookSecret,
    });
    const foreignRes = await fetch(`${srv.baseUrl}/webhooks/stripe`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Stripe-Signature": foreignSig },
      body: foreignPayload,
    });
    expect(foreignRes.status).toBe(200);
    expect(await foreignRes.json()).toEqual({ received: true, action: "ignored_event" });
    expect(sendApiKeyEmail).not.toHaveBeenCalled();

    // Pending checkout success page before webhook arrives
    const sessionId = "cs_test_httpflow_1234567890";
    const pendingRes = await fetch(`${srv.baseUrl}/checkout/success?session_id=${sessionId}`);
    expect(pendingRes.status).toBe(200);
    expect(pendingRes.headers.get("cache-control")).toBe("private, no-store, no-cache, max-age=0, must-revalidate");
    expect(pendingRes.headers.get("content-security-policy")).toContain("style-src 'sha256-");
    expect(await pendingRes.text()).toContain('<meta http-equiv="refresh" content="3">');

    // Valid signed checkout.session.completed webhook provisions key
    const payload = JSON.stringify({
      id: "evt_http_checkout_1",
      object: "event",
      type: "checkout.session.completed",
      data: {
        object: {
          id: sessionId,
          object: "checkout.session",
          mode: "subscription",
          payment_status: "paid",
          payment_link: "plink_test_pro",
          amount_total: 2900,
          customer: "cus_http_1",
          subscription: "sub_http_1",
          customer_details: { email: "buyer@example.com" },
          metadata: {},
        },
      },
    });
    const sig = Stripe.webhooks.generateTestHeaderString({ payload, secret: webhookSecret });
    const hookRes = await fetch(`${srv.baseUrl}/webhooks/stripe`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Stripe-Signature": sig },
      body: payload,
    });
    expect(hookRes.status).toBe(200);
    expect(await hookRes.json()).toEqual({
      received: true,
      action: "provisioned",
      emailSent: true,
    });
    expect(sendApiKeyEmail).toHaveBeenCalledTimes(1);
    const provisionedKey = sendApiKeyEmail.mock.calls[0]![0]!.apiKey;

    // HEAD /checkout/success MUST NOT consume the one-time key
    const headRes = await fetch(`${srv.baseUrl}/checkout/success?session_id=${sessionId}`, {
      method: "HEAD",
    });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("cache-control")).toBe("private, no-store, no-cache, max-age=0, must-revalidate");

    // First GET reveals key once
    const firstGet = await fetch(`${srv.baseUrl}/checkout/success?session_id=${sessionId}`);
    expect(firstGet.status).toBe(200);
    expect(firstGet.headers.get("cache-control")).toBe("private, no-store, no-cache, max-age=0, must-revalidate");
    const firstHtml = await firstGet.text();
    expect(firstHtml).toContain(provisionedKey);

    // Second GET shows already_revealed without raw key
    const secondGet = await fetch(`${srv.baseUrl}/checkout/success?session_id=${sessionId}`);
    expect(secondGet.status).toBe(200);
    const secondHtml = await secondGet.text();
    expect(secondHtml).not.toContain(provisionedKey);
    expect(secondHtml).toContain("Previously Revealed");
  });

  it("enforces EDGE_ORIGIN_SECRET on all routes except /health using constant-time comparison", async () => {
    const secret = "0123456789abcdef0123456789abcdef";
    const srv = await startTestServer(undefined, { EDGE_ORIGIN_SECRET: secret });
    closers.push(srv.close);

    // /health must remain accessible for Cloud Run / container probes without the edge secret
    const healthRes = await fetch(`${srv.baseUrl}/health`);
    expect(healthRes.status).toBe(200);

    // Missing, wrong, and length-mismatched secrets must all be rejected with 403 no-store
    const rejectedChecks: Array<() => Promise<Response>> = [
      () => fetch(`${srv.baseUrl}/`),
      () =>
        fetch(`${srv.baseUrl}/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Edge-Secret": "wrong-secret-0123456789abcdef01",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
      () =>
        fetch(`${srv.baseUrl}/try`, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "X-Edge-Secret": "short",
          },
          body: "tool=cbam_scope_check&cnCode=25231000",
        }),
      () =>
        fetch(`${srv.baseUrl}/uk-cbam-2027`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: "cnCode=25231000",
        }),
    ];

    for (const runCheck of rejectedChecks) {
      const res = await runCheck();
      expect(res.status).toBe(403);
      expect(res.headers.get("cache-control")).toBe("private, no-store, no-cache, max-age=0, must-revalidate");
      expect(await res.json()).toEqual({
        error: "forbidden_direct_origin",
        message: "Direct origin access is forbidden.",
      });
    }

    // Matching X-Edge-Secret succeeds across routes
    const allowedHome = await fetch(`${srv.baseUrl}/`, {
      headers: { "X-Edge-Secret": secret },
    });
    expect(allowedHome.status).toBe(200);

    const allowedMcp = await fetch(`${srv.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Edge-Secret": secret,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(allowedMcp.status).toBe(200);
  });

  it("exposes /ready without requiring X-Edge-Secret, toggles 200/503 via isReady, and enforces 405 no-store", async () => {
    let ready = true;
    const srv = await startTestServer(
      undefined,
      { EDGE_ORIGIN_SECRET: "0123456789abcdef0123456789abcdef" },
      { isReady: () => ready }
    );
    closers.push(srv.close);

    const readyRes = await fetch(`${srv.baseUrl}/ready`);
    expect(readyRes.status).toBe(200);
    expect(readyRes.headers.get("cache-control")).toBe("private, no-store, no-cache, max-age=0, must-revalidate");
    expect(await readyRes.json()).toMatchObject({
      status: "ready",
      snapshotSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      builtAtUtc: expect.any(String),
    });

    ready = false;
    const drainingRes = await fetch(`${srv.baseUrl}/ready`);
    expect(drainingRes.status).toBe(503);
    expect(drainingRes.headers.get("cache-control")).toBe("private, no-store, no-cache, max-age=0, must-revalidate");
    expect(await drainingRes.json()).toEqual({ status: "not_ready", reason: "draining" });

    const methodNotAllowed = await fetch(`${srv.baseUrl}/ready`, { method: "POST" });
    expect(methodNotAllowed.status).toBe(405);
    expect(methodNotAllowed.headers.get("allow")).toBe("GET");
    expect(methodNotAllowed.headers.get("cache-control")).toBe("private, no-store, no-cache, max-age=0, must-revalidate");

    for (const staticPath of ["/robots.txt", "/sitemap.xml", "/llms.txt"]) {
      const res405 = await fetch(`${srv.baseUrl}${staticPath}`, {
        method: "POST",
        headers: { "X-Edge-Secret": "0123456789abcdef0123456789abcdef" },
      });
      expect(res405.status).toBe(405);
      expect(res405.headers.get("cache-control")).toBe("private, no-store, no-cache, max-age=0, must-revalidate");
    }
  });

  it("never consumes Bearer API keys or free-trial quota on SnapshotMissError or CurrencyMismatchError via POST /mcp or POST /try", async () => {
    const config = loadConfig({
      NODE_ENV: "test",
      HTTP_MAX_RETRIES: "0",
      ACTIVE_PACKS: "all",
      PUBLIC_BASE_URL: "https://mcp.hgn.industries",
      API_KEY_STORE_MODE: "memory",
      FREE_TRIAL_DAILY_LIMIT: "2",
      FREE_TRIAL_GLOBAL_DAILY_CAP: "50",
    });
    const snapshotStore = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    const registry = composeRegistry(config.ACTIVE_PACKS, snapshotStore);
    const apiKeyStore = new InMemoryApiKeyStore();
    const freeTrialStore = new InMemoryFreeTrialStore();
    const provisioned = await apiKeyStore.provisionFromCheckout({
      eventId: "evt_http_precheck_1",
      sessionId: "cs_test_http_precheck_1",
      tier: "credit_pack",
      callsToGrant: 5,
    });
    if (provisioned.status !== "provisioned") {
      throw new Error("Expected provisioned");
    }
    const ledgerDir = mkdtempSync(join(tmpdir(), "paidmcp-http-precheck-"));
    const ledger = new AppendOnlySettlementLedger({ localPath: join(ledgerDir, "ledger.jsonl") });
    const paymentGate = createHybridPaymentGate({
      config,
      ledger,
      apiKeyStore,
      freeTrialStore,
    });
    const srv = createPaidMcpHttpServer({
      config,
      registry,
      snapshotStore,
      paymentGate,
      apiKeyStore,
      freeTrialStore,
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const port = (srv.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    closers.push(async () => {
      await new Promise<void>((resolve, reject) =>
        srv.close((err) => (err ? reject(err) : resolve()))
      );
      snapshotStore.close();
      rmSync(ledgerDir, { recursive: true, force: true });
    });

    // 1. Bearer API key + unknown tariff code -> 200 isError: true, X-Tariffbench-Billed: false, quota preserved
    const bearerMiss = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${provisioned.rawKey}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "tariff_lookup", arguments: { jurisdiction: "GB", code: "0101210000" } },
      }),
    });
    expect(bearerMiss.status).toBe(200);
    expect(bearerMiss.headers.get("x-tariffbench-billed")).toBe("false");
    const bearerMissJson = (await bearerMiss.json()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(bearerMissJson.result.isError).toBe(true);
    expect(bearerMissJson.result.content[0]?.text).toContain("SnapshotMissError");

    // CurrencyMismatchError on freight_landed_cost also returns isError: true (never 500) and preserves quota
    const bearerCurrency = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${provisioned.rawKey}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "freight_landed_cost",
          arguments: {
            originIso2: "DE",
            destination: "GB",
            code: "3209100000",
            customsValue: 1000,
            freightCost: 50,
            insuranceCost: 0,
            currency: "USD",
            incoterm: "FOB",
            transportMode: "ROAD",
          },
        },
      }),
    });
    expect(bearerCurrency.status).toBe(200);
    expect(bearerCurrency.headers.get("x-tariffbench-billed")).toBe("false");
    const bearerCurrencyJson = (await bearerCurrency.json()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(bearerCurrencyJson.result.isError).toBe(true);
    expect(bearerCurrencyJson.result.content[0]?.text).toContain("CurrencyMismatchError");

    // Next real Bearer call shows 5 -> 4 (neither miss decremented callsRemaining)
    const bearerOk = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${provisioned.rawKey}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "tariff_lookup", arguments: { jurisdiction: "GB", code: "3209100000" } },
      }),
    });
    expect(bearerOk.status).toBe(200);
    expect(bearerOk.headers.get("x-tariffbench-calls-remaining")).toBe("4");

    // 2. Trial token via POST /mcp on unknown tariff code does not consume trial quota
    const trialMiss = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tariffbench_trial",
        "X-Real-Ip": "198.51.100.77",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "tariff_lookup", arguments: { jurisdiction: "GB", code: "0101210000" } },
      }),
    });
    expect(trialMiss.status).toBe(200);
    expect(trialMiss.headers.get("x-tariffbench-billed")).toBe("false");

    // 3. Browser form POST /try with unknown tariff code renders validation_error and preserves all 2 trial calls
    const formMiss = await fetch(`${baseUrl}/try`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Real-Ip": "198.51.100.77",
      },
      body: "tool=tariff_lookup&jurisdiction=GB&code=0101210000",
    });
    expect(formMiss.status).toBe(200);
    const formMissHtml = await formMiss.text();
    expect(formMissHtml).toContain("No snapshot record found");
    expect(formMissHtml).not.toContain("Daily free trial limit");

    const trialOk = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer tariffbench_trial",
        "X-Real-Ip": "198.51.100.77",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "cbam_scope_check", arguments: { cnCode: "25231000" } },
      }),
    });
    expect(trialOk.status).toBe(200);
    expect(trialOk.headers.get("x-tariffbench-trial-remaining")).toBe("1");
  });

  it("rate limits unauthenticated discovery, public pages, and /checkout/success with 429 Retry-After without throttling tools/call", async () => {
    const revealSpy = vi.fn(async () => ({ status: "pending" as const }));
    const srv = await startTestServer(
      () => ({ action: "allow" }),
      {},
      {
        apiKeyStore: {
          provisionFromCheckout: vi.fn(),
          renewSubscriptionQuota: vi.fn(),
          revokeBySubscription: vi.fn(),
          revokeByPaymentIntent: vi.fn(),
          consumeKeyCall: vi.fn(),
          revealCheckoutKeyOnce: revealSpy,
        },
        rateLimits: {
          mcpDiscoveryPerMinute: 2,
          checkoutSuccessPerMinute: 1,
          publicPagesPerMinute: 2,
          windowMs: 60_000,
        },
      }
    );
    closers.push(srv.close);

    // POST /mcp tools/list throttled after 2 requests
    for (let i = 0; i < 2; i += 1) {
      const okList = await fetch(`${srv.baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: i + 1, method: "tools/list", params: {} }),
      });
      expect(okList.status).toBe(200);
    }
    const throttledList = await fetch(`${srv.baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
    });
    expect(throttledList.status).toBe(429);
    expect(throttledList.headers.get("cache-control")).toBe("private, no-store, no-cache, max-age=0, must-revalidate");
    expect(Number(throttledList.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);

    // Paid tools/call on the same IP is NOT blocked by the unauthenticated discovery bucket
    const toolCall = await fetch(`${srv.baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "cbam_scope_check", arguments: { cnCode: "25231000" } },
      }),
    });
    expect(toolCall.status).toBe(200);

    // GET /uk-cbam-2027 throttled after 2 requests
    expect((await fetch(`${srv.baseUrl}/uk-cbam-2027`)).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/uk-cbam-2027`)).status).toBe(200);
    const throttledCbam = await fetch(`${srv.baseUrl}/uk-cbam-2027`);
    expect(throttledCbam.status).toBe(429);
    expect(Number(throttledCbam.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);

    // GET /checkout/success throttled after 1 request before hitting apiKeyStore
    expect(
      (await fetch(`${srv.baseUrl}/checkout/success?session_id=cs_test_1234567890`)).status
    ).toBe(200);
    const throttledCheckout = await fetch(
      `${srv.baseUrl}/checkout/success?session_id=cs_test_1234567890`
    );
    expect(throttledCheckout.status).toBe(429);
    expect(revealSpy).toHaveBeenCalledTimes(1);
  });
});
