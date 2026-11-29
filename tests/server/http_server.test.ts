import type { AddressInfo } from "node:net";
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
    expect(healthJson.toolCount).toBe(8);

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
    expect(listJson.result.tools).toHaveLength(8);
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
  });
});
