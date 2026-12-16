import { Store } from "mppx/server";
import { describe, expect, it, vi } from "vitest";
import { createFirestoreMppxStore } from "../../src/payments/mppx_firestore_store.js";
import {
  STRIPE_CLIENT_TIMEOUT_MS,
  STRIPE_MPP_MIN_AMOUNT_USD,
  StripeMppVerifier,
  createZeroRetryStripeClient,
  effectiveStripeMppAmountUsd,
  type MppxChargeFactory,
} from "../../src/payments/stripe_mpp_verifier.js";

describe("StripeMppVerifier", () => {
  it("generates genuine mppx WWW-Authenticate challenge with maxNetworkRetries=0 and browser redirect URL", async () => {
    const verifier = new StripeMppVerifier({
      secretKey: "sk_test_00000000000000000000",
      profileId: "prof_test_123",
      mppSecretKey: "0123456789abcdef0123456789abcdef",
      browserCheckoutUrl: "https://buy.stripe.com/test_paidmcp",
    });

    expect(verifier.maxNetworkRetries).toBe(0);
    expect(verifier.isBrowserHtmlRequest("text/html,application/xhtml+xml")).toBe(true);
    expect(verifier.isBrowserHtmlRequest("application/json")).toBe(false);
    expect(verifier.getBrowserCheckoutRedirectUrl("tariff_lookup")).toBe(
      "https://buy.stripe.com/test_paidmcp?source=mcp_browser&tool=tariff_lookup"
    );

    const challenge = await verifier.buildChallengeHeader({
      amountUsd: 0.03,
      toolName: "tariff_lookup",
      requestUrl: "https://api.paidmcp.dev/mcp",
    });
    expect(challenge.wwwAuthenticate).toContain("Payment ");
    expect(challenge.wwwAuthenticate).toContain('method="stripe"');
    expect(challenge.challenge.profileId).toBe("prof_test_123");
    expect(challenge.challenge.amountUsd).toBe(STRIPE_MPP_MIN_AMOUNT_USD);
  });

  it("enforces Stripe's $0.50 USD minimum floor consistently across challenge and SPT verification while preserving amounts >= $0.50", async () => {
    expect(STRIPE_MPP_MIN_AMOUNT_USD).toBe(0.5);
    expect(effectiveStripeMppAmountUsd(0.03)).toBe(0.5);
    expect(effectiveStripeMppAmountUsd(0.07)).toBe(0.5);
    expect(effectiveStripeMppAmountUsd(0.5)).toBe(0.5);
    expect(effectiveStripeMppAmountUsd(1.25)).toBe(1.25);

    const seenAmounts: string[] = [];
    const seenDescriptions: string[] = [];
    const spyFactory: MppxChargeFactory = (params) => {
      seenAmounts.push(params.amount);
      seenDescriptions.push(params.description);
      return async (req: Request) => {
        if (req.headers.get("authorization") === "Payment spt_ok") {
          const receipt = Buffer.from(JSON.stringify({ reference: "pi_min_floor_1" })).toString("base64url");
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
          challenge: new Response("402", {
            status: 402,
            headers: { "WWW-Authenticate": 'Payment method="stripe"' },
          }),
        };
      };
    };

    const verifier = new StripeMppVerifier({
      secretKey: "sk_test_123",
      profileId: "prof_test_123",
      mppSecretKey: "0123456789abcdef0123456789abcdef",
      browserCheckoutUrl: "https://buy.stripe.com/test_paidmcp",
      chargeFactory: spyFactory,
    });

    const lowChallenge = await verifier.buildChallengeHeader({
      amountUsd: 0.03,
      toolName: "tariff_lookup",
      requestUrl: "https://api.paidmcp.dev/mcp",
    });
    expect(lowChallenge.challenge.amountUsd).toBe(0.5);

    const lowVerify = await verifier.verifySharedPaymentToken("Payment spt_ok", {
      amountUsd: 0.03,
      toolName: "tariff_lookup",
      requestUrl: "https://api.paidmcp.dev/mcp",
    });
    expect(lowVerify.outcome.ok).toBe(true);

    const highChallenge = await verifier.buildChallengeHeader({
      amountUsd: 1.25,
      toolName: "bulk_compliance_batch",
      requestUrl: "https://api.paidmcp.dev/mcp",
    });
    expect(highChallenge.challenge.amountUsd).toBe(1.25);

    expect(seenAmounts).toEqual(["0.50", "0.50", "1.25"]);
    expect(seenDescriptions).toEqual([
      "Tariffbench MCP tariff_lookup",
      "Tariffbench MCP tariff_lookup",
      "Tariffbench MCP bulk_compliance_batch",
    ]);
  });

  it("verifies valid Shared Payment Token via mppx handler and emits Payment-Receipt settlement ID", async () => {
    const receiptPayload = Buffer.from(
      JSON.stringify({ status: "success", reference: "pi_3QTestSettlement123" })
    ).toString("base64url");

    const mockFactory: MppxChargeFactory = vi.fn(() => async (req: Request) => {
      if (req.headers.get("authorization") === "Payment spt_valid_token") {
        return {
          status: 200 as const,
          withReceipt: (res: Response) => {
            const headers = new Headers(res.headers);
            headers.set("Payment-Receipt", receiptPayload);
            return new Response(res.body, { status: res.status, headers });
          },
        };
      }
      return {
        status: 402 as const,
        challenge: new Response("invalid spt", {
          status: 402,
          headers: { "WWW-Authenticate": 'Payment method="stripe"' },
        }),
      };
    });

    const verifier = new StripeMppVerifier({
      secretKey: "sk_test_123",
      profileId: "prof_test_123",
      mppSecretKey: "0123456789abcdef0123456789abcdef",
      browserCheckoutUrl: "https://buy.stripe.com/test_paidmcp",
      chargeFactory: mockFactory,
    });

    const badScheme = await verifier.verifySharedPaymentToken("Bearer wrong", {
      amountUsd: 0.03,
      toolName: "tariff_lookup",
      requestUrl: "https://api.paidmcp.dev/mcp",
    });
    expect(badScheme.outcome.ok).toBe(false);

    const invalidToken = await verifier.verifySharedPaymentToken("Payment spt_expired", {
      amountUsd: 0.03,
      toolName: "tariff_lookup",
      requestUrl: "https://api.paidmcp.dev/mcp",
    });
    expect(invalidToken.outcome).toEqual({
      ok: false,
      rail: "stripe_mpp",
      reason: "Stripe MPP payment verification failed",
    });

    const valid = await verifier.verifySharedPaymentToken("Payment spt_valid_token", {
      amountUsd: 0.03,
      toolName: "tariff_lookup",
      requestUrl: "https://api.paidmcp.dev/mcp",
    });
    expect(valid.outcome).toEqual({
      ok: true,
      rail: "stripe_mpp",
      settlementId: "pi_3QTestSettlement123",
    });
    expect(valid.paymentReceiptHeader).toBe(receiptPayload);

    // Covers plain non-JSON receipt fallback & no-toolName checkout URL
    expect(verifier.getBrowserCheckoutRedirectUrl()).toBe(
      "https://buy.stripe.com/test_paidmcp?source=mcp_browser"
    );
    const plainReceiptFactory: MppxChargeFactory = () => async () => ({
      status: 200 as const,
      withReceipt: (res: Response) => {
        const headers = new Headers(res.headers);
        headers.set("Payment-Receipt", "plain-receipt-ref-xyz");
        return new Response(res.body, { status: res.status, headers });
      },
    });
    const plainVerifier = new StripeMppVerifier({
      secretKey: "sk_test_123",
      profileId: "prof_test_123",
      mppSecretKey: "0123456789abcdef0123456789abcdef",
      browserCheckoutUrl: "https://buy.stripe.com/test_paidmcp",
      chargeFactory: plainReceiptFactory,
    });
    const plainRes = await plainVerifier.verifySharedPaymentToken("Payment spt_plain", {
      amountUsd: 0.03,
      toolName: "tariff_lookup",
      requestUrl: "https://api.paidmcp.dev/mcp",
    });
    expect(plainRes.outcome).toEqual({
      ok: true,
      rail: "stripe_mpp",
      settlementId: "mpp_plain-receipt-ref-xyz",
    });
  });

  it("never reflects raw Stripe SDK error details into VerificationOutcome.reason, sets 5s Stripe timeout, and propagates AbortSignal", async () => {
    const stripeClient = createZeroRetryStripeClient("sk_test_00000000000000000000");
    expect(STRIPE_CLIENT_TIMEOUT_MS).toBe(5_000);
    expect(stripeClient.getApiField("timeout")).toBe(5_000);
    expect(stripeClient.getMaxNetworkRetries()).toBe(0);

    let capturedSignal: AbortSignal | undefined;
    const leakyFactory: MppxChargeFactory = () => async (req: Request) => {
      capturedSignal = req.signal;
      return {
        status: 402 as const,
        challenge: new Response(
          "Stripe PaymentIntent failed: No such payment_method pm_secret_account_diag_999",
          {
            status: 402,
            headers: { "WWW-Authenticate": 'Payment method="stripe"' },
          }
        ),
      };
    };

    const verifier = new StripeMppVerifier({
      secretKey: "sk_test_123",
      profileId: "prof_test_123",
      mppSecretKey: "0123456789abcdef0123456789abcdef",
      browserCheckoutUrl: "https://buy.stripe.com/test_paidmcp",
      chargeFactory: leakyFactory,
    });

    const controller = new AbortController();
    const res = await verifier.verifySharedPaymentToken("Payment spt_bad", {
      amountUsd: 0.03,
      toolName: "tariff_lookup",
      requestUrl: "https://api.paidmcp.dev/mcp",
      signal: controller.signal,
    });

    expect(res.outcome).toEqual({
      ok: false,
      rail: "stripe_mpp",
      reason: "Stripe MPP payment verification failed",
    });
    if (!res.outcome.ok) {
      expect(res.outcome.reason).not.toContain("pm_secret_account_diag_999");
      expect(res.outcome.reason).not.toContain("PaymentIntent");
    }
    expect(capturedSignal).toBeDefined();

    const preAborted = new AbortController();
    preAborted.abort(new Error("client_gone"));
    await expect(
      verifier.verifySharedPaymentToken("Payment spt_bad", {
        amountUsd: 0.03,
        toolName: "tariff_lookup",
        requestUrl: "https://api.paidmcp.dev/mcp",
        signal: preAborted.signal,
      })
    ).rejects.toThrow(/client_gone/);
  });

  it("composes Tempo ($0.05 / 50000 units) and Stripe SPT ($0.50 floor) offers when tempoDepositAddress is configured", async () => {
    const tempoAddress = "0x2222222222222222222222222222222222222222";
    const verifier = new StripeMppVerifier({
      secretKey: "sk_test_00000000000000000000",
      profileId: "prof_tempo_123",
      mppSecretKey: "0123456789abcdef0123456789abcdef",
      browserCheckoutUrl: "https://buy.stripe.com/test_paidmcp",
      tempoDepositAddress: tempoAddress,
    });

    const result = await verifier.buildChallengeHeader({
      amountUsd: 0.05,
      toolName: "sanctions_screen_entity",
      requestUrl: "https://api.paidmcp.dev/mcp",
    });

    expect(result.wwwAuthenticate).toContain('method="tempo"');
    expect(result.wwwAuthenticate).toContain('method="stripe"');

    // Decode every base64url request blob inside the composed WWW-Authenticate header
    const decodedRequests = Array.from(
      result.wwwAuthenticate.matchAll(/method="([^"]+)"[^,]*,\s*intent="charge",\s*request="([^"]+)"/g)
    ).map((match) => ({
      method: match[1]!,
      request: JSON.parse(Buffer.from(match[2]!, "base64url").toString("utf8")) as Record<
        string,
        unknown
      >,
    }));
    const tempoOffer = decodedRequests.find((entry) => entry.method === "tempo");
    const stripeOffer = decodedRequests.find((entry) => entry.method === "stripe");
    expect(tempoOffer).toBeDefined();
    expect(tempoOffer?.request["amount"]).toBe("50000");
    expect(String(tempoOffer?.request["recipient"]).toLowerCase()).toBe(tempoAddress.toLowerCase());
    expect(stripeOffer).toBeDefined();
    expect(stripeOffer?.request["amount"]).toBe("50");

    expect(result.challenge).toEqual({
      rail: "stripe_mpp",
      amountUsd: 0.5,
      profileId: "prof_tempo_123",
      browserCheckoutUrl:
        "https://buy.stripe.com/test_paidmcp?source=mcp_browser&tool=sanctions_screen_entity",
      tempoEnabled: true,
      tempoAmountUsd: 0.05,
      tempoDepositAddress: tempoAddress,
    });
  });

  it("records exact Tempo settledAmountUsd ($0.05) vs Stripe SPT card floor ($0.50) based on receipt method", async () => {
    const tempoReceipt = Buffer.from(
      JSON.stringify({ method: "tempo", status: "success", reference: "0xtempo_tx_abc" })
    ).toString("base64url");
    const stripeReceipt = Buffer.from(
      JSON.stringify({ method: "stripe", status: "success", reference: "pi_card_xyz" })
    ).toString("base64url");

    const factory: MppxChargeFactory = () => async (req: Request) => {
      const auth = req.headers.get("authorization");
      const receipt = auth === "Payment tempo_ok" ? tempoReceipt : stripeReceipt;
      return {
        status: 200 as const,
        withReceipt: (res: Response) => {
          const headers = new Headers(res.headers);
          headers.set("Payment-Receipt", receipt);
          return new Response(res.body, { status: res.status, headers });
        },
      };
    };

    const verifier = new StripeMppVerifier({
      secretKey: "sk_test_123",
      profileId: "prof_tempo_123",
      mppSecretKey: "0123456789abcdef0123456789abcdef",
      browserCheckoutUrl: "https://buy.stripe.com/test_paidmcp",
      tempoDepositAddress: "0x2222222222222222222222222222222222222222",
      chargeFactory: factory,
    });

    const tempoRes = await verifier.verifySharedPaymentToken("Payment tempo_ok", {
      amountUsd: 0.05,
      toolName: "sanctions_screen_entity",
      requestUrl: "https://api.paidmcp.dev/mcp",
    });
    expect(tempoRes.outcome).toEqual({
      ok: true,
      rail: "stripe_mpp",
      settlementId: "0xtempo_tx_abc",
    });
    expect(tempoRes.settledAmountUsd).toBe(0.05);

    const cardRes = await verifier.verifySharedPaymentToken("Payment stripe_ok", {
      amountUsd: 0.05,
      toolName: "sanctions_screen_entity",
      requestUrl: "https://api.paidmcp.dev/mcp",
    });
    expect(cardRes.outcome).toEqual({
      ok: true,
      rail: "stripe_mpp",
      settlementId: "pi_card_xyz",
    });
    expect(cardRes.settledAmountUsd).toBe(0.5);
  });
});

