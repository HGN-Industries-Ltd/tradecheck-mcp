import { describe, expect, it, vi } from "vitest";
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
    const spyFactory: MppxChargeFactory = (params) => {
      seenAmounts.push(params.amount);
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
});
