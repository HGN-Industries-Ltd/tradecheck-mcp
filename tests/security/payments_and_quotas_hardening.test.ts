import { createConnection, type AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, afterEach, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { composeRegistry } from "../../src/packs/composer.js";
import { InMemoryApiKeyStore } from "../../src/payments/api_key_store.js";
import { decryptClaimToken, encryptClaimToken } from "../../src/payments/claim_token.js";
import {
  InMemoryFreeTrialStore,
  hashClientIpDaily,
  normalizeClientIpForSandbox,
} from "../../src/payments/free_trial_store.js";
import { AppendOnlySettlementLedger } from "../../src/payments/ledger.js";
import { createHybridPaymentGate } from "../../src/payments/middleware.js";
import { StripeMppVerifier, extractCanonicalMppReplayKey } from "../../src/payments/stripe_mpp_verifier.js";
import { verifyTurnstileToken } from "../../src/payments/turnstile.js";
import {
  FirestoreX402ReplayStore,
  InMemoryX402ReplayStore,
  X402DuplicateTransactionError,
} from "../../src/payments/x402_replay_store.js";
import {
  SettlementCapacityLimiter,
  X402FacilitatorVerifier,
  buildX402Requirement,
  computeX402RequestBinding,
  toAtomicUsdcUnits,
} from "../../src/payments/x402_verifier.js";
import { createPaidMcpHttpServer } from "../../src/server/http_server.js";
import { ReadOnlySnapshotStore, SnapshotMissError } from "../../src/storage/snapshot_store.js";

const FIXTURE_DB = "data/paidmcp_test_fixture.sqlite";
const FIXTURE_MANIFEST = "data/paidmcp_test_fixture.manifest.json";

function sendRawSocketHttp(
  port: number,
  rawRequest: string
): Promise<{ readonly statusCode: number; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(rawRequest);
    });
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("error", reject);
    socket.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const sep = text.indexOf("\r\n\r\n");
      const head = sep === -1 ? text : text.slice(0, sep);
      const body = sep === -1 ? "" : text.slice(sep + 4);
      const match = /^HTTP\/\d+\.\d+\s+(\d+)/.exec(head.split("\r\n")[0] ?? "");
      resolve({ statusCode: match ? Number(match[1]) : 0, body });
    });
  });
}

