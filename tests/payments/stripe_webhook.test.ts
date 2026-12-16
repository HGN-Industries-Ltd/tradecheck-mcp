import Stripe from "stripe";
import { describe, expect, it, vi } from "vitest";
import {
  CREDIT_PACK_INCLUDED_CALLS,
  InMemoryApiKeyStore,
  PRO_MONTHLY_INCLUDED_CALLS,
} from "../../src/payments/api_key_store.js";
import type { WelcomeEmailSender } from "../../src/payments/key_email_sender.js";
import { handleStripeWebhook } from "../../src/payments/stripe_webhook.js";

const WEBHOOK_SECRET = "whsec_test_secret_1234567890abcdef";

function signStripeEvent(eventPayload: Record<string, unknown>, secret = WEBHOOK_SECRET) {
  const payload = JSON.stringify(eventPayload);
  const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret });
  return { rawBody: Buffer.from(payload, "utf8"), signature };
}

describe("handleStripeWebhook", () => {
  it("rejects missing or invalid Stripe-Signature headers with statusCode 400", async () => {
    const store = new InMemoryApiKeyStore();
    const body = Buffer.from(JSON.stringify({ id: "evt_bad", type: "checkout.session.completed" }));

    const missingSig = await handleStripeWebhook(body, undefined, {
      webhookSecret: WEBHOOK_SECRET,
      apiKeyStore: store,
      publicBaseUrl: "https://api.paidmcp.dev",
    });
    expect(missingSig.ok).toBe(false);
    if (!missingSig.ok) {
      expect(missingSig.statusCode).toBe(400);
    }

    const wrongSig = await handleStripeWebhook(body, "t=123,v1=deadbeef", {
      webhookSecret: WEBHOOK_SECRET,
      apiKeyStore: store,
      publicBaseUrl: "https://api.paidmcp.dev",
    });
    expect(wrongSig.ok).toBe(false);
    if (!wrongSig.ok) {
      expect(wrongSig.statusCode).toBe(400);
      expect(wrongSig.error).not.toContain(WEBHOOK_SECRET);
    }
  });

  it("provisions Pro Monthly and Credit Pack keys from checkout.session.completed, ignores unpaid, and handles duplicates", async () => {
    const store = new InMemoryApiKeyStore();
    const sendApiKeyEmail = vi.fn<WelcomeEmailSender["sendApiKeyEmail"]>(async () => undefined);
    const emailSender: WelcomeEmailSender = { sendApiKeyEmail };

    // Unpaid one-off session is ignored
    const unpaid = signStripeEvent({
      id: "evt_unpaid_1",
      object: "event",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_test_unpaid_12345678",
          object: "checkout.session",
          mode: "payment",
          payment_status: "unpaid",
          amount_total: 1000,
          metadata: {},
        },
      },
    });
    const unpaidRes = await handleStripeWebhook(unpaid.rawBody, unpaid.signature, {
      webhookSecret: WEBHOOK_SECRET,
      apiKeyStore: store,
      emailSender,
      publicBaseUrl: "https://api.paidmcp.dev",
    });
    expect(unpaidRes).toEqual({ ok: true, action: "ignored_unpaid" });
    expect(sendApiKeyEmail).not.toHaveBeenCalled();

    // Subscription checkout -> Pro Monthly (1,500 calls) + welcome email
    const proEvent = signStripeEvent({
      id: "evt_pro_1",
      object: "event",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_test_pro_12345678",
          object: "checkout.session",
          mode: "subscription",
          payment_status: "paid",
          payment_link: "plink_test_pro",
          amount_total: 2900,
          customer: "cus_pro_1",
          subscription: "sub_pro_1",
          customer_details: { email: "pro@example.com" },
          metadata: {},
        },
      },
    });
    const proRes = await handleStripeWebhook(proEvent.rawBody, proEvent.signature, {
      webhookSecret: WEBHOOK_SECRET,
      apiKeyStore: store,
      emailSender,
      publicBaseUrl: "https://api.paidmcp.dev/",
      proPaymentLinkId: "plink_test_pro",
      creditPackPaymentLinkId: "plink_test_pack",
    });
    expect(proRes).toEqual({ ok: true, action: "provisioned", emailSent: true });
    expect(sendApiKeyEmail).toHaveBeenCalledTimes(1);
    const sentEmail = sendApiKeyEmail.mock.calls[0]?.[0];
    expect(sentEmail?.toEmail).toBe("pro@example.com");
    expect(sentEmail?.tier).toBe("pro_monthly");
    expect(sentEmail?.callsRemaining).toBe(PRO_MONTHLY_INCLUDED_CALLS);
    expect(sentEmail?.mcpUrl).toBe("https://api.paidmcp.dev/mcp");

    // Duplicate delivery is idempotent and does NOT resend email
    const dupRes = await handleStripeWebhook(proEvent.rawBody, proEvent.signature, {
      webhookSecret: WEBHOOK_SECRET,
      apiKeyStore: store,
      emailSender,
      publicBaseUrl: "https://api.paidmcp.dev",
      proPaymentLinkId: "plink_test_pro",
      creditPackPaymentLinkId: "plink_test_pack",
    });
    expect(dupRes).toEqual({ ok: true, action: "duplicate" });
    expect(sendApiKeyEmail).toHaveBeenCalledTimes(1);

    // One-off $10 Credit Pack checkout -> 250 calls
    const packEvent = signStripeEvent({
      id: "evt_pack_1",
      object: "event",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_test_pack_12345678",
          object: "checkout.session",
          mode: "payment",
          payment_status: "paid",
          payment_link: "plink_test_pack",
          amount_total: 1000,
          payment_intent: "pi_pack_1",
          customer_email: "pack@example.com",
          metadata: {},
        },
      },
    });
    const packRes = await handleStripeWebhook(packEvent.rawBody, packEvent.signature, {
      webhookSecret: WEBHOOK_SECRET,
      apiKeyStore: store,
      emailSender,
      publicBaseUrl: "https://api.paidmcp.dev",
      proPaymentLinkId: "plink_test_pro",
      creditPackPaymentLinkId: "plink_test_pack",
    });
    expect(packRes).toEqual({ ok: true, action: "provisioned", emailSent: true });
    expect(sendApiKeyEmail.mock.calls[1]?.[0]?.tier).toBe("credit_pack");
    expect(sendApiKeyEmail.mock.calls[1]?.[0]?.callsRemaining).toBe(CREDIT_PACK_INCLUDED_CALLS);

    // Untrusted session metadata.included_calls MUST be ignored; server grants fixed catalog quota
    const metaEvent = signStripeEvent({
      id: "evt_meta_1",
      object: "event",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_test_meta_12345678",
          object: "checkout.session",
          mode: "payment",
          payment_status: "paid",
          amount_total: 1500,
          metadata: { tier: "credit_pack", included_calls: "500" },
        },
      },
    });
    const metaRes = await handleStripeWebhook(metaEvent.rawBody, metaEvent.signature, {
      webhookSecret: WEBHOOK_SECRET,
      apiKeyStore: store,
      publicBaseUrl: "https://api.paidmcp.dev",
    });
    expect(metaRes).toEqual({ ok: true, action: "provisioned", emailSent: false });
    const revealedMeta = await store.revealCheckoutKeyOnce("cs_test_meta_12345678");
    expect(revealedMeta.status).toBe("revealed");
    if (revealedMeta.status === "revealed") {
      expect(revealedMeta.callsRemaining).toBe(CREDIT_PACK_INCLUDED_CALLS);
    }
  });

  it("still returns ok=true (HTTP 200) and logs sanitized diagnostic when SMTP email sending fails", async () => {
    const store = new InMemoryApiKeyStore();
    let capturedRawKey = "";
    const failingSender: WelcomeEmailSender = {
      sendApiKeyEmail: vi.fn(async (params) => {
        capturedRawKey = params.apiKey;
        throw new Error(`SMTP AUTH failed for password_secret_xyz key=${params.apiKey}`);
      }),
    };

    const stderrWrites: string[] = [];
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk: string | Uint8Array) => {
        stderrWrites.push(String(chunk));
        return true;
      });

    try {
      const event = signStripeEvent({
        id: "evt_smtp_fail_1",
        object: "event",
        type: "checkout.session.completed",
        data: {
          object: {
            id: "cs_test_smtpfail_12345",
            object: "checkout.session",
            mode: "subscription",
            payment_status: "paid",
            payment_link: "plink_test_pro",
            amount_total: 2900,
            customer_details: { email: "buyer@example.com" },
            metadata: {},
          },
        },
      });
      const res = await handleStripeWebhook(event.rawBody, event.signature, {
        webhookSecret: WEBHOOK_SECRET,
        apiKeyStore: store,
        emailSender: failingSender,
        publicBaseUrl: "https://api.paidmcp.dev",
        proPaymentLinkId: "plink_test_pro",
      });

      expect(res).toEqual({ ok: true, action: "provisioned", emailSent: false });
      expect(capturedRawKey).toMatch(/^pmcp_live_/);
      const joinedStderr = stderrWrites.join("");
      expect(joinedStderr).toContain("welcome_email_send_failed");
      expect(joinedStderr).not.toContain(capturedRawKey);
      expect(joinedStderr).not.toContain("password_secret_xyz");
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("handles invoice.paid (v22+ parent.subscription_details and legacy subscription), subscription deletion, charge.refunded, and unknown events", async () => {
    const store = new InMemoryApiKeyStore();

    // Seed a subscription key and drain some calls
    const subProv = await store.provisionFromCheckout({
      eventId: "evt_seed_sub",
      sessionId: "cs_test_seed_sub_001",
      subscriptionId: "sub_cycle_123",
      tier: "pro_monthly",
      callsToGrant: 10,
    });
    if (subProv.status !== "provisioned") {
      throw new Error("Expected provisioned");
    }
    await store.consumeKeyCall({ rawKey: subProv.rawKey, toolName: "tariff_lookup", costCalls: 10 });

    // invoice.paid with billing_reason=subscription_create is ignored
    const createInv = signStripeEvent({
      id: "evt_inv_create",
      object: "event",
      type: "invoice.paid",
      data: {
        object: {
          id: "in_create_1",
          object: "invoice",
          billing_reason: "subscription_create",
          parent: { subscription_details: { subscription: "sub_cycle_123" } },
        },
      },
    });
    expect(
      await handleStripeWebhook(createInv.rawBody, createInv.signature, {
        webhookSecret: WEBHOOK_SECRET,
        apiKeyStore: store,
        publicBaseUrl: "https://api.paidmcp.dev",
      })
    ).toEqual({ ok: true, action: "ignored_event" });

    // invoice.paid with billing_reason=subscription_cycle (v22/v23 parent.subscription_details.subscription)
    const renewV22 = signStripeEvent({
      id: "evt_inv_cycle_1",
      object: "event",
      type: "invoice.paid",
      data: {
        object: {
          id: "in_cycle_1",
          object: "invoice",
          billing_reason: "subscription_cycle",
          parent: { subscription_details: { subscription: "sub_cycle_123" } },
        },
      },
    });
    expect(
      await handleStripeWebhook(renewV22.rawBody, renewV22.signature, {
        webhookSecret: WEBHOOK_SECRET,
        apiKeyStore: store,
        publicBaseUrl: "https://api.paidmcp.dev",
      })
    ).toEqual({ ok: true, action: "renewed" });

    // Verify balance was restored to 1500
    const afterRenew = await store.consumeKeyCall({
      rawKey: subProv.rawKey,
      toolName: "tariff_lookup",
      costCalls: 1,
    });
    expect(afterRenew.ok).toBe(true);
    if (afterRenew.ok) {
      expect(afterRenew.callsRemaining).toBe(1499);
    }

    // Legacy invoice.subscription field also works
    const renewLegacy = signStripeEvent({
      id: "evt_inv_cycle_legacy",
      object: "event",
      type: "invoice.paid",
      data: {
        object: {
          id: "in_cycle_2",
          object: "invoice",
          billing_reason: "subscription_cycle",
          subscription: "sub_cycle_123",
        },
      },
    });
    expect(
      await handleStripeWebhook(renewLegacy.rawBody, renewLegacy.signature, {
        webhookSecret: WEBHOOK_SECRET,
        apiKeyStore: store,
        publicBaseUrl: "https://api.paidmcp.dev",
      })
    ).toEqual({ ok: true, action: "renewed" });

    // customer.subscription.deleted revokes key
    const subDeleted = signStripeEvent({
      id: "evt_sub_deleted",
      object: "event",
      type: "customer.subscription.deleted",
      data: {
        object: {
          id: "sub_cycle_123",
          object: "subscription",
        },
      },
    });
    expect(
      await handleStripeWebhook(subDeleted.rawBody, subDeleted.signature, {
        webhookSecret: WEBHOOK_SECRET,
        apiKeyStore: store,
        publicBaseUrl: "https://api.paidmcp.dev",
      })
    ).toEqual({ ok: true, action: "revoked" });
    expect(
      (await store.consumeKeyCall({ rawKey: subProv.rawKey, toolName: "tariff_lookup", costCalls: 1 })).ok
    ).toBe(false);

    // charge.refunded revokes payment_intent key
    const packProv = await store.provisionFromCheckout({
      eventId: "evt_seed_pack",
      sessionId: "cs_test_seed_pack_001",
      paymentIntentId: "pi_refund_me",
      tier: "credit_pack",
      callsToGrant: 250,
    });
    if (packProv.status !== "provisioned") {
      throw new Error("Expected provisioned");
    }
    const refunded = signStripeEvent({
      id: "evt_charge_refunded",
      object: "event",
      type: "charge.refunded",
      data: {
        object: {
          id: "ch_123",
          object: "charge",
          payment_intent: "pi_refund_me",
        },
      },
    });
    expect(
      await handleStripeWebhook(refunded.rawBody, refunded.signature, {
        webhookSecret: WEBHOOK_SECRET,
        apiKeyStore: store,
        publicBaseUrl: "https://api.paidmcp.dev",
      })
    ).toEqual({ ok: true, action: "revoked" });
    expect(
      (await store.consumeKeyCall({ rawKey: packProv.rawKey, toolName: "tariff_lookup", costCalls: 1 })).ok
    ).toBe(false);

    // Unknown event type returns ignored_event
    const unknown = signStripeEvent({
      id: "evt_unknown_1",
      object: "event",
      type: "product.created",
      data: { object: { id: "prod_123", object: "product" } },
    });
    expect(
      await handleStripeWebhook(unknown.rawBody, unknown.signature, {
        webhookSecret: WEBHOOK_SECRET,
        apiKeyStore: store,
        publicBaseUrl: "https://api.paidmcp.dev",
      })
    ).toEqual({ ok: true, action: "ignored_event" });
  });

  it("ignores foreign BidGrade and untagged checkouts while verifying line-item price IDs strictly and failing fast on lookup errors", async () => {
    const store = new InMemoryApiKeyStore();
    const sendApiKeyEmail = vi.fn<WelcomeEmailSender["sendApiKeyEmail"]>(async () => undefined);
    const emailSender: WelcomeEmailSender = { sendApiKeyEmail };
    const provisionSpy = vi.spyOn(store, "provisionFromCheckout");
    const fetchLineItemPriceIds = vi.fn<
      (sessionId: string) => Promise<readonly string[]>
    >();

    const baseDeps = {
      webhookSecret: WEBHOOK_SECRET,
      apiKeyStore: store,
      emailSender,
      publicBaseUrl: "https://mcp.hgn.industries",
      proPriceId: "price_1UhvrM209Bk5gWYXaeLbIP8y",
      creditPackPriceId: "price_1UhxBU209Bk5gWYXq3opHURe",
      proPaymentLinkId: "plink_1Uhvri209Bk5gWYX645fNFqH",
      creditPackPaymentLinkId: "plink_1UhxCA209Bk5gWYXAUaN1rrC",
      fetchCheckoutLineItemPriceIds: fetchLineItemPriceIds,
    };

    // (a) BidGrade subscription checkout via foreign payment link short-circuits without fetching line items
    const bidgradeEvent = signStripeEvent({
      id: "evt_bidgrade_foreign_plink",
      object: "event",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_live_bidgrade_001",
          object: "checkout.session",
          mode: "subscription",
          payment_status: "paid",
          payment_link: "plink_1Ui0Vv209Bk5gWYXCSxUacqn",
          amount_total: 9900,
          customer: "cus_bidgrade_1",
          subscription: "sub_bidgrade_1",
          customer_details: { email: "paving@contractor.com" },
          metadata: {},
        },
      },
    });
    expect(await handleStripeWebhook(bidgradeEvent.rawBody, bidgradeEvent.signature, baseDeps)).toEqual({
      ok: true,
      action: "ignored_event",
    });
    expect(fetchLineItemPriceIds).not.toHaveBeenCalled();
    expect(provisionSpy).not.toHaveBeenCalled();
    expect(sendApiKeyEmail).not.toHaveBeenCalled();

    // (b) Untagged checkout with no payment link and no line items is ignored (no mode/amount fallback)
    const untaggedEvent = signStripeEvent({
      id: "evt_untagged_1",
      object: "event",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_live_untagged_001",
          object: "checkout.session",
          mode: "subscription",
          payment_status: "paid",
          amount_total: 9900,
          customer_details: { email: "other@example.com" },
          metadata: {},
        },
      },
    });
    expect(
      await handleStripeWebhook(untaggedEvent.rawBody, untaggedEvent.signature, {
        webhookSecret: WEBHOOK_SECRET,
        apiKeyStore: store,
        emailSender,
        publicBaseUrl: "https://mcp.hgn.industries",
      })
    ).toEqual({ ok: true, action: "ignored_event" });
    expect(provisionSpy).not.toHaveBeenCalled();
    expect(sendApiKeyEmail).not.toHaveBeenCalled();

    // (c) Dynamic Checkout Session line-item price verification: Pro, Credit Pack, and foreign BidGrade price
    fetchLineItemPriceIds.mockResolvedValueOnce(["price_1UhvrM209Bk5gWYXaeLbIP8y"]);
    const dynamicPro = signStripeEvent({
      id: "evt_dyn_pro",
      object: "event",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_live_dyn_pro_001",
          object: "checkout.session",
          mode: "subscription",
          payment_status: "paid",
          amount_total: 2900,
          customer: "cus_mcp_pro",
          subscription: "sub_mcp_pro",
          customer_details: { email: "mcp-pro@example.com" },
          metadata: {},
        },
      },
    });
    expect(await handleStripeWebhook(dynamicPro.rawBody, dynamicPro.signature, baseDeps)).toEqual({
      ok: true,
      action: "provisioned",
      emailSent: true,
    });
    expect(fetchLineItemPriceIds).toHaveBeenCalledWith("cs_live_dyn_pro_001");
    expect(sendApiKeyEmail).toHaveBeenLastCalledWith(
      expect.objectContaining({ tier: "pro_monthly", callsRemaining: PRO_MONTHLY_INCLUDED_CALLS })
    );

    fetchLineItemPriceIds.mockResolvedValueOnce(["price_1UhxBU209Bk5gWYXq3opHURe"]);
    const dynamicPack = signStripeEvent({
      id: "evt_dyn_pack",
      object: "event",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_live_dyn_pack_001",
          object: "checkout.session",
          mode: "payment",
          payment_status: "paid",
          amount_total: 1000,
          payment_intent: "pi_mcp_pack",
          customer_details: { email: "mcp-pack@example.com" },
          metadata: {},
        },
      },
    });
    expect(await handleStripeWebhook(dynamicPack.rawBody, dynamicPack.signature, baseDeps)).toEqual({
      ok: true,
      action: "provisioned",
      emailSent: true,
    });
    expect(sendApiKeyEmail).toHaveBeenLastCalledWith(
      expect.objectContaining({ tier: "credit_pack", callsRemaining: CREDIT_PACK_INCLUDED_CALLS })
    );

    fetchLineItemPriceIds.mockResolvedValueOnce(["price_1Ui0VX209Bk5gWYXQPnC7WcL"]);
    const dynamicForeign = signStripeEvent({
      id: "evt_dyn_foreign",
      object: "event",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_live_dyn_foreign_001",
          object: "checkout.session",
          mode: "subscription",
          payment_status: "paid",
          amount_total: 9900,
          customer_details: { email: "foreign-sub@example.com" },
          metadata: {},
        },
      },
    });
    expect(await handleStripeWebhook(dynamicForeign.rawBody, dynamicForeign.signature, baseDeps)).toEqual({
      ok: true,
      action: "ignored_event",
    });

    // (d) Foreign metadata.product / metadata.app is rejected even when metadata.tier is set
    for (const badMeta of [{ product: "bidgrade", tier: "pro_monthly" }, { app: "bidgrade", tier: "pro_monthly" }]) {
      const foreignMeta = signStripeEvent({
        id: `evt_meta_${badMeta.product ?? badMeta.app}`,
        object: "event",
        type: "checkout.session.completed",
        data: {
          object: {
            id: `cs_live_meta_${badMeta.product ?? badMeta.app}`,
            object: "checkout.session",
            mode: "subscription",
            payment_status: "paid",
            amount_total: 2900,
            metadata: badMeta,
          },
        },
      });
      expect(await handleStripeWebhook(foreignMeta.rawBody, foreignMeta.signature, baseDeps)).toEqual({
        ok: true,
        action: "ignored_event",
      });
    }

    // (e) Fail-fast when dynamic line-item lookup throws
    fetchLineItemPriceIds.mockRejectedValueOnce(new Error("Stripe API 500"));
    const lookupError = signStripeEvent({
      id: "evt_dyn_err",
      object: "event",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_live_dyn_err_001",
          object: "checkout.session",
          mode: "subscription",
          payment_status: "paid",
          amount_total: 2900,
          metadata: {},
        },
      },
    });
    await expect(
      handleStripeWebhook(lookupError.rawBody, lookupError.signature, baseDeps)
    ).rejects.toThrow("Stripe API 500");
  });
});
