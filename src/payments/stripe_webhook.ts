import Stripe from "stripe";
import {
  CREDIT_PACK_INCLUDED_CALLS,
  PRO_MONTHLY_INCLUDED_CALLS,
  type ApiKeyStore,
  type ApiKeyTier,
} from "./api_key_store.js";
import type { WelcomeEmailSender } from "./key_email_sender.js";

export interface StripeWebhookDeps {
  readonly webhookSecret: string;
  readonly apiKeyStore: ApiKeyStore;
  readonly emailSender?: WelcomeEmailSender;
  readonly publicBaseUrl: string;
  readonly proPriceId?: string;
  readonly creditPackPriceId?: string;
}

export type StripeWebhookResult =
  | { readonly ok: false; readonly statusCode: 400; readonly error: string }
  | {
      readonly ok: true;
      readonly action:
        | "provisioned"
        | "duplicate"
        | "ignored_unpaid"
        | "renewed"
        | "revoked"
        | "not_found"
        | "ignored_event";
      readonly emailSent?: boolean;
    };

function extractStripeId(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  if (typeof value === "object" && value !== null && "id" in value) {
    const id = (value as { id?: unknown }).id;
    if (typeof id === "string" && id.length > 0) {
      return id;
    }
  }
  return undefined;
}

function extractInvoiceSubscriptionId(invoice: Stripe.Invoice): string | undefined {
  const parentSub = extractStripeId(invoice.parent?.subscription_details?.subscription);
  if (parentSub) {
    return parentSub;
  }
  const legacySub = (invoice as unknown as { subscription?: unknown }).subscription;
  return extractStripeId(legacySub);
}

function resolveCheckoutTierAndCalls(
  session: Stripe.Checkout.Session,
  deps: Pick<StripeWebhookDeps, "proPriceId" | "creditPackPriceId">
): { readonly tier: ApiKeyTier; readonly callsToGrant: number } {
  const metadata = session.metadata ?? {};
  const metaTier = metadata["tier"]?.trim().toLowerCase();
  const metaPriceId = metadata["price_id"]?.trim();

  let tier: ApiKeyTier;
  if (metaTier === "pro_monthly" || metaTier === "credit_pack") {
    tier = metaTier;
  } else if (deps.proPriceId && metaPriceId === deps.proPriceId) {
    tier = "pro_monthly";
  } else if (deps.creditPackPriceId && metaPriceId === deps.creditPackPriceId) {
    tier = "credit_pack";
  } else if (session.mode === "subscription" || (session.amount_total ?? 0) >= 2000) {
    tier = "pro_monthly";
  } else {
    tier = "credit_pack";
  }

  let callsToGrant =
    tier === "pro_monthly" ? PRO_MONTHLY_INCLUDED_CALLS : CREDIT_PACK_INCLUDED_CALLS;
  const rawMetaCalls = metadata["included_calls"]?.trim();
  if (rawMetaCalls && /^\d+$/.test(rawMetaCalls)) {
    const parsedCalls = Number(rawMetaCalls);
    if (Number.isSafeInteger(parsedCalls) && parsedCalls > 0) {
      callsToGrant = parsedCalls;
    }
  }

  return { tier, callsToGrant };
}

export async function handleStripeWebhook(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  deps: StripeWebhookDeps
): Promise<StripeWebhookResult> {
  if (!signatureHeader || signatureHeader.trim().length === 0) {
    return { ok: false, statusCode: 400, error: "Missing Stripe-Signature header." };
  }

  let event: Stripe.Event;
  try {
    event = Stripe.webhooks.constructEvent(rawBody, signatureHeader, deps.webhookSecret);
  } catch {
    return { ok: false, statusCode: 400, error: "Invalid Stripe webhook signature or payload." };
  }

  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object;
      if (session.payment_status !== "paid") {
        return { ok: true, action: "ignored_unpaid" };
      }

      const { tier, callsToGrant } = resolveCheckoutTierAndCalls(session, deps);
      const customerId = extractStripeId(session.customer);
      const subscriptionId = extractStripeId(session.subscription);
      const paymentIntentId = extractStripeId(session.payment_intent);
      const email = session.customer_details?.email ?? session.customer_email ?? undefined;

      const provisioned = await deps.apiKeyStore.provisionFromCheckout({
        eventId: event.id,
        sessionId: session.id,
        ...(customerId ? { customerId } : {}),
        ...(subscriptionId ? { subscriptionId } : {}),
        ...(paymentIntentId ? { paymentIntentId } : {}),
        ...(email ? { email } : {}),
        tier,
        callsToGrant,
      });

      if (provisioned.status === "duplicate") {
        return { ok: true, action: "duplicate" };
      }

      let emailSent = false;
      if (deps.emailSender && email) {
        const mcpUrl = `${deps.publicBaseUrl.replace(/\/+$/, "")}/mcp`;
        try {
          await deps.emailSender.sendApiKeyEmail({
            toEmail: email,
            apiKey: provisioned.rawKey,
            tier: provisioned.tier,
            callsRemaining: provisioned.callsRemaining,
            mcpUrl,
          });
          emailSent = true;
        } catch (err: unknown) {
          const errorName = err instanceof Error ? err.name : "Error";
          const errorCode =
            typeof err === "object" &&
            err !== null &&
            "code" in err &&
            typeof (err as { code?: unknown }).code === "string"
              ? (err as { code: string }).code
              : undefined;
          process.stderr.write(
            `${JSON.stringify({
              event: "welcome_email_send_failed",
              stripeEventId: event.id,
              keyPrefix: provisioned.keyPrefix,
              errorName,
              ...(errorCode ? { errorCode } : {}),
            })}\n`
          );
        }
      }

      return { ok: true, action: "provisioned", emailSent };
    }

    case "invoice.paid": {
      const invoice = event.data.object;
      if (invoice.billing_reason !== "subscription_cycle") {
        return { ok: true, action: "ignored_event" };
      }
      const subscriptionId = extractInvoiceSubscriptionId(invoice);
      if (!subscriptionId) {
        return { ok: true, action: "ignored_event" };
      }
      const renewed = await deps.apiKeyStore.renewSubscriptionQuota({
        eventId: event.id,
        subscriptionId,
        callsToGrant: PRO_MONTHLY_INCLUDED_CALLS,
      });
      return { ok: true, action: renewed.status };
    }

    case "customer.subscription.deleted": {
      const subscription = event.data.object;
      const revoked = await deps.apiKeyStore.revokeBySubscription({
        eventId: event.id,
        subscriptionId: subscription.id,
      });
      return { ok: true, action: revoked.status };
    }

    case "charge.refunded": {
      const charge = event.data.object;
      const paymentIntentId = extractStripeId(charge.payment_intent);
      if (!paymentIntentId) {
        return { ok: true, action: "ignored_event" };
      }
      const revoked = await deps.apiKeyStore.revokeByPaymentIntent({
        eventId: event.id,
        paymentIntentId,
      });
      return { ok: true, action: revoked.status };
    }

    default:
      return { ok: true, action: "ignored_event" };
  }
}
