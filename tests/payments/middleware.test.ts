import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createConnection, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { composeRegistry } from "../../src/packs/composer.js";
import { AppendOnlySettlementLedger, type GcsObjectWriter } from "../../src/payments/ledger.js";
import { InMemoryApiKeyStore } from "../../src/payments/api_key_store.js";
import { InMemoryFreeTrialStore } from "../../src/payments/free_trial_store.js";
import { MarketplaceLicenseVerifier } from "../../src/payments/marketplace_verifier.js";
import { createHybridPaymentGate } from "../../src/payments/middleware.js";
import {
  StripeMppVerifier,
  type MppxChargeFactory,
} from "../../src/payments/stripe_mpp_verifier.js";
import { X402FacilitatorVerifier } from "../../src/payments/x402_verifier.js";
import { CurrencyMismatchError } from "../../src/packs/tariff/engine.js";
import { createPaidMcpHttpServer } from "../../src/server/http_server.js";
import { ReadOnlySnapshotStore, SnapshotMissError } from "../../src/storage/snapshot_store.js";

const FIXTURE_DB = "data/paidmcp_test_fixture.sqlite";
const FIXTURE_MANIFEST = "data/paidmcp_test_fixture.manifest.json";

describe("Hybrid HTTP 402 payment middleware (end-to-end)", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0)) {
      await fn();
    }
  });

  async function setupIntegratedServer() {
    const dir = mkdtempSync(join(tmpdir(), "paidmcp-e2e-"));
    const ledgerPath = join(dir, "ledger.jsonl");

    const config = loadConfig({
      NODE_ENV: "production",
      HTTP_MAX_RETRIES: "0",
      ACTIVE_PACKS: "all",
      PUBLIC_BASE_URL: "https://api.paidmcp.dev",
      X402_RECEIVER_ADDRESS: "0x1111111111111111111111111111111111111111",
      X402_FACILITATOR_URL: "https://x402.org/facilitator",
      STRIPE_SECRET_KEY: "sk_test_123",
      STRIPE_PROFILE_ID: "prof_123",
      MPP_SECRET_KEY: "0123456789abcdef0123456789abcdef",
      STRIPE_CHECKOUT_URL: "https://buy.stripe.com/test_paidmcp",
      MCP_MARKETPLACE_API_KEY: "mkt_secret_key",
      MCP_MARKETPLACE_VERIFY_URL: "https://marketplace.example/verify",
      LEDGER_LOCAL_PATH: ledgerPath,
    });

    const snapshotStore = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    const registry = composeRegistry(config.ACTIVE_PACKS, snapshotStore);
    const ledger = new AppendOnlySettlementLedger({ localPath: ledgerPath });

    const x402Fetch = vi.fn<typeof fetch>(async (url) => {
      const target = String(url);
      if (target.endsWith("/verify")) {
        return new Response(JSON.stringify({ isValid: true }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ success: true, transaction: "0xbase_tx_999", network: "eip155:8453" }),
        { status: 200 }
      );
    });
    const x402Verifier = new X402FacilitatorVerifier({
      facilitatorUrl: config.X402_FACILITATOR_URL,
      fetchImpl: x402Fetch,
    });

    const receipt = Buffer.from(JSON.stringify({ reference: "pi_mpp_777" })).toString("base64url");
    const stripeChargeFactory: MppxChargeFactory = () => async (req: Request) => {
      if (req.headers.get("authorization") === "Payment spt_good_token") {
        return {
          status: 200 as const,
          withReceipt: (res: Response) => {
            const headers = new Headers(res.headers);
            headers.set("Payment-Receipt", receipt);
            return new Response(res.body, { status: res.status, headers });
          },
        };
      }
      return {
        status: 402 as const,
        challenge: new Response("payment required", {
          status: 402,
          headers: { "WWW-Authenticate": 'Payment method="stripe", intent="charge"' },
        }),
      };
    };
    const stripeMppVerifier = new StripeMppVerifier({
      secretKey: config.STRIPE_SECRET_KEY!,
      profileId: config.STRIPE_PROFILE_ID!,
      mppSecretKey: config.MPP_SECRET_KEY!,
      browserCheckoutUrl: config.STRIPE_CHECKOUT_URL!,
      chargeFactory: stripeChargeFactory,
    });

    const marketplaceFetch = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({ active: true, keyId: "mktkey_1", tier: "pro", remainingCalls: 10 }),
        { status: 200 }
      )
    );
    const marketplaceVerifier = new MarketplaceLicenseVerifier({
      apiKey: config.MCP_MARKETPLACE_API_KEY!,
      verifyUrl: config.MCP_MARKETPLACE_VERIFY_URL!,
      fetchImpl: marketplaceFetch,
    });

    const paymentGate = createHybridPaymentGate({
      config,
      ledger,
      x402Verifier,
      stripeMppVerifier,
      marketplaceVerifier,
    });

    const server = createPaidMcpHttpServer({
      config,
      registry,
      snapshotStore,
      paymentGate,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    cleanups.push(async () => {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
      snapshotStore.close();
      rmSync(dir, { recursive: true, force: true });
    });

    return { baseUrl, port, ledgerPath, x402Fetch, marketplaceFetch };
  }

  const toolCallPayload = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "tariff_lookup",
      arguments: { jurisdiction: "GB", code: "3209100000" },
    },
  });

  it("returns HTTP 402 multi-rail challenge on unpaid tools/call and 303 redirect on browser Accept: text/html", async () => {
    const { baseUrl } = await setupIntegratedServer();

    const unpaid = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: toolCallPayload,
    });
    expect(unpaid.status).toBe(402);
    const paymentRequiredHeader = unpaid.headers.get("payment-required");
    expect(paymentRequiredHeader).toBeTruthy();
    const decodedX402 = JSON.parse(
      Buffer.from(paymentRequiredHeader!, "base64").toString("utf8")
    ) as { accepts: Array<{ description?: string }> };
    expect(decodedX402.accepts[0]?.description).toBe("Tariffbench MCP tariff_lookup");
    expect(unpaid.headers.get("www-authenticate")).toContain("Payment ");
    const body = (await unpaid.json()) as {
      error: string;
      priceUsd: number;
      challenges: Array<{ rail: string; amountUsd: number }>;
    };
    expect(body.error).toBe("payment_required");
    expect(body.priceUsd).toBe(0.03);
    expect(body.challenges.map((c) => c.rail)).toEqual([
      "x402",
      "stripe_mpp",
      "mcp_marketplace_key",
    ]);
    expect(body.challenges.find((c) => c.rail === "x402")?.amountUsd).toBe(0.03);
    expect(body.challenges.find((c) => c.rail === "stripe_mpp")?.amountUsd).toBe(0.5);

    // Bulk tools priced >= $0.50 advertise identical native pricing on both x402 and Stripe MPP
    const bulkUnpaid = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "tariff_lookup_batch",
          arguments: { items: [{ jurisdiction: "GB", code: "3209100000" }] },
        },
      }),
    });
    expect(bulkUnpaid.status).toBe(402);
    const bulkBody = (await bulkUnpaid.json()) as {
      priceUsd: number;
      challenges: Array<{ rail: string; amountUsd: number }>;
    };
    expect(bulkBody.priceUsd).toBe(0.75);
    expect(bulkBody.challenges.find((c) => c.rail === "x402")?.amountUsd).toBe(0.75);
    expect(bulkBody.challenges.find((c) => c.rail === "stripe_mpp")?.amountUsd).toBe(0.75);

    const browserPost = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/html,application/xhtml+xml",
      },
      body: toolCallPayload,
      redirect: "manual",
    });
    expect(browserPost.status).toBe(303);
    expect(browserPost.headers.get("location")).toContain("https://buy.stripe.com/test_paidmcp");
  });

  it("accepts verified x402, Stripe MPP, and Marketplace payments, rejects bad proofs, and writes JSONL ledger", async () => {
    const { baseUrl, ledgerPath } = await setupIntegratedServer();

    // Free discovery tools/list bypasses payment completely
    const listRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "tools/list", params: {} }),
    });
    expect(listRes.status).toBe(200);

    // Invalid SPT returns 402 and does NOT invoke tool or write ledger
    const badMpp = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Payment spt_invalid_token",
      },
      body: toolCallPayload,
    });
    expect(badMpp.status).toBe(402);

    // Malformed x402 signature returns 402
    const badX402 = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "PAYMENT-SIGNATURE": "!!!not-base64-json!!!",
      },
      body: toolCallPayload,
    });
    expect(badX402.status).toBe(402);

    // Invalid short marketplace key returns 402
    const badMkt = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-mcp-license-key": "short",
      },
      body: toolCallPayload,
    });
    expect(badMkt.status).toBe(402);

    // Rail 1: x402
    const x402Sig = Buffer.from(JSON.stringify({ signature: "0xsig" })).toString("base64");
    const x402Res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "PAYMENT-SIGNATURE": x402Sig,
      },
      body: toolCallPayload,
    });
    expect(x402Res.status).toBe(200);
    expect(x402Res.headers.get("payment-response")).toBeTruthy();
    expect(x402Res.headers.get("x-mcp-settlement-id")).toBe("0xbase_tx_999");

    // Rail 2: Stripe MPP
    const mppRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Payment spt_good_token",
      },
      body: toolCallPayload,
    });
    expect(mppRes.status).toBe(200);
    expect(mppRes.headers.get("payment-receipt")).toBeTruthy();
    expect(mppRes.headers.get("x-mcp-settlement-id")).toBe("pi_mpp_777");

    // Rail 3: MCP Marketplace license key
    const mktRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-mcp-license-key": "mcp_live_license_key_1234567890",
      },
      body: toolCallPayload,
    });
    expect(mktRes.status).toBe(200);
    expect(mktRes.headers.get("x-mcp-settlement-id")).toMatch(/^mkt_mktkey_1_/);

    const ledgerLines = readFileSync(ledgerPath, "utf8").trim().split("\n");
    expect(ledgerLines).toHaveLength(3);
    const ledgerEntries = ledgerLines.map(
      (line) => JSON.parse(line) as { rail: string; amountUsd: number }
    );
    expect(ledgerEntries.map((e) => e.rail)).toEqual([
      "x402",
      "stripe_mpp",
      "mcp_marketplace_key",
    ]);
    expect(ledgerEntries.map((e) => e.amountUsd)).toEqual([0.03, 0.5, 0.03]);
  });

  it("rejects failed x402/marketplace proofs and proofs targeting disabled rails with HTTP 402", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paidmcp-disabled-rails-"));
    const ledgerPath = join(dir, "ledger.jsonl");
    const config = loadConfig({
      NODE_ENV: "test",
      HTTP_MAX_RETRIES: "0",
      ACTIVE_PACKS: "tariff",
      PUBLIC_BASE_URL: "https://api.paidmcp.dev",
      LEDGER_LOCAL_PATH: ledgerPath,
    });
    const snapshotStore = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    const registry = composeRegistry(config.ACTIVE_PACKS, snapshotStore);
    const ledger = new AppendOnlySettlementLedger({ localPath: ledgerPath });
    const paymentGate = createHybridPaymentGate({ config, ledger });
    const server = createPaidMcpHttpServer({ config, registry, snapshotStore, paymentGate });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    cleanups.push(async () => {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
      snapshotStore.close();
      rmSync(dir, { recursive: true, force: true });
    });

    for (const headers of [
      { "PAYMENT-SIGNATURE": "abc" },
      { Authorization: "Payment spt_123" },
      { Authorization: "Bearer pmcp_live_disabled_rail_test_123456" },
      { "x-mcp-license-key": "mcp_live_license_key_1234567890" },
    ]) {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: toolCallPayload,
      });
      expect(res.status).toBe(402);
      const json = (await res.json()) as { error: string };
      expect(json.error).toBe("payment_verification_failed");
    }

    // Default constructor wiring with all 3 rails enabled in config emits 402 with real mppx + x402 headers
    const allRailsConfig = loadConfig({
      NODE_ENV: "production",
      HTTP_MAX_RETRIES: "0",
      ACTIVE_PACKS: "tariff",
      PUBLIC_BASE_URL: "https://api.paidmcp.dev",
      X402_RECEIVER_ADDRESS: "0x1111111111111111111111111111111111111111",
      STRIPE_SECRET_KEY: "sk_test_123",
      STRIPE_PROFILE_ID: "prof_123",
      MPP_SECRET_KEY: "0123456789abcdef0123456789abcdef",
      STRIPE_CHECKOUT_URL: "https://buy.stripe.com/test_paidmcp",
      MCP_MARKETPLACE_API_KEY: "mkt_secret",
      MCP_MARKETPLACE_VERIFY_URL: "https://marketplace.example/verify",
      LEDGER_LOCAL_PATH: ledgerPath,
    });
    const defaultGate = createHybridPaymentGate({ config: allRailsConfig, ledger });
    const defaultServer = createPaidMcpHttpServer({
      config: allRailsConfig,
      registry,
      snapshotStore,
      paymentGate: defaultGate,
    });
    await new Promise<void>((resolve) => defaultServer.listen(0, "127.0.0.1", resolve));
    const defaultPort = (defaultServer.address() as AddressInfo).port;
    cleanups.push(async () => {
      await new Promise<void>((resolve, reject) =>
        defaultServer.close((err) => (err ? reject(err) : resolve()))
      );
    });
    const challengeRes = await fetch(`http://127.0.0.1:${defaultPort}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: toolCallPayload,
    });
    expect(challengeRes.status).toBe(402);
    expect(challengeRes.headers.get("www-authenticate")).toContain('method="stripe"');
    expect(challengeRes.headers.get("payment-required")).toBeTruthy();
  });

  it("does not charge or record ledger when tools/call arguments fail schema validation, and sanitizes upstream 500 errors", async () => {
    const { baseUrl, ledgerPath, x402Fetch, marketplaceFetch } = await setupIntegratedServer();

    const x402Sig = Buffer.from(JSON.stringify({ signature: "0xsig_invalid_args" })).toString("base64");
    const invalidArgsRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "PAYMENT-SIGNATURE": x402Sig,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 77,
        method: "tools/call",
        params: {
          name: "tariff_lookup",
          arguments: { jurisdiction: "INVALID", code: "bad" },
        },
      }),
    });
    expect(invalidArgsRes.status).toBe(200);
    const invalidJson = (await invalidArgsRes.json()) as { result: { isError?: boolean } };
    expect(invalidJson.result.isError).toBe(true);
    expect(x402Fetch).not.toHaveBeenCalled();
    expect(marketplaceFetch).not.toHaveBeenCalled();

    // Upstream marketplace HTTP 500 must NOT leak MCP_MARKETPLACE_VERIFY_URL or upstream body snippet
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    marketplaceFetch.mockResolvedValueOnce(
      new Response("internal_secret_sentinel_xyz", { status: 500 })
    );
    try {
      const upstreamErrRes = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-mcp-license-key": "mcp_live_upstream_fail_key_1234",
        },
        body: toolCallPayload,
      });
      expect(upstreamErrRes.status).toBe(500);
      const bodyText = await upstreamErrRes.text();
      expect(bodyText).not.toContain("marketplace.example");
      expect(bodyText).not.toContain("internal_secret_sentinel_xyz");
    } finally {
      stderrSpy.mockRestore();
    }

    // Confirm ledger was never created/written for invalid-args or failed upstream
    expect(() => readFileSync(ledgerPath, "utf8")).toThrow();
  });

  it("propagates client TCP disconnect as AbortSignal all the way to upstream payment verifier fetch", async () => {
    const { port, marketplaceFetch } = await setupIntegratedServer();

    let upstreamSignalAborted = false;
    marketplaceFetch.mockImplementationOnce(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            upstreamSignalAborted = true;
            reject(init.signal?.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
        })
    );

    await new Promise<void>((resolve) => {
      const socket = createConnection({ host: "127.0.0.1", port }, () => {
        socket.write(
          `POST /mcp HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nx-mcp-license-key: mcp_live_disconnect_e2e_12345\r\nContent-Length: ${Buffer.byteLength(toolCallPayload)}\r\n\r\n${toolCallPayload}`
        );
        setTimeout(() => {
          socket.destroy();
          resolve();
        }, 50);
      });
    });

    await new Promise((r) => setTimeout(r, 80));
    expect(marketplaceFetch).toHaveBeenCalledTimes(1);
    expect(upstreamSignalAborted).toBe(true);
  });

  it("supports Bearer API key rail (1 call single / 10 calls bulk), keeps Payment scheme distinct, and wires Stripe Tempo MPP", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paidmcp-bearer-tempo-"));
    const ledgerPath = join(dir, "ledger.jsonl");
    const tempoAddress = "0x3333333333333333333333333333333333333333";

    const config = loadConfig({
      NODE_ENV: "production",
      HTTP_MAX_RETRIES: "0",
      ACTIVE_PACKS: "tariff",
      PUBLIC_BASE_URL: "https://api.paidmcp.dev",
      STRIPE_SECRET_KEY: "sk_test_123",
      STRIPE_PROFILE_ID: "prof_123",
      MPP_SECRET_KEY: "0123456789abcdef0123456789abcdef",
      STRIPE_CHECKOUT_URL: "https://buy.stripe.com/pro_monthly",
      STRIPE_CREDIT_PACK_URL: "https://buy.stripe.com/credit_pack",
      STRIPE_TEMPO_DEPOSIT_ADDRESS: tempoAddress,
      API_KEY_STORE_MODE: "firestore",
      LEDGER_LOCAL_PATH: ledgerPath,
    });

    const snapshotStore = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    const registry = composeRegistry(config.ACTIVE_PACKS, snapshotStore);
    const ledger = new AppendOnlySettlementLedger({ localPath: ledgerPath });
    const apiKeyStore = new InMemoryApiKeyStore();

    const provisioned = await apiKeyStore.provisionFromCheckout({
      eventId: "evt_mw_1",
      sessionId: "cs_test_mw_001",
      tier: "credit_pack",
      callsToGrant: 15,
    });
    if (provisioned.status !== "provisioned") {
      throw new Error("Expected provisioned");
    }

    const paymentGate = createHybridPaymentGate({
      config,
      ledger,
      apiKeyStore,
    });
    const server = createPaidMcpHttpServer({
      config,
      registry,
      snapshotStore,
      paymentGate,
      apiKeyStore,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    cleanups.push(async () => {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
      snapshotStore.close();
      rmSync(dir, { recursive: true, force: true });
    });

    // Unpaid 402 advertises BOTH Stripe Tempo+SPT and bearer_api_key with Pro + Credit Pack URLs
    const unpaid = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: toolCallPayload,
    });
    expect(unpaid.status).toBe(402);
    const wwwAuth = unpaid.headers.get("www-authenticate") ?? "";
    expect(wwwAuth).toContain('method="tempo"');
    expect(wwwAuth).toContain('method="stripe"');
    const unpaidBody = (await unpaid.json()) as {
      challenges: Array<Record<string, unknown>>;
    };
    const bearerChallenge = unpaidBody.challenges.find((c) => c["rail"] === "bearer_api_key");
    expect(bearerChallenge).toEqual({
      rail: "bearer_api_key",
      headerName: "authorization",
      scheme: "Bearer",
      callCost: 1,
      proCheckoutUrl: "https://buy.stripe.com/pro_monthly",
      creditPackUrl: "https://buy.stripe.com/credit_pack",
    });
    const stripeChallenge = unpaidBody.challenges.find((c) => c["rail"] === "stripe_mpp");
    expect(stripeChallenge?.["tempoEnabled"]).toBe(true);
    expect(stripeChallenge?.["tempoAmountUsd"]).toBe(0.03);
    expect(stripeChallenge?.["tempoDepositAddress"]).toBe(tempoAddress);

    // Invalid Bearer key rejected with 402 bearer_api_key
    const badBearer = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer pmcp_live_invalid_nonexistent_key_123456",
      },
      body: toolCallPayload,
    });
    expect(badBearer.status).toBe(402);
    const badBearerJson = (await badBearer.json()) as { rail: string; error: string };
    expect(badBearerJson.error).toBe("payment_verification_failed");
    expect(badBearerJson.rail).toBe("bearer_api_key");

    // Valid Bearer key on single tool deducts 1 call (15 -> 14)
    const singleOk = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${provisioned.rawKey}`,
      },
      body: toolCallPayload,
    });
    expect(singleOk.status).toBe(200);
    expect(singleOk.headers.get("x-tariffbench-calls-remaining")).toBe("14");
    expect(singleOk.headers.get("x-mcp-settlement-id")).toMatch(/^ak_/);

    // Valid Bearer key on bulk tool deducts 10 calls (14 -> 4)
    const bulkOk = await fetch(`${baseUrl}/mcp`, {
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
          name: "tariff_lookup_batch",
          arguments: { items: [{ jurisdiction: "GB", code: "3209100000" }] },
        },
      }),
    });
    expect(bulkOk.status).toBe(200);
    expect(bulkOk.headers.get("x-tariffbench-calls-remaining")).toBe("4");

    // Insufficient balance for another bulk call (needs 10, has 4) -> 402
    const bulkInsufficient = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${provisioned.rawKey}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "tariff_lookup_batch",
          arguments: { items: [{ jurisdiction: "GB", code: "3209100000" }] },
        },
      }),
    });
    expect(bulkInsufficient.status).toBe(402);

    const ledgerLines = readFileSync(ledgerPath, "utf8").trim().split("\n");
    expect(ledgerLines).toHaveLength(2);
    const parsedLedger = ledgerLines.map(
      (line) => JSON.parse(line) as { rail: string; amountUsd: number }
    );
    expect(parsedLedger).toEqual([
      { rail: "bearer_api_key", amountUsd: 0.03 },
      { rail: "bearer_api_key", amountUsd: 0.75 },
    ].map((partial) => expect.objectContaining(partial)));

    // Tempo receipt settles at exact $0.03 in ledger (not $0.50 card floor)
    const tempoLedgerPath = join(dir, "tempo_ledger.jsonl");
    const tempoLedger = new AppendOnlySettlementLedger({ localPath: tempoLedgerPath });
    const tempoReceipt = Buffer.from(
      JSON.stringify({ method: "tempo", status: "success", reference: "0xtempo_settled_001" })
    ).toString("base64url");
    const tempoVerifier = new StripeMppVerifier({
      secretKey: config.STRIPE_SECRET_KEY!,
      profileId: config.STRIPE_PROFILE_ID!,
      mppSecretKey: config.MPP_SECRET_KEY!,
      browserCheckoutUrl: config.STRIPE_CHECKOUT_URL!,
      tempoDepositAddress: tempoAddress,
      chargeFactory: () => async () => ({
        status: 200 as const,
        withReceipt: (res: Response) => {
          const headers = new Headers(res.headers);
          headers.set("Payment-Receipt", tempoReceipt);
          return new Response(res.body, { status: res.status, headers });
        },
      }),
    });
    const tempoGate = createHybridPaymentGate({
      config,
      ledger: tempoLedger,
      stripeMppVerifier: tempoVerifier,
    });
    const tempoServer = createPaidMcpHttpServer({
      config,
      registry,
      snapshotStore,
      paymentGate: tempoGate,
    });
    await new Promise<void>((resolve) => tempoServer.listen(0, "127.0.0.1", resolve));
    const tempoPort = (tempoServer.address() as AddressInfo).port;
    cleanups.push(async () => {
      await new Promise<void>((resolve, reject) =>
        tempoServer.close((err) => (err ? reject(err) : resolve()))
      );
    });
    const tempoPaidRes = await fetch(`http://127.0.0.1:${tempoPort}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Payment tempo_credential_token",
      },
      body: toolCallPayload,
    });
    expect(tempoPaidRes.status).toBe(200);
    expect(tempoPaidRes.headers.get("x-mcp-settlement-id")).toBe("0xtempo_settled_001");
    const tempoEntry = JSON.parse(readFileSync(tempoLedgerPath, "utf8").trim()) as {
      rail: string;
      amountUsd: number;
    };
    expect(tempoEntry.rail).toBe("stripe_mpp");
    expect(tempoEntry.amountUsd).toBe(0.03);
  });

  it("supports Bearer tariffbench_trial free sandbox and legacy Bearer tradecheck_trial / pmcp_trial aliases for single tools while preserving HTTP 402 for unauthenticated and bulk calls", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paidmcp-trial-gate-"));
    const ledgerPath = join(dir, "ledger.jsonl");
    const config = loadConfig({
      NODE_ENV: "test",
      HTTP_MAX_RETRIES: "0",
      ACTIVE_PACKS: "tariff",
      PUBLIC_BASE_URL: "https://mcp.hgn.industries",
      LEDGER_LOCAL_PATH: ledgerPath,
      API_KEY_STORE_MODE: "firestore",
      FREE_TRIAL_DAILY_LIMIT: "2",
      FREE_TRIAL_GLOBAL_DAILY_CAP: "50",
      EDGE_ORIGIN_SECRET: "test_edge_secret_trial_0123456789",
      STRIPE_CHECKOUT_URL: "https://buy.stripe.com/pro_test",
      STRIPE_CREDIT_PACK_URL: "https://buy.stripe.com/pack_test",
    });
    const snapshotStore = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    const registry = composeRegistry(config.ACTIVE_PACKS, snapshotStore);
    const ledger = new AppendOnlySettlementLedger({ localPath: ledgerPath });
    const apiKeyStore = new InMemoryApiKeyStore();
    const freeTrialStore = new InMemoryFreeTrialStore({
      nowFn: () => Date.parse("2026-12-01T18:00:00Z"),
    });
    const paymentGate = createHybridPaymentGate({
      config,
      ledger,
      apiKeyStore,
      freeTrialStore,
    });
    const server = createPaidMcpHttpServer({ config, registry, snapshotStore, paymentGate });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    cleanups.push(async () => {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
      snapshotStore.close();
      rmSync(dir, { recursive: true, force: true });
    });

    // Unauthenticated call MUST still return HTTP 402 (preserving x402 / MPP protocol) with trialHint
    const unauth = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Edge-Secret": "test_edge_secret_trial_0123456789",
      },
      body: toolCallPayload,
    });
    expect(unauth.status).toBe(402);
    const unauthJson = (await unauth.json()) as { trialHint?: string };
    expect(unauthJson.trialHint).toContain("Bearer tariffbench_trial");

    // Bulk tool rejects tariffbench_trial immediately with 402
    const bulkPayload = JSON.stringify({
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: {
        name: "tariff_lookup_batch",
        arguments: { items: [{ jurisdiction: "GB", code: "3209100000" }] },
      },
    });
    const bulkTrial = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Edge-Secret": "test_edge_secret_trial_0123456789",
        Authorization: "Bearer tariffbench_trial",
        "X-Real-IP": "198.51.100.25",
      },
      body: bulkPayload,
    });
    expect(bulkTrial.status).toBe(402);

    // 2 single-tool trial calls succeed with remaining headers
    const t1 = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Edge-Secret": "test_edge_secret_trial_0123456789",
        Authorization: "Bearer tariffbench_trial",
        "X-Real-IP": "198.51.100.25",
      },
      body: toolCallPayload,
    });
    expect(t1.status).toBe(200);
    expect(t1.headers.get("x-tariffbench-trial-remaining")).toBe("1");
    expect(t1.headers.get("x-tariffbench-trial-limit")).toBe("2");
    expect(t1.headers.get("x-mcp-settlement-id")).toMatch(/^trial_/);

    const t2 = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Edge-Secret": "test_edge_secret_trial_0123456789",
        Authorization: "Bearer tariffbench_trial",
        "X-Real-IP": "198.51.100.25",
      },
      body: toolCallPayload,
    });
    expect(t2.status).toBe(200);
    expect(t2.headers.get("x-tariffbench-trial-remaining")).toBe("0");

    // 3rd call from same IP is rejected with HTTP 402
    const t3 = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Edge-Secret": "test_edge_secret_trial_0123456789",
        Authorization: "Bearer tariffbench_trial",
        "X-Real-IP": "198.51.100.25",
      },
      body: toolCallPayload,
    });
    expect(t3.status).toBe(402);

    // Backwards-compatible legacy Bearer pmcp_trial alias rejects bulk tools with 402
    const legacyBulkTrial = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Edge-Secret": "test_edge_secret_trial_0123456789",
        Authorization: "Bearer pmcp_trial",
        "X-Real-IP": "198.51.100.99",
      },
      body: bulkPayload,
    });
    expect(legacyBulkTrial.status).toBe(402);

    // Backwards-compatible legacy Bearer tradecheck_trial alias still works on a fresh IP and shares the same trial gate
    const legacy1 = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Edge-Secret": "test_edge_secret_trial_0123456789",
        Authorization: "Bearer tradecheck_trial",
        "X-Real-IP": "198.51.100.99",
      },
      body: toolCallPayload,
    });
    expect(legacy1.status).toBe(200);
    expect(legacy1.headers.get("x-tariffbench-trial-remaining")).toBe("1");
    expect(legacy1.headers.get("x-tariffbench-trial-limit")).toBe("2");
    expect(legacy1.headers.get("x-mcp-settlement-id")).toMatch(/^trial_/);

    // Mixing tariffbench_trial and legacy pmcp_trial from the same IP consumes the shared daily budget
    const mixed2 = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Edge-Secret": "test_edge_secret_trial_0123456789",
        Authorization: "Bearer pmcp_trial",
        "X-Real-IP": "198.51.100.99",
      },
      body: toolCallPayload,
    });
    expect(mixed2.status).toBe(200);
    expect(mixed2.headers.get("x-tariffbench-trial-remaining")).toBe("0");

    // Subsequent legacy pmcp_trial call after limit exhausted is rejected with HTTP 402
    const legacy3 = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Edge-Secret": "test_edge_secret_trial_0123456789",
        Authorization: "Bearer pmcp_trial",
        "X-Real-IP": "198.51.100.99",
      },
      body: toolCallPayload,
    });
    expect(legacy3.status).toBe(402);
  });

  it("still fulfills already-settled tool calls across all rails and emits structured ERROR log when GCS ledger fails", async () => {
    const config = loadConfig({
      NODE_ENV: "production",
      HTTP_MAX_RETRIES: "0",
      ACTIVE_PACKS: "tariff",
      PUBLIC_BASE_URL: "https://mcp.hgn.industries",
      X402_RECEIVER_ADDRESS: "0x1111111111111111111111111111111111111111",
      X402_FACILITATOR_URL: "https://x402.org/facilitator",
      STRIPE_SECRET_KEY: "sk_test_123",
      STRIPE_PROFILE_ID: "prof_123",
      MPP_SECRET_KEY: "0123456789abcdef0123456789abcdef",
      STRIPE_CHECKOUT_URL: "https://buy.stripe.com/test_paidmcp",
      MCP_MARKETPLACE_API_KEY: "mkt_secret_key",
      MCP_MARKETPLACE_VERIFY_URL: "https://marketplace.example/verify",
      API_KEY_STORE_MODE: "firestore",
    });

    const snapshotStore = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    const registry = composeRegistry(config.ACTIVE_PACKS, snapshotStore);
    const gcsWriter: GcsObjectWriter = {
      writeImmutableObject: vi.fn(async () => {
        throw new Error("GCS 503 transient outage");
      }),
    };
    const ledger = new AppendOnlySettlementLedger({ gcsWriter });
    const apiKeyStore = new InMemoryApiKeyStore();
    const provisioned = await apiKeyStore.provisionFromCheckout({
      eventId: "evt_ledger_fail_1",
      sessionId: "cs_test_ledger_fail_1",
      tier: "credit_pack",
      callsToGrant: 5,
    });
    if (provisioned.status !== "provisioned") {
      throw new Error("Expected provisioned");
    }

    const x402Verifier = new X402FacilitatorVerifier({
      facilitatorUrl: config.X402_FACILITATOR_URL,
      fetchImpl: vi.fn<typeof fetch>(async (url) => {
        if (String(url).endsWith("/verify")) {
          return new Response(JSON.stringify({ isValid: true }), { status: 200 });
        }
        return new Response(
          JSON.stringify({ success: true, transaction: "0xtx_resilient", network: "eip155:8453" }),
          { status: 200 }
        );
      }),
    });

    const receipt = Buffer.from(JSON.stringify({ reference: "pi_resilient_1" })).toString("base64url");
    const stripeMppVerifier = new StripeMppVerifier({
      secretKey: config.STRIPE_SECRET_KEY!,
      profileId: config.STRIPE_PROFILE_ID!,
      mppSecretKey: config.MPP_SECRET_KEY!,
      browserCheckoutUrl: config.STRIPE_CHECKOUT_URL!,
      chargeFactory: () => async (req: Request) => {
        if (req.headers.get("authorization") === "Payment spt_resilient_1") {
          return {
            status: 200 as const,
            withReceipt: (res: Response) => {
              const headers = new Headers(res.headers);
              headers.set("Payment-Receipt", receipt);
              return new Response(res.body, { status: res.status, headers });
            },
          };
        }
        return {
          status: 402 as const,
          challenge: new Response("payment required", {
            status: 402,
            headers: { "WWW-Authenticate": 'Payment method="stripe", intent="charge"' },
          }),
        };
      },
    });

    const marketplaceVerifier = new MarketplaceLicenseVerifier({
      apiKey: config.MCP_MARKETPLACE_API_KEY!,
      verifyUrl: config.MCP_MARKETPLACE_VERIFY_URL!,
      fetchImpl: vi.fn<typeof fetch>(async () =>
        new Response(
          JSON.stringify({ active: true, keyId: "mkt_resilient", tier: "pro", remainingCalls: 5 }),
          { status: 200 }
        )
      ),
    });

    const paymentGate = createHybridPaymentGate({
      config,
      ledger,
      x402Verifier,
      stripeMppVerifier,
      marketplaceVerifier,
      apiKeyStore,
    });
    const server = createPaidMcpHttpServer({ config, registry, snapshotStore, paymentGate });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    cleanups.push(async () => {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
      snapshotStore.close();
    });

    const stderrLines: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrLines.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
      return true;
    });

    try {
      const cases: Array<{ rail: string; headers: Record<string, string>; expectedAmount: number }> = [
        {
          rail: "x402",
          headers: { "PAYMENT-SIGNATURE": Buffer.from(JSON.stringify({ signature: "0x1" })).toString("base64") },
          expectedAmount: 0.03,
        },
        {
          rail: "bearer_api_key",
          headers: { Authorization: `Bearer ${provisioned.rawKey}` },
          expectedAmount: 0.03,
        },
        {
          rail: "stripe_mpp",
          headers: { Authorization: "Payment spt_resilient_1" },
          expectedAmount: 0.5,
        },
        {
          rail: "mcp_marketplace_key",
          headers: { "x-mcp-license-key": "mcp_live_resilient_key_123456" },
          expectedAmount: 0.03,
        },
      ];

      for (const testCase of cases) {
        const res = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...testCase.headers },
          body: toolCallPayload,
        });
        expect(res.status).toBe(200);
        expect(res.headers.get("x-mcp-settlement-id")).toBeTruthy();
        const body = (await res.json()) as { result: { isError?: boolean } };
        expect(body.result.isError).not.toBe(true);
      }

      const ledgerErrors = stderrLines
        .map((line) => JSON.parse(line.trim()) as Record<string, unknown>)
        .filter((entry) => entry["event"] === "settlement_ledger_write_failed");
      expect(ledgerErrors).toHaveLength(4);
      expect(ledgerErrors.map((e) => e["rail"])).toEqual([
        "x402",
        "bearer_api_key",
        "stripe_mpp",
        "mcp_marketplace_key",
      ]);
      for (const [idx, entry] of ledgerErrors.entries()) {
        expect(entry["severity"]).toBe("ERROR");
        expect(entry["amountUsd"]).toBe(cases[idx]!.expectedAmount);
        expect(entry["error"]).toBe("GCS 503 transient outage");
        expect(typeof entry["settlementId"]).toBe("string");
      }
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("never bills any payment rail or ledger when tool precheck throws SnapshotMissError or CurrencyMismatchError, while still rejecting unauth/invalid credentials with 402", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paidmcp-precheck-zero-bill-"));
    const ledgerPath = join(dir, "ledger.jsonl");
    const config = loadConfig({
      NODE_ENV: "production",
      HTTP_MAX_RETRIES: "0",
      ACTIVE_PACKS: "all",
      PUBLIC_BASE_URL: "https://mcp.hgn.industries",
      X402_RECEIVER_ADDRESS: "0x1111111111111111111111111111111111111111",
      X402_FACILITATOR_URL: "https://x402.org/facilitator",
      STRIPE_SECRET_KEY: "sk_test_123",
      STRIPE_PROFILE_ID: "prof_123",
      MPP_SECRET_KEY: "0123456789abcdef0123456789abcdef",
      STRIPE_CHECKOUT_URL: "https://buy.stripe.com/test_paidmcp",
      MCP_MARKETPLACE_API_KEY: "mkt_secret_key",
      MCP_MARKETPLACE_VERIFY_URL: "https://marketplace.example/verify",
      API_KEY_STORE_MODE: "firestore",
      GCP_PROJECT_ID: "test-proj",
      FREE_TRIAL_DAILY_LIMIT: "5",
      FREE_TRIAL_GLOBAL_DAILY_CAP: "500",
      LEDGER_LOCAL_PATH: ledgerPath,
    });
    const ledger = new AppendOnlySettlementLedger({ localPath: ledgerPath });
    const apiKeyStore = new InMemoryApiKeyStore();
    const freeTrialStore = new InMemoryFreeTrialStore();
    const provisioned = await apiKeyStore.provisionFromCheckout({
      eventId: "evt_precheck_1",
      sessionId: "cs_test_precheck_1",
      tier: "credit_pack",
      callsToGrant: 10,
    });
    if (provisioned.status !== "provisioned") {
      throw new Error("Expected provisioned");
    }

    const x402Fetch = vi.fn<typeof fetch>();
    const x402Verifier = new X402FacilitatorVerifier({
      facilitatorUrl: config.X402_FACILITATOR_URL,
      fetchImpl: x402Fetch,
    });

    const stripeChargeSpy = vi.fn();
    const stripeMppVerifier = new StripeMppVerifier({
      secretKey: config.STRIPE_SECRET_KEY!,
      profileId: config.STRIPE_PROFILE_ID!,
      mppSecretKey: config.MPP_SECRET_KEY!,
      browserCheckoutUrl: config.STRIPE_CHECKOUT_URL!,
      chargeFactory: () => async (req: Request) => {
        if (req.headers.get("authorization")?.startsWith("Payment ")) {
          stripeChargeSpy();
          return {
            status: 200 as const,
            withReceipt: (res: Response) => res,
          };
        }
        return {
          status: 402 as const,
          challenge: new Response("payment required", {
            status: 402,
            headers: { "WWW-Authenticate": 'Payment method="stripe", intent="charge"' },
          }),
        };
      },
    });

    const mktFetch = vi.fn<typeof fetch>();
    const marketplaceVerifier = new MarketplaceLicenseVerifier({
      apiKey: config.MCP_MARKETPLACE_API_KEY!,
      verifyUrl: config.MCP_MARKETPLACE_VERIFY_URL!,
      fetchImpl: mktFetch,
    });

    const paymentGate = createHybridPaymentGate({
      config,
      ledger,
      x402Verifier,
      stripeMppVerifier,
      marketplaceVerifier,
      apiKeyStore,
      freeTrialStore,
    });

    cleanups.push(async () => {
      rmSync(dir, { recursive: true, force: true });
    });

    const makeContext = (
      headers: Record<string, string>,
      precheck: () => void = () => {
        throw new SnapshotMissError("uk_tariff_commodities", "0101210000");
      }
    ) => ({
      req: { headers, socket: { remoteAddress: "203.0.113.55" } } as never,
      toolName: "tariff_lookup",
      packId: "tariff" as const,
      priceUsd: 0.03,
      requestSha256: "a".repeat(64),
      snapshotSha256: "b".repeat(64),
      precheck,
    });

    // Unauthenticated call still gets 402 payment_required even when precheck would fail
    const unauthRes = await paymentGate(makeContext({}));
    expect(unauthRes.action).toBe("reject");

    // Invalid bearer API key still gets 402 payment_verification_failed
    const badBearer = await paymentGate(
      makeContext({ authorization: "Bearer pmcp_live_invalid_nonexistent_key_123456" })
    );
    expect(badBearer.action).toBe("reject");

    // Malformed PAYMENT-SIGNATURE header still gets 402 payment_verification_failed
    const badX402 = await paymentGate(makeContext({ "payment-signature": "not-base64-json!" }));
    expect(badX402.action).toBe("reject");

    // All 5 rails with valid credentials return tool_error without billing or hitting upstream facilitators
    const x402Sig = Buffer.from(JSON.stringify({ signature: "0xvalid" })).toString("base64");
    const x402Miss = await paymentGate(makeContext({ "payment-signature": x402Sig }));
    expect(x402Miss).toMatchObject({ action: "tool_error", errorName: "SnapshotMissError" });
    expect(x402Fetch).not.toHaveBeenCalled();

    const stripeMiss = await paymentGate(makeContext({ authorization: "Payment spt_miss_1" }));
    expect(stripeMiss).toMatchObject({ action: "tool_error", errorName: "SnapshotMissError" });
    expect(stripeChargeSpy).not.toHaveBeenCalled();

    const mktMiss = await paymentGate(
      makeContext({ "x-mcp-license-key": "mcp_live_valid_format_key_1234" })
    );
    expect(mktMiss).toMatchObject({ action: "tool_error", errorName: "SnapshotMissError" });
    expect(mktFetch).not.toHaveBeenCalled();

    const bearerCurrencyMiss = await paymentGate(
      makeContext({ authorization: `Bearer ${provisioned.rawKey}` }, () => {
        throw new CurrencyMismatchError("GB", "USD");
      })
    );
    expect(bearerCurrencyMiss).toMatchObject({
      action: "tool_error",
      errorName: "CurrencyMismatchError",
    });

    // Confirm API key balance is STILL 10 by running one valid call (10 -> 9)
    const afterMissPaid = await paymentGate({
      req: { headers: { authorization: `Bearer ${provisioned.rawKey}` } } as never,
      toolName: "tariff_lookup",
      packId: "tariff",
      priceUsd: 0.03,
      requestSha256: "c".repeat(64),
      snapshotSha256: "b".repeat(64),
      precheck: () => undefined,
    });
    expect(afterMissPaid).toMatchObject({
      action: "allow",
      responseHeaders: expect.objectContaining({ "X-Tariffbench-Calls-Remaining": "9" }),
    });

    // Free trial precheck miss does not consume any of the 5 daily IP quota
    const trialMiss = await paymentGate(
      makeContext({ authorization: "Bearer tariffbench_trial" })
    );
    expect(trialMiss).toMatchObject({ action: "tool_error", errorName: "SnapshotMissError" });
    const trialOk = await paymentGate({
      req: {
        headers: { authorization: "Bearer tariffbench_trial" },
        socket: { remoteAddress: "203.0.113.55" },
      } as never,
      toolName: "tariff_lookup",
      packId: "tariff",
      priceUsd: 0.03,
      requestSha256: "d".repeat(64),
      snapshotSha256: "b".repeat(64),
      precheck: () => undefined,
    });
    expect(trialOk).toMatchObject({
      action: "allow",
      responseHeaders: expect.objectContaining({ "X-Tariffbench-Trial-Remaining": "4" }),
    });

    // Ledger only recorded the 1 real paid Bearer call (none of the precheck misses)
    const ledgerLines = readFileSync(ledgerPath, "utf8").trim().split("\n");
    expect(ledgerLines).toHaveLength(1);
  });
});