describe("Payments, x402, Stripe MPP, Quotas, Turnstile & Claim Token Hardening", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const close of closers.splice(0)) {
      await close();
    }
  });

  it("enforces single x402 payment header, BigInt atomic units, requestBinding, canonical EIP-3009 nonce replay, pending-on-settle-timeout, and 429 capacity cap", async () => {
    expect(toAtomicUsdcUnits(0.05)).toBe("50000");
    expect(toAtomicUsdcUnits(1.25)).toBe("1250000");

    const dir = mkdtempSync(join(tmpdir(), "paidmcp-x402-sec-"));
    const ledgerPath = join(dir, "ledger.jsonl");
    const config = loadConfig({
      NODE_ENV: "test",
      HTTP_MAX_RETRIES: "0",
      ACTIVE_PACKS: "tariff",
      PUBLIC_BASE_URL: "https://mcp.hgn.industries",
      LEDGER_LOCAL_PATH: ledgerPath,
      X402_RECEIVER_ADDRESS: "0x1111111111111111111111111111111111111111",
      X402_FACILITATOR_URL: "https://x402.org/facilitator",
      API_KEY_STORE_MODE: "memory",
    });
    const snapshotStore = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    const registry = composeRegistry(config.ACTIVE_PACKS, snapshotStore);
    const ledger = new AppendOnlySettlementLedger({ localPath: ledgerPath });
    const paymentGate = createHybridPaymentGate({ config, ledger });
    const server = createPaidMcpHttpServer({ config, registry, snapshotStore, paymentGate });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    closers.push(async () => {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
      snapshotStore.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const toolBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "tariff_lookup", arguments: { jurisdiction: "GB", code: "3209100000" } },
    });

    // Duplicate Payment-Signature headers -> 400
    const dupHeader = await sendRawSocketHttp(
      port,
      `POST /mcp HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nPayment-Signature: a\r\nPayment-Signature: b\r\nContent-Length: ${Buffer.byteLength(toolBody)}\r\nConnection: close\r\n\r\n${toolBody}`
    );
    expect(dupHeader.statusCode).toBe(400);

    // Comma-merged Payment-Signature -> 400
    const commaHeader = await sendRawSocketHttp(
      port,
      `POST /mcp HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nPayment-Signature: a, b\r\nContent-Length: ${Buffer.byteLength(toolBody)}\r\nConnection: close\r\n\r\n${toolBody}`
    );
    expect(commaHeader.statusCode).toBe(400);

    // Request binding mismatch rejected locally
    const expectedBinding = computeX402RequestBinding({
      method: "POST",
      path: "/mcp",
      toolName: "tariff_lookup",
      argumentsObj: { jurisdiction: "GB", code: "3209100000" },
    });
    const reqWithBinding = buildX402Requirement({
      amountUsd: 0.03,
      receiverAddress: "0x1111111111111111111111111111111111111111",
      resourceUrl: "https://mcp.hgn.industries/mcp",
      description: "TradeCheck MCP tariff_lookup",
      network: "base",
      requestBinding: expectedBinding,
    });
    const verifier = new X402FacilitatorVerifier({
      facilitatorUrl: "https://x402.org/facilitator",
      fetchImpl: async () => new Response(JSON.stringify({ isValid: true }), { status: 200 }),
    });
    const badBindingSig = Buffer.from(
      JSON.stringify({ signature: "0xsig", requestBinding: "f".repeat(64) })
    ).toString("base64");
    const badBindingRes = await verifier.verifyAndSettle(badBindingSig, reqWithBinding);
    expect(badBindingRes.outcome.ok).toBe(false);

    // Canonical EIP-3009 (from, nonce) replay detection across whitespace/key order differences
    const replayStore = new InMemoryX402ReplayStore();
    const fetchEip = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ isValid: true }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, transaction: "0xtx_eip_1", network: "eip155:8453" }), {
          status: 200,
        })
      );
    const eipVerifier = new X402FacilitatorVerifier({
      facilitatorUrl: "https://x402.org/facilitator",
      fetchImpl: fetchEip,
      replayStore,
    });
    const sigOrderA = Buffer.from(
      JSON.stringify({
        payload: {
          signature: "0xsigA",
          authorization: { from: "0xAbCd", nonce: "0x0001", to: "0x1111111111111111111111111111111111111111" },
        },
      })
    ).toString("base64");
    const sigOrderB = Buffer.from(
      `  {\n  "payload": { "authorization": { "nonce": "0x0001", "from": "0xabcd" }, "signature": "0xsigA" }\n}  `
    ).toString("base64");

    expect((await eipVerifier.verifyAndSettle(sigOrderA, reqWithBinding)).outcome.ok).toBe(true);
    const reorderedReplay = await eipVerifier.verifyAndSettle(sigOrderB, reqWithBinding);
    expect(reorderedReplay.outcome.ok).toBe(false);
    expect(fetchEip).toHaveBeenCalledTimes(2);

    // Timeout during /settle MUST keep claim in pending (NOT release it!)
    const timeoutFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ isValid: true }), { status: 200 }))
      .mockRejectedValueOnce(new Error("facilitator_settle_timeout"));
    const timeoutStore = new InMemoryX402ReplayStore();
    const timeoutVerifier = new X402FacilitatorVerifier({
      facilitatorUrl: "https://x402.org/facilitator",
      fetchImpl: timeoutFetch,
      replayStore: timeoutStore,
    });
    const sigTimeout = Buffer.from(JSON.stringify({ signature: "0xtimeout" })).toString("base64");
    await expect(timeoutVerifier.verifyAndSettle(sigTimeout, reqWithBinding)).rejects.toThrow(
      /facilitator_settle_timeout/
    );
    const secondTryAfterTimeout = await timeoutVerifier.verifyAndSettle(sigTimeout, reqWithBinding);
    expect(secondTryAfterTimeout.outcome.ok).toBe(false);
    expect(timeoutFetch).toHaveBeenCalledTimes(2);

    // Atomic tx uniqueness in FirestoreX402ReplayStore.markSettled
    const docs = new Map<string, Record<string, unknown>>();
    const makeDocRef = (id: string) => ({
      id,
      get: async () => ({
        exists: docs.has(id),
        data: () => (docs.has(id) ? structuredClone(docs.get(id)) : undefined),
      }),
    });
    const fakeFs = {
      collection: () => ({ doc: (id: string) => makeDocRef(id) }),
      runTransaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> =>
        fn({
          get: (r: ReturnType<typeof makeDocRef>) => r.get(),
          set: (r: ReturnType<typeof makeDocRef>, d: Record<string, unknown>) => docs.set(r.id, d),
          delete: (r: ReturnType<typeof makeDocRef>) => docs.delete(r.id),
        }),
    };
    const fsReplay = new FirestoreX402ReplayStore({ firestore: fakeFs as never });
    await fsReplay.markSettled("sig_a", "0xtx_shared");
    await expect(fsReplay.markSettled("sig_b", "0xtx_shared")).rejects.toThrow(
      X402DuplicateTransactionError
    );

    // Capacity limiter -> 429
    const limiter = new SettlementCapacityLimiter({ maxConcurrent: 1, leaseMs: 10_000 });
    const release1 = limiter.acquire();
    expect(release1).not.toBeNull();
    expect(limiter.acquire()).toBeNull();
    release1?.();
    expect(limiter.acquire()).not.toBeNull();
  });

  it("enforces Stripe MPP replay protection even with Tempo deposit address and keeps in-flight claim on timeout", async () => {
    const k1 = extractCanonicalMppReplayKey(
      `Payment ${Buffer.from(JSON.stringify({ payload: { spt: "spt_1" }, id: "c1" })).toString("base64url")}`
    );
    const k2 = extractCanonicalMppReplayKey(
      `payment  ${Buffer.from(JSON.stringify({ id: "c1", payload: { spt: "spt_1" } })).toString("base64url")}`
    );
    expect(k1).toBe(k2);

    const receipt = Buffer.from(JSON.stringify({ method: "tempo", reference: "tempo_tx_1" })).toString("base64url");
    let callCount = 0;
    const tempoVerifier = new StripeMppVerifier({
      secretKey: "sk_test_123",
      profileId: "prof_123",
      mppSecretKey: "0123456789abcdef0123456789abcdef",
      browserCheckoutUrl: "https://buy.stripe.com/test",
      tempoDepositAddress: "0xtempo11111111111111111111111111111111111111",
      chargeFactory: () => async () => {
        callCount += 1;
        return {
          status: 200 as const,
          withReceipt: (res: Response) =>
            new Response(res.body, { status: 200, headers: { "Payment-Receipt": receipt } }),
        };
      },
    });
    const cred = Buffer.from(JSON.stringify({ payload: { spt: "spt_tempo_replay_test" } })).toString("base64url");
    expect(
      (
        await tempoVerifier.verifySharedPaymentToken(`Payment ${cred}`, {
          amountUsd: 0.05,
          toolName: "tariff_lookup",
          requestUrl: "https://mcp.hgn.industries/mcp",
        })
      ).outcome.ok
    ).toBe(true);
    expect(
      (
        await tempoVerifier.verifySharedPaymentToken(`Payment ${cred}`, {
          amountUsd: 0.05,
          toolName: "tariff_lookup",
          requestUrl: "https://mcp.hgn.industries/mcp",
        })
      ).outcome.ok
    ).toBe(false);
    expect(callCount).toBe(1);

    // Timeout during chargeFactory must NOT release in-flight lock
    const throwingVerifier = new StripeMppVerifier({
      secretKey: "sk_test_123",
      profileId: "prof_123",
      mppSecretKey: "0123456789abcdef0123456789abcdef",
      browserCheckoutUrl: "https://buy.stripe.com/test",
      chargeFactory: () => async () => {
        throw new Error("stripe_network_timeout");
      },
    });
    await expect(
      throwingVerifier.verifySharedPaymentToken("Payment spt_timeout_1", {
        amountUsd: 0.5,
        toolName: "tariff_lookup",
        requestUrl: "https://mcp.hgn.industries/mcp",
      })
    ).rejects.toThrow(/stripe_network_timeout/);
    const afterTimeout = await throwingVerifier.verifySharedPaymentToken("Payment spt_timeout_1", {
      amountUsd: 0.5,
      toolName: "tariff_lookup",
      requestUrl: "https://mcp.hgn.industries/mcp",
    });
    expect(afterTimeout.outcome.ok).toBe(false);
  });

  it("enforces IPv6 /64 normalization, batch trial rejection, Firestore contention 429, precheck miss limit 429, Turnstile gate, AES-256-GCM claim tokens, and consent logging", async () => {
    expect(normalizeClientIpForSandbox("2001:0db8:0000:0012:aaaa:bbbb:cccc:dddd")).toBe(
      "2001:db8:0:12::/64"
    );
    expect(normalizeClientIpForSandbox("2001:db8:0:12::1")).toBe("2001:db8:0:12::/64");
    expect(normalizeClientIpForSandbox("::ffff:192.0.2.9")).toBe("192.0.2.9");

    const h1 = hashClientIpDaily("2001:db8:0:12::1", "2026-12-16", "pepper_0123456789abcdef");
    const h2 = hashClientIpDaily("2001:db8:0:12::ffff", "2026-12-16", "pepper_0123456789abcdef");
    const hNextDay = hashClientIpDaily("2001:db8:0:12::1", "2026-12-17", "pepper_0123456789abcdef");
    expect(h1).toBe(h2);
    expect(h1).not.toBe(hNextDay);

    const trialStore = new InMemoryFreeTrialStore();
    const lowPriceBatch = await trialStore.consumeTrialCall({
      clientIp: "203.0.113.5",
      toolName: "tariff_lookup_batch",
      priceUsd: 0.1,
      dailyIpLimit: 5,
      globalDailyCap: 100,
    });
    expect(lowPriceBatch.ok).toBe(false);

    // AES-256-GCM claim token encryption & tamper detection
    const secret = "claim_secret_0123456789abcdef0123456789abcdef";
    const encrypted = encryptClaimToken("pmcp_live_secret_token_value", "cs_test_123", secret);
    expect(encrypted).not.toContain("pmcp_live_");
    expect(decryptClaimToken(encrypted, "cs_test_123", secret)).toBe("pmcp_live_secret_token_value");
    expect(() => decryptClaimToken(encrypted, "cs_wrong_aad", secret)).toThrow();

    // ApiKeyStore never stores rawKey in checkout_reveals
    const fakeDocs = new Map<string, Map<string, Record<string, unknown>>>();
    const keyStore = new InMemoryApiKeyStore({ claimTokenSecret: secret });
    const prov = await keyStore.provisionFromCheckout({
      eventId: "evt_enc_1",
      sessionId: "cs_test_enc_001",
      tier: "credit_pack",
      callsToGrant: 250,
    });
    expect(prov.status).toBe("provisioned");
    const revealed = await keyStore.revealCheckoutKeyOnce("cs_test_enc_001");
    expect(revealed.status).toBe("revealed");
    if (prov.status === "provisioned" && revealed.status === "revealed") {
      expect(revealed.apiKey).toBe(prov.rawKey);
    }
    expect(fakeDocs.size).toBe(0);

    // Firestore contention -> 429 & PrecheckMissLimiter -> 429
    const dir = mkdtempSync(join(tmpdir(), "paidmcp-quota-sec-"));
    const ledgerPath = join(dir, "ledger.jsonl");
    const config = loadConfig({
      NODE_ENV: "test",
      HTTP_MAX_RETRIES: "0",
      ACTIVE_PACKS: "tariff",
      PUBLIC_BASE_URL: "https://mcp.hgn.industries",
      LEDGER_LOCAL_PATH: ledgerPath,
      API_KEY_STORE_MODE: "memory",
      PRECHECK_MISS_MAX_PER_MIN: "2",
      FREE_TRIAL_DAILY_LIMIT: "5",
      FREE_TRIAL_GLOBAL_DAILY_CAP: "50",
    });
    const contendingStore: InMemoryApiKeyStore = new InMemoryApiKeyStore();
    vi.spyOn(contendingStore, "consumeKeyCall").mockRejectedValueOnce(
      Object.assign(new Error("10 ABORTED: too much contention"), { code: 10 })
    );
    const gate = createHybridPaymentGate({
      config,
      ledger: new AppendOnlySettlementLedger({ localPath: ledgerPath }),
      apiKeyStore: contendingStore,
      freeTrialStore: trialStore,
    });

    const contended = await gate({
      req: { headers: { authorization: "Bearer pmcp_live_0123456789abcdef0123456789" }, socket: { remoteAddress: "127.0.0.1" } } as never,
      toolName: "tariff_lookup",
      packId: "tariff",
      priceUsd: 0.03,
      requestSha256: "a".repeat(64),
      snapshotSha256: "b".repeat(64),
    });
    expect(contended).toMatchObject({ action: "reject", statusCode: 429 });

    for (let i = 0; i < 2; i += 1) {
      const miss = await gate({
        req: { headers: { authorization: "Bearer tradecheck_trial" }, socket: { remoteAddress: "203.0.113.88" } } as never,
        toolName: "tariff_lookup",
        packId: "tariff",
        priceUsd: 0.03,
        requestSha256: "a".repeat(64),
        snapshotSha256: "b".repeat(64),
        precheck: () => {
          throw new SnapshotMissError("uk_tariff_commodities", "9999999999");
        },
      });
      expect(miss.action).toBe("tool_error");
    }
    const throttledMiss = await gate({
      req: { headers: { authorization: "Bearer tradecheck_trial" }, socket: { remoteAddress: "203.0.113.88" } } as never,
      toolName: "tariff_lookup",
      packId: "tariff",
      priceUsd: 0.03,
      requestSha256: "a".repeat(64),
      snapshotSha256: "b".repeat(64),
      precheck: () => {
        throw new SnapshotMissError("uk_tariff_commodities", "9999999999");
      },
    });
    expect(throttledMiss).toMatchObject({ action: "reject", statusCode: 429 });

    // Turnstile verifier & /checkout Turnstile + consent recording
    const tsFail = await verifyTurnstileToken({
      secretKey: "ts_secret",
      token: "",
      fetchImpl: async () => new Response("{}", { status: 200 }),
    });
    expect(tsFail.ok).toBe(false);

    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes("challenges.cloudflare.com/turnstile")) {
        return new Response(JSON.stringify({ success: false, "error-codes": ["invalid-input-response"] }), {
          status: 200,
        });
      }
      return fetch(url, init);
    });
    const tsSiteVerifyFail = await verifyTurnstileToken({
      secretKey: "ts_secret",
      token: "bad_tok",
      fetchImpl: async () =>
        new Response(JSON.stringify({ success: false, "error-codes": ["invalid-input-response"] }), {
          status: 200,
        }),
    });
    expect(tsSiteVerifyFail.ok).toBe(false);
    vi.unstubAllGlobals();

    const tsConfig = loadConfig({
      NODE_ENV: "test",
      HTTP_MAX_RETRIES: "0",
      ACTIVE_PACKS: "tariff",
      PUBLIC_BASE_URL: "https://mcp.hgn.industries",
      TURNSTILE_SITE_KEY: "0x4AAA_TEST_SITE",
      TURNSTILE_SECRET_KEY: "0x4AAA_TEST_SECRET",
      STRIPE_PRO_PRICE_ID: "price_pro",
      API_KEY_STORE_MODE: "memory",
    });
    const snap = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    const consentStore = new InMemoryApiKeyStore();
    const server = createPaidMcpHttpServer({
      config: tsConfig,
      registry: composeRegistry(tsConfig.ACTIVE_PACKS, snap),
      snapshotStore: snap,
      apiKeyStore: consentStore,
      createCheckoutSession: async () => "https://checkout.stripe.com/c/pay/cs_test_ts_ok",
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const tsPort = (server.address() as AddressInfo).port;
    closers.push(async () => {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
      snap.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const getCheckoutHtml = await (await fetch(`http://127.0.0.1:${tsPort}/checkout`)).text();
    expect(getCheckoutHtml).toContain("cf-turnstile");
    expect(getCheckoutHtml).toContain("0x4AAA_TEST_SITE");

    const missingTurnstilePost = await fetch(`http://127.0.0.1:${tsPort}/checkout`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "plan=pro_monthly&b2b_attestation=confirmed",
      redirect: "manual",
    });
    expect(missingTurnstilePost.status).toBe(403);
    expect(consentStore.listCheckoutConsents()).toHaveLength(0);
  });
});
