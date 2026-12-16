import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { composeRegistry } from "../../src/packs/composer.js";
import { InMemoryApiKeyStore } from "../../src/payments/api_key_store.js";
import { SmtpWelcomeEmailSender } from "../../src/payments/key_email_sender.js";
import { createPaidMcpHttpServer } from "../../src/server/http_server.js";
import { ReadOnlySnapshotStore } from "../../src/storage/snapshot_store.js";

const FIXTURE_DB = "data/paidmcp_test_fixture.sqlite";
const FIXTURE_MANIFEST = "data/paidmcp_test_fixture.manifest.json";

describe("B2B Checkout Attestation Gate, 1-Click Billing Portal & OAuth Discovery (COMP-TC-32, COMP-CORP-03)", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const close of closers.splice(0)) {
      await close();
    }
  });

  async function startServer(
    envOverrides: Record<string, string | undefined> = {},
    extraDeps: {
      apiKeyStore?: InMemoryApiKeyStore;
      createCheckoutSession?: (params: {
        plan: "pro_monthly" | "credit_pack";
        priceId: string;
        successUrl: string;
        cancelUrl: string;
        attestedAtUtc: string;
      }) => Promise<string>;
      createBillingPortalSession?: (params: {
        customerId: string;
        returnUrl: string;
      }) => Promise<string>;
    } = {}
  ) {
    const config = loadConfig({
      NODE_ENV: "test",
      HTTP_MAX_RETRIES: "0",
      ACTIVE_PACKS: "all",
      PUBLIC_BASE_URL: "https://mcp.hgn.industries",
      STRIPE_CHECKOUT_URL: "https://buy.stripe.com/pro_29_mo",
      STRIPE_CREDIT_PACK_URL: "https://buy.stripe.com/credit_pack_10",
      STRIPE_BILLING_PORTAL_URL: "https://billing.stripe.com/p/login/test_portal",
      STRIPE_PRO_PRICE_ID: "price_pro_test",
      STRIPE_CREDIT_PACK_PRICE_ID: "price_credit_test",
      API_KEY_STORE_MODE: "memory",
      MCP_OAUTH_ISSUER: "https://auth.hgn.industries",
      ...envOverrides,
    });
    const snapshotStore = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    const registry = composeRegistry(config.ACTIVE_PACKS, snapshotStore);
    const apiKeyStore = extraDeps.apiKeyStore ?? new InMemoryApiKeyStore();
    const server = createPaidMcpHttpServer({
      config,
      registry,
      snapshotStore,
      apiKeyStore,
      ...(extraDeps.createCheckoutSession
        ? { createCheckoutSession: extraDeps.createCheckoutSession }
        : {}),
      ...(extraDeps.createBillingPortalSession
        ? { createBillingPortalSession: extraDeps.createBillingPortalSession }
        : {}),
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    closers.push(async () => {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
      snapshotStore.close();
    });
    return { baseUrl, apiKeyStore };
  }

  it("enforces unchecked B2B attestation checkbox on GET/POST /checkout before Stripe redirect", async () => {
    const createCheckoutSession = vi.fn(async () => "https://checkout.stripe.com/c/pay/cs_test_attested");
    const { baseUrl } = await startServer({}, { createCheckoutSession });

    // Landing page routes purchases to /checkout and advertises 1-click online cancellation (/billing)
    const homeHtml = await (await fetch(`${baseUrl}/`)).text();
    expect(homeHtml).toContain('href="/checkout?plan=pro_monthly"');
    expect(homeHtml).toContain('href="/billing"');
    expect(homeHtml).not.toContain("Cancel anytime from billing email");

    // GET /checkout shows unchecked B2B checkbox and hash-pinned form-action 'self' CSP
    const getCheckout = await fetch(`${baseUrl}/checkout?plan=pro_monthly`);
    expect(getCheckout.status).toBe(200);
    expect(getCheckout.headers.get("cache-control")).toBe("private, no-store, no-cache, max-age=0, must-revalidate");
    expect(getCheckout.headers.get("content-security-policy")).toContain("form-action 'self'");
    const checkoutHtml = await getCheckout.text();
    expect(checkoutHtml).toContain('name="b2b_attestation"');
    expect(checkoutHtml).not.toContain("checked");
    expect(checkoutHtml).toContain("business-to-business");

    // POST without checkbox fails closed with 400 and never creates Stripe session
    const missingAttestation = await fetch(`${baseUrl}/checkout`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ plan: "pro_monthly" }).toString(),
      redirect: "manual",
    });
    expect(missingAttestation.status).toBe(400);
    expect(await missingAttestation.text()).toContain("confirm the B2B attestation");
    expect(createCheckoutSession).not.toHaveBeenCalled();

    // POST with checked B2B attestation creates Checkout session and returns 303 redirect
    const okPost = await fetch(`${baseUrl}/checkout`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        plan: "pro_monthly",
        b2b_attestation: "confirmed",
      }).toString(),
      redirect: "manual",
    });
    expect(okPost.status).toBe(303);
    expect(okPost.headers.get("location")).toBe("https://checkout.stripe.com/c/pay/cs_test_attested");
    expect(createCheckoutSession).toHaveBeenCalledTimes(1);
    expect(createCheckoutSession).toHaveBeenCalledWith(
      expect.objectContaining({
        plan: "pro_monthly",
        priceId: "price_pro_test",
      })
    );
  });

  it("provides 1-click online Billing Portal cancellation on GET /billing and POST /billing/portal", async () => {
    const apiKeyStore = new InMemoryApiKeyStore();
    const prov = await apiKeyStore.provisionFromCheckout({
      eventId: "evt_bill_1",
      sessionId: "cs_bill_1",
      customerId: "cus_test_portal_123",
      subscriptionId: "sub_test_portal_123",
      tier: "pro_monthly",
      callsToGrant: 1500,
      email: "buyer@example.com",
    });
    expect(prov.status).toBe("provisioned");
    if (prov.status !== "provisioned") {
      return;
    }

    const createBillingPortalSession = vi.fn(async () => "https://billing.stripe.com/session/bps_test_1");
    const { baseUrl } = await startServer({}, { apiKeyStore, createBillingPortalSession });

    const getBilling = await fetch(`${baseUrl}/billing`);
    expect(getBilling.status).toBe(200);
    expect(getBilling.headers.get("cache-control")).toBe("private, no-store, no-cache, max-age=0, must-revalidate");
    const billingHtml = await getBilling.text();
    expect(billingHtml).toContain("https://billing.stripe.com/p/login/test_portal");
    expect(billingHtml).toContain('action="/billing/portal"');

    // Invalid API key returns 400
    const badPortal = await fetch(`${baseUrl}/billing/portal`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ apiKey: "invalid_key" }).toString(),
      redirect: "manual",
    });
    expect(badPortal.status).toBe(400);

    // Valid Bearer API key redirects directly into customer Billing Portal session
    const okPortal = await fetch(`${baseUrl}/billing/portal`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ apiKey: prov.rawKey }).toString(),
      redirect: "manual",
    });
    expect(okPortal.status).toBe(303);
    expect(okPortal.headers.get("location")).toBe("https://billing.stripe.com/session/bps_test_1");
    expect(createBillingPortalSession).toHaveBeenCalledWith({
      customerId: "cus_test_portal_123",
      returnUrl: "https://mcp.hgn.industries/billing",
    });
  });

  it("serves RFC 9728 Protected Resource Metadata on /.well-known/oauth-protected-resource", async () => {
    const { baseUrl } = await startServer();
    const res = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["resource"]).toBe("https://mcp.hgn.industries/mcp");
    expect(body["authorization_servers"]).toEqual(["https://auth.hgn.industries"]);
    expect(body["mcp_spec_version"]).toBe("2026-07-28");

    const mcpAlias = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp`);
    expect(mcpAlias.status).toBe(200);

    const postRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`, { method: "POST" });
    expect(postRes.status).toBe(405);
  });

  it("handles /checkout credit_pack cancelled view, Payment Link fallback, 405/415 errors, and /billing standby fallbacks", async () => {
    const paymentLinkSrv = await startServer({
      STRIPE_PRO_PRICE_ID: undefined,
      STRIPE_CREDIT_PACK_PRICE_ID: undefined,
    });

    const cancelledCreditPack = await (
      await fetch(`${paymentLinkSrv.baseUrl}/checkout?plan=credit_pack&cancelled=1`)
    ).text();
    expect(cancelledCreditPack).toContain("Credit Pack");
    expect(cancelledCreditPack).toContain("Checkout Cancelled");

    expect((await fetch(`${paymentLinkSrv.baseUrl}/checkout`, { method: "DELETE" })).status).toBe(
      405
    );
    expect(
      (
        await fetch(`${paymentLinkSrv.baseUrl}/checkout`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        })
      ).status
    ).toBe(415);

    const fallbackRedirect = await fetch(`${paymentLinkSrv.baseUrl}/checkout`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        plan: "credit_pack",
        b2b_attestation: "confirmed",
      }).toString(),
      redirect: "manual",
    });
    expect(fallbackRedirect.status).toBe(303);
    const loc = fallbackRedirect.headers.get("location") ?? "";
    expect(loc).toContain("https://buy.stripe.com/credit_pack_10");
    expect(loc).toContain("client_reference_id=b2b_attested_");

    expect((await fetch(`${paymentLinkSrv.baseUrl}/billing`, { method: "POST" })).status).toBe(405);
    expect(
      (await fetch(`${paymentLinkSrv.baseUrl}/billing/portal`, { method: "GET" })).status
    ).toBe(405);
    expect(
      (
        await fetch(`${paymentLinkSrv.baseUrl}/billing/portal`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        })
      ).status
    ).toBe(415);

    // Key without stripeCustomerId falls back to hosted portal URL
    const provNoCus = await paymentLinkSrv.apiKeyStore.provisionFromCheckout({
      eventId: "evt_nocus_1",
      sessionId: "cs_nocus_1",
      tier: "pro_monthly",
      callsToGrant: 1500,
    });
    expect(provNoCus.status).toBe("provisioned");
    if (provNoCus.status === "provisioned") {
      const portalFallback = await fetch(`${paymentLinkSrv.baseUrl}/billing/portal`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ apiKey: provNoCus.rawKey }).toString(),
        redirect: "manual",
      });
      expect(portalFallback.status).toBe(303);
      expect(portalFallback.headers.get("location")).toBe(
        "https://billing.stripe.com/p/login/test_portal"
      );
    }

    // Standby 503 when neither checkout URL nor billing portal URL is configured
    const standbySrv = await startServer({
      STRIPE_CHECKOUT_URL: undefined,
      STRIPE_CREDIT_PACK_URL: undefined,
      STRIPE_BILLING_PORTAL_URL: undefined,
      STRIPE_PRO_PRICE_ID: undefined,
      STRIPE_CREDIT_PACK_PRICE_ID: undefined,
    });
    const standbyBillingHtml = await (await fetch(`${standbySrv.baseUrl}/billing`)).text();
    expect(standbyBillingHtml).not.toContain("billing.stripe.com/p/login");

    const standbyCheckout = await fetch(`${standbySrv.baseUrl}/checkout`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        plan: "pro_monthly",
        b2b_attestation: "confirmed",
      }).toString(),
    });
    expect(standbyCheckout.status).toBe(503);

    const standbyProv = await standbySrv.apiKeyStore.provisionFromCheckout({
      eventId: "evt_standby_1",
      sessionId: "cs_standby_1",
      tier: "pro_monthly",
      callsToGrant: 1500,
    });
    if (standbyProv.status === "provisioned") {
      const portal503 = await fetch(`${standbySrv.baseUrl}/billing/portal`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ apiKey: standbyProv.rawKey }).toString(),
      });
      expect(portal503.status).toBe(503);
    }

    // HEAD handlers on /checkout, /billing, and /.well-known/oauth-protected-resource
    expect((await fetch(`${paymentLinkSrv.baseUrl}/checkout`, { method: "HEAD" })).status).toBe(200);
    expect((await fetch(`${paymentLinkSrv.baseUrl}/billing`, { method: "HEAD" })).status).toBe(200);
    expect(
      (await fetch(`${paymentLinkSrv.baseUrl}/.well-known/oauth-protected-resource`, { method: "HEAD" }))
        .status
    ).toBe(200);

    // No apiKeyStore + STRIPE_BILLING_PORTAL_URL configured -> 303 redirect to hosted portal
    const portalNoStoreConfig = loadConfig({
      NODE_ENV: "test",
      HTTP_MAX_RETRIES: "0",
      ACTIVE_PACKS: "tariff",
      STRIPE_BILLING_PORTAL_URL: "https://billing.stripe.com/p/login/hosted_only",
    });
    const portalStore = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    const portalRegistry = composeRegistry(portalNoStoreConfig.ACTIVE_PACKS, portalStore);
    const portalNoStoreSrv = createPaidMcpHttpServer({
      config: portalNoStoreConfig,
      registry: portalRegistry,
      snapshotStore: portalStore,
    });
    await new Promise<void>((resolve) => portalNoStoreSrv.listen(0, "127.0.0.1", resolve));
    const portalNoStorePort = (portalNoStoreSrv.address() as AddressInfo).port;
    try {
      const r303 = await fetch(`http://127.0.0.1:${portalNoStorePort}/billing/portal`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ apiKey: "anything" }).toString(),
        redirect: "manual",
      });
      expect(r303.status).toBe(303);
      expect(r303.headers.get("location")).toBe("https://billing.stripe.com/p/login/hosted_only");
    } finally {
      await new Promise<void>((resolve, reject) =>
        portalNoStoreSrv.close((err) => (err ? reject(err) : resolve()))
      );
      portalStore.close();
    }

    // No apiKeyStore + no portal URL -> 503 JSON on POST /billing/portal
    const configNoStore = loadConfig({ NODE_ENV: "test", HTTP_MAX_RETRIES: "0", ACTIVE_PACKS: "tariff" });
    const store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    const registry = composeRegistry(configNoStore.ACTIVE_PACKS, store);
    const noStoreServer = createPaidMcpHttpServer({ config: configNoStore, registry, snapshotStore: store });
    await new Promise<void>((resolve) => noStoreServer.listen(0, "127.0.0.1", resolve));
    const noStorePort = (noStoreServer.address() as AddressInfo).port;
    try {
      const res503 = await fetch(`http://127.0.0.1:${noStorePort}/billing/portal`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ apiKey: "pmcp_live_1234567890abcdef" }).toString(),
      });
      expect(res503.status).toBe(503);
    } finally {
      await new Promise<void>((resolve, reject) =>
        noStoreServer.close((err) => (err ? reject(err) : resolve()))
      );
      store.close();
    }
  });

  it("COMP-CORP-03: includes exact UK corporate disclosure, Privacy, Terms, and Billing Portal URLs in outbound welcome email", async () => {
    const sendMail = vi.fn(async () => ({ messageId: "msg_corp_1" }));
    const sender = new SmtpWelcomeEmailSender({
      host: "smtp.example.com",
      port: 587,
      username: "user@example.com",
      password: "super_secret_smtp_password",
      fromEmail: "noreply@paidmcp.dev",
      transporter: { sendMail } as never,
    });

    await sender.sendApiKeyEmail({
      toEmail: "buyer@example.com",
      apiKey: "pmcp_live_TestKeyValue1234567890abcdef123456",
      tier: "pro_monthly",
      callsRemaining: 1500,
      mcpUrl: "https://mcp.hgn.industries/mcp",
    });

    const callArg = sendMail.mock.calls[0]?.[0] as { text: string };
    expect(callArg.text).toContain(
      "HGN Industries Ltd (Registered in Scotland, Company No. SC910709) - Office 857, 18 Young Street, Unit LGE, Edinburgh, EH2 4JB, United Kingdom"
    );
    expect(callArg.text).toContain("https://mcp.hgn.industries/privacy");
    expect(callArg.text).toContain("https://mcp.hgn.industries/terms");
    expect(callArg.text).toContain("https://mcp.hgn.industries/billing");
  });
});
