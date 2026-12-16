import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { composeRegistry } from "../../src/packs/composer.js";
import { renderBillingPortalPage, renderCheckoutGatePage } from "../../src/server/billing_pages.js";
import { parseCbamFormParams, renderCbamPage } from "../../src/server/cbam_page.js";
import { renderCheckoutSuccessPage } from "../../src/server/checkout_success_page.js";
import { createPaidMcpHttpServer } from "../../src/server/http_server.js";
import { renderLandingPage } from "../../src/server/landing_page.js";
import { renderRefundsPage, renderSupportPage, renderTermsPage } from "../../src/server/legal_pages.js";
import { renderLlmsTxt } from "../../src/server/llms_txt.js";
import { parsePlaygroundFormParams, renderPlaygroundPage } from "../../src/server/playground_page.js";
import { renderPrivacyPage } from "../../src/server/privacy_page.js";
import { renderStatusPage } from "../../src/server/status_page.js";
import { ReadOnlySnapshotStore } from "../../src/storage/snapshot_store.js";

const FIXTURE_DB = "data/paidmcp_test_fixture.sqlite";
const FIXTURE_MANIFEST = "data/paidmcp_test_fixture.manifest.json";

describe("Web Legal, Privacy, Status & llms.txt Compliance (COMP-CORP-03, COMP-TC-27..32, COMP-PRIV-19..22)", () => {
  it("COMP-PRIV-19..22: /privacy contains DUAA 2025 complaints procedure, ICO Manchester address, stop-the-clock DSAR, verified DPF, and pending EU Art. 27 slot", () => {
    const html = renderPrivacyPage();
    expect(html).toContain(
      "HGN Industries Ltd (Registered in Scotland, Company No. SC910709) - Office 857, 18 Young Street, Unit LGE, Edinburgh, EH2 4JB, United Kingdom"
    );
    expect(html).toContain("Data Protection Complaints Procedure");
    expect(html).toContain("30 days");
    expect(html).toContain("4th Floor, No.3 Circle Square, 5 Hawkshaw Street, Manchester, M1 7BL");
    expect(html).toContain("0303 123 1113");
    expect(html).toContain("https://ico.org.uk/make-a-complaint/");
    expect(html).toContain("stop-the-clock");
    expect(html).toContain("EU-to-UK adequacy");
    expect(html).toContain("2031");
    expect(html).toContain("Data Privacy Framework");
    expect(html).toContain("data protection test");
    expect(html).toContain("Resend");
    expect(html).toContain("Article 27");
    expect(html).toContain("pending");
    expect(html).toContain("Article 30");
  });

  it("COMP-TC-27..32: /terms and /refunds include 19 U.S.C. § 1641, FCRA 15 U.S.C. § 1681, SNOMED TRUD UKTC, OGL v3.0, verbatim FATF CC BY 4.0, and 1-click /billing cancellation", () => {
    const terms = renderTermsPage();
    expect(terms).toContain("19 U.S.C.");
    expect(terms).toContain("CBP Ruling H290535");
    expect(terms).toContain("not a licensed customs broker");
    expect(terms).toContain("15 U.S.C.");
    expect(terms).toContain("1681");
    expect(terms).toContain("Consumer Reporting Agency");
    expect(terms).toContain("SNOMED International Member Territories");
    expect(terms).toContain("NHS TRUD UKTC");
    expect(terms).toContain("not a medical device");
    expect(terms).toContain("Open Government Licence v3.0");
    expect(terms).toContain("FATF (Oct 2026)");
    expect(terms).toContain(
      "This is an adaptation of an original work by the Financial Action Task Force (FATF)."
    );
    expect(terms).toContain("snapshotSha256");

    const refunds = renderRefundsPage();
    expect(refunds).toContain('href="/billing"');
    expect(refunds).toContain("Stripe Customer Portal");

    const support = renderSupportPage();
    expect(support).toContain('href="/billing"');
  });

  it("COMP-TC-29 & COMP-TC-32: /status and /llms.txt publish OGL/FATF/FCRA/non-broker/SNOMED attributions and OAuth/billing/checkout endpoints", () => {
    const config = loadConfig({
      NODE_ENV: "test",
      HTTP_MAX_RETRIES: "0",
      ACTIVE_PACKS: "all",
      PUBLIC_BASE_URL: "https://mcp.hgn.industries",
    });
    const store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    try {
      const registry = composeRegistry(config.ACTIVE_PACKS, store);
      const statusHtml = renderStatusPage(config, registry, store.getMetadata(), true);
      expect(statusHtml).toContain("Open Government Licence v3.0");
      expect(statusHtml).toContain(
        "This is an adaptation of an original work by the Financial Action Task Force (FATF)."
      );
      expect(statusHtml).toContain("/.well-known/oauth-protected-resource");
      expect(renderStatusPage(config, registry, store.getMetadata(), false)).toContain("Draining");

      const llms = renderLlmsTxt(config, registry, store.getMetadata());
      expect(llms).toContain("GET https://mcp.hgn.industries/billing");
      expect(llms).toContain("GET https://mcp.hgn.industries/checkout");
      expect(llms).toContain(
        "GET https://mcp.hgn.industries/.well-known/oauth-protected-resource"
      );
      expect(llms).toContain("19 U.S.C.");
      expect(llms).toContain("15 U.S.C.");
      expect(llms).toContain("NHS TRUD UKTC");
      expect(llms).toContain(
        "This is an adaptation of an original work by the Financial Action Task Force (FATF)."
      );
      // Cache hit + standby config paths for llms.txt & status_page
      expect(renderLlmsTxt(config, registry, store.getMetadata())).toBe(llms);
      const devConfig = loadConfig({ NODE_ENV: "development", HTTP_MAX_RETRIES: "0", ACTIVE_PACKS: "tariff" });
      expect(renderLlmsTxt(devConfig, registry, store.getMetadata())).toContain("Development Mode");
      expect(renderStatusPage(devConfig, registry, store.getMetadata(), false)).toContain("Mixed");

      // Additional rendering & form parser edge branches
      expect(parseCbamFormParams(new URLSearchParams({ cnCode: "72081000", regime: "EU", netMassTonnes: "10" }))).toEqual({
        toolName: "cbam_emissions_estimate",
        rawArgs: { cnCode: "72081000", netMassTonnes: 10, regime: "EU" },
      });
      expect(parseCbamFormParams(new URLSearchParams({ cnCode: "72081000", regime: "UK" }))).toEqual({
        toolName: "cbam_scope_check",
        rawArgs: { cnCode: "72081000", regime: "UK" },
      });
      expect(parsePlaygroundFormParams(new URLSearchParams({ tool: "unknown_tool" }))).toEqual({
        toolName: "unknown_tool",
        rawArgs: {},
      });
      expect(
        parsePlaygroundFormParams(new URLSearchParams({ tool: "sanctions_screen_entity", queryName: "Test" }))
      ).toEqual({
        toolName: "sanctions_screen_entity",
        rawArgs: { queryName: "Test" },
      });
      expect(
        parsePlaygroundFormParams(new URLSearchParams({ tool: "tariff_lookup", code: "3209100000" }))
      ).toEqual({
        toolName: "tariff_lookup",
        rawArgs: { jurisdiction: "GB", code: "3209100000" },
      });
      const playgroundDisabled = renderPlaygroundPage({
        config: devConfig,
        snapshot: store.getMetadata(),
        state: { kind: "disabled", message: "Off" },
        formValues: {},
      });
      expect(playgroundDisabled).toContain("Off");
      const playgroundSuccess = renderPlaygroundPage({
        config: devConfig,
        snapshot: store.getMetadata(),
        state: {
          kind: "success",
          toolName: "cbam_scope_check",
          args: { cnCode: "25231000" },
          result: { cnCode: "25231000", inScopeUk: true },
          trialRemaining: 4,
          dailyLimit: 5,
        },
        formValues: {
          tool: "tariff_lookup",
          jurisdiction: "US",
          code: "8517.13.00.00",
        },
      });
      expect(playgroundSuccess).toContain("25231000");
      expect(parseCbamFormParams(new URLSearchParams({}))).toEqual({
        toolName: "cbam_scope_check",
        rawArgs: { cnCode: "", regime: "BOTH" },
      });
      const playgroundIdle = renderPlaygroundPage({
        config: devConfig,
        snapshot: store.getMetadata(),
        state: { kind: "quota_exceeded", toolName: "tariff_lookup", message: "Cap" },
        formValues: {},
      });
      expect(playgroundIdle).toContain("Cap");
      const mktConfig = loadConfig({
        NODE_ENV: "test",
        HTTP_MAX_RETRIES: "0",
        ACTIVE_PACKS: "all",
        MCP_MARKETPLACE_API_KEY: "mkt_test_key_1234",
        MCP_MARKETPLACE_VERIFY_URL: "https://mkt.example.com/verify",
        STRIPE_SECRET_KEY: "sk_test_1",
        STRIPE_PROFILE_ID: "prof_1",
        MPP_SECRET_KEY: "mpp_secret_1234567890",
        STRIPE_CHECKOUT_URL: "https://buy.stripe.com/pro",
      });
      expect(renderLlmsTxt(mktConfig, registry, store.getMetadata())).toContain("x-mcp-license-key");
    } finally {
      store.close();
    }
  });

  it("UK PECR: all rendered HTML pages and HTTP responses emit zero tracking scripts, zero external fonts, and zero Set-Cookie headers", async () => {
    const config = loadConfig({
      NODE_ENV: "test",
      HTTP_MAX_RETRIES: "0",
      ACTIVE_PACKS: "all",
      PUBLIC_BASE_URL: "https://mcp.hgn.industries",
      API_KEY_STORE_MODE: "memory",
    });
    const store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    const registry = composeRegistry(config.ACTIVE_PACKS, store);
    const snapMeta = store.getMetadata();

    const pages: Array<{ readonly route: string; readonly html: string }> = [
      { route: "/", html: renderLandingPage(config, registry, snapMeta) },
      { route: "/privacy", html: renderPrivacyPage() },
      { route: "/terms", html: renderTermsPage() },
      { route: "/refunds", html: renderRefundsPage() },
      { route: "/support", html: renderSupportPage() },
      { route: "/status", html: renderStatusPage(config, registry, snapMeta, true) },
      {
        route: "/try",
        html: renderPlaygroundPage({
          config,
          snapshot: snapMeta,
          state: { kind: "idle" },
          formValues: {},
        }),
      },
      {
        route: "/uk-cbam-2027",
        html: renderCbamPage({
          config,
          snapshot: snapMeta,
          sectorSummaries: store.listCbamSectorSummaries(),
          state: { kind: "idle" },
          formValues: {},
        }),
      },
      { route: "/checkout", html: renderCheckoutGatePage({ config, plan: "pro_monthly" }) },
      { route: "/billing", html: renderBillingPortalPage({ config }) },
      {
        route: "/checkout/success",
        html: renderCheckoutSuccessPage({
          result: { status: "pending" },
          publicBaseUrl: config.PUBLIC_BASE_URL,
        }),
      },
    ];

    const forbiddenPatterns = [
      "google-analytics",
      "googletagmanager",
      "fonts.googleapis",
      "fonts.gstatic",
      "facebook",
      "mixpanel",
      "posthog",
      "segment",
    ];
    for (const { route, html } of pages) {
      const lower = html.toLowerCase();
      expect(lower, `${route} must contain zero inline <script>`).not.toContain("<script");
      for (const tracker of forbiddenPatterns) {
        expect(lower, `${route} must not include ${tracker}`).not.toContain(tracker);
      }
    }

    const server = createPaidMcpHttpServer({ config, registry, snapshotStore: store });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      for (const route of [
        "/",
        "/privacy",
        "/terms",
        "/refunds",
        "/support",
        "/status",
        "/try",
        "/uk-cbam-2027",
        "/checkout",
        "/billing",
      ]) {
        const res = await fetch(`http://127.0.0.1:${port}${route}`);
        expect(res.status).toBe(200);
        expect(res.headers.get("set-cookie")).toBeNull();
      }
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
      store.close();
    }
  });
});