describe("createFirestoreMppxStore", () => {
  it("supports get, put, delete, BigInt round-trip, and atomic update/tryClaim via Firestore runTransaction", async () => {
    const docs = new Map<string, Record<string, unknown>>();
    const makeDocRef = (id: string) => ({
      id,
      get: async () => {
        const val = docs.get(id);
        return {
          exists: val !== undefined,
          data: () => (val ? structuredClone(val) : undefined),
          get: (field: string) => val?.[field],
        };
      },
      set: async (data: Record<string, unknown>) => {
        docs.set(id, structuredClone(data));
      },
      delete: async () => {
        docs.delete(id);
      },
    });
    const fakeFirestore = {
      collection: (_name: string) => ({
        doc: (id: string) => makeDocRef(id),
      }),
      runTransaction: async <T>(
        fn: (tx: {
          get: (ref: ReturnType<typeof makeDocRef>) => Promise<unknown>;
          set: (ref: ReturnType<typeof makeDocRef>, data: Record<string, unknown>) => void;
          delete: (ref: ReturnType<typeof makeDocRef>) => void;
        }) => Promise<T>
      ): Promise<T> => {
        const tx = {
          get: (ref: ReturnType<typeof makeDocRef>) => ref.get(),
          set: (ref: ReturnType<typeof makeDocRef>, data: Record<string, unknown>) => {
            docs.set(ref.id, structuredClone(data));
          },
          delete: (ref: ReturnType<typeof makeDocRef>) => {
            docs.delete(ref.id);
          },
        };
        return fn(tx);
      },
    };

    const store = createFirestoreMppxStore(fakeFirestore as never, "mppx_store_test");

    // Keys with slashes/colons are hashed cleanly and values with BigInt round-trip
    const complexKey = "mppx:charge:tempo/0xabc/123";
    expect(await store.get(complexKey)).toBeNull();
    await store.put(complexKey, { totalFee: 12345678901234567890n, count: 2 });
    expect(await store.get(complexKey)).toEqual({ totalFee: 12345678901234567890n, count: 2 });

    // Atomic update supports set, noop, and delete
    const nextVal = await store.update(complexKey, (cur) => {
      const prev = cur as { totalFee: bigint; count: number } | null;
      const updated = { totalFee: (prev?.totalFee ?? 0n) + 1n, count: (prev?.count ?? 0) + 1 };
      return { op: "set", value: updated, result: updated.count };
    });
    expect(nextVal).toBe(3);
    expect(await store.get(complexKey)).toEqual({ totalFee: 12345678901234567891n, count: 3 });

    // Replay protection via Store.tryClaim + Store.releaseClaim works atomically
    const replayKey = "mppx:charge:replay:0xhash1";
    const expires = Date.now() + 60_000;
    expect(await Store.tryClaim(store, replayKey, expires, "owner-1")).toBe(true);
    expect(await Store.tryClaim(store, replayKey, expires, "owner-2")).toBe(false);
    await Store.releaseClaim(store, replayKey, "owner-1");
    expect(await Store.tryClaim(store, replayKey, expires, "owner-2")).toBe(true);

    await store.delete(complexKey);
    expect(await store.get(complexKey)).toBeNull();
  });

  it("blocks cross-instance card-only SPT replay atomically via shared createFirestoreMppxStore and releases failed claims", async () => {
    const docs = new Map<string, Record<string, unknown>>();
    const makeDocRef = (id: string) => ({
      id,
      get: async () => {
        const val = docs.get(id);
        return {
          exists: val !== undefined,
          data: () => (val ? structuredClone(val) : undefined),
          get: (field: string) => val?.[field],
        };
      },
      set: async (data: Record<string, unknown>) => {
        docs.set(id, structuredClone(data));
      },
      delete: async () => {
        docs.delete(id);
      },
    });
    const fakeFirestore = {
      collection: () => ({ doc: (id: string) => makeDocRef(id) }),
      runTransaction: async <T>(
        fn: (tx: {
          get: (ref: ReturnType<typeof makeDocRef>) => Promise<unknown>;
          set: (ref: ReturnType<typeof makeDocRef>, data: Record<string, unknown>) => void;
          delete: (ref: ReturnType<typeof makeDocRef>) => void;
        }) => Promise<T>
      ): Promise<T> => {
        const tx = {
          get: (ref: ReturnType<typeof makeDocRef>) => ref.get(),
          set: (ref: ReturnType<typeof makeDocRef>, data: Record<string, unknown>) => {
            docs.set(ref.id, structuredClone(data));
          },
          delete: (ref: ReturnType<typeof makeDocRef>) => {
            docs.delete(ref.id);
          },
        };
        return fn(tx);
      },
    };

    const sharedStore = createFirestoreMppxStore(fakeFirestore as never, "mppx_card_replay_test");
    const chargeCalls: string[] = [];
    const makeVerifier = (shouldSucceed: boolean) =>
      new StripeMppVerifier({
        secretKey: "sk_test_123",
        profileId: "prof_card_123",
        mppSecretKey: "0123456789abcdef0123456789abcdef",
        browserCheckoutUrl: "https://buy.stripe.com/test_paidmcp",
        mppxStore: sharedStore,
        chargeFactory: () => async () => {
          chargeCalls.push(shouldSucceed ? "ok" : "fail");
          if (!shouldSucceed) {
            return {
              status: 402 as const,
              challenge: new Response("declined", { status: 402 }),
            };
          }
          const receipt = Buffer.from(
            JSON.stringify({ method: "stripe", status: "success", reference: "pi_card_cross_1" })
          ).toString("base64url");
          return {
            status: 200 as const,
            withReceipt: (res: Response) => {
              const headers = new Headers(res.headers);
              headers.set("Payment-Receipt", receipt);
              return new Response(res.body, { status: res.status, headers });
            },
          };
        },
      });

    const instanceA = makeVerifier(true);
    const instanceB = makeVerifier(true);

    const first = await instanceA.verifySharedPaymentToken("Payment spt_cross_instance_1", {
      amountUsd: 0.75,
      toolName: "tariff_lookup_batch",
      requestUrl: "https://mcp.hgn.industries/mcp",
    });
    expect(first.outcome).toEqual({
      ok: true,
      rail: "stripe_mpp",
      settlementId: "pi_card_cross_1",
    });

    // Replaying exact same credential against instance B is rejected BEFORE calling charge handler again
    const replayed = await instanceB.verifySharedPaymentToken("Payment spt_cross_instance_1", {
      amountUsd: 0.75,
      toolName: "tariff_lookup_batch",
      requestUrl: "https://mcp.hgn.industries/mcp",
    });
    expect(replayed.outcome.ok).toBe(false);
    expect(chargeCalls).toEqual(["ok"]);

    // Non-200 failure releases the in-flight lock so a retry with the token isn't permanently locked
    const failingVerifier = makeVerifier(false);
    const failFirst = await failingVerifier.verifySharedPaymentToken("Payment spt_retry_after_402", {
      amountUsd: 0.75,
      toolName: "tariff_lookup_batch",
      requestUrl: "https://mcp.hgn.industries/mcp",
    });
    expect(failFirst.outcome.ok).toBe(false);

    const succeedRetry = await instanceB.verifySharedPaymentToken("Payment spt_retry_after_402", {
      amountUsd: 0.75,
      toolName: "tariff_lookup_batch",
      requestUrl: "https://mcp.hgn.industries/mcp",
    });
    expect(succeedRetry.outcome.ok).toBe(true);
  });
});
