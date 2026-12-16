import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { composeRegistry } from "../../src/packs/composer.js";
import {
  LANDING_PAGE_CSP,
  LANDING_PAGE_CSS,
  renderLandingPage,
} from "../../src/server/landing_page.js";
import { renderLlmsTxt } from "../../src/server/llms_txt.js";
import { ReadOnlySnapshotStore } from "../../src/storage/snapshot_store.js";
import { DeterministicToolRegistry } from "../../src/tools/registry.js";

const FIXTURE_DB = "data/paidmcp_test_fixture.sqlite";
const FIXTURE_MANIFEST = "data/paidmcp_test_fixture.manifest.json";

describe("renderLandingPage", () => {
  it("renders all 11 tools, active payment rails, snapshot metadata, and matches the hash-pinned CSP", () => {
    const config = loadConfig({
      NODE_ENV: "test",
      HTTP_MAX_RETRIES: "0",
      ACTIVE_PACKS: "all",
      GCP_REGION: "europe-west2",
      PUBLIC_BASE_URL: "https://api.paidmcp.dev",
      X402_NETWORK: "base",
      X402_RECEIVER_ADDRESS: "0x1111111111111111111111111111111111111111",
      STRIPE_SECRET_KEY: "sk_test_dummy",
      STRIPE_PROFILE_ID: "prof_live_123",
      STRIPE_CHECKOUT_URL: "https://buy.stripe.com/test_link",
      MPP_SECRET_KEY: "mpp_secret_test_1234567890",
    });
    const store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    try {
      const registry = composeRegistry(config.ACTIVE_PACKS, store);
      const html = renderLandingPage(config, registry, store.getMetadata());

      expect(html).toContain("<!DOCTYPE html>");
      expect(html).toContain("<html lang=\"en\">");
      expect(html).toContain("Tariffbench MCP — UK &amp; Global Trade Compliance MCP Server");
      expect(html).toContain("HGN Industries Ltd");
      expect(html).toContain("&quot;tariffbench&quot;:");
      expect(html).toContain("https://github.com/HGN-Industries-Ltd/tradecheck-mcp");
      expect(html).toContain("https://github.com/HGN-Industries-Ltd/tradecheck-mcp/blob/main/SECURITY.md");
      expect(html).toContain('href="/privacy"');
      expect(html).toContain('href="/terms"');
      expect(html).toContain('href="/refunds"');
      expect(html).toContain('href="/support"');
      expect(html).toContain('href="/status"');
      expect(html).toContain("SC910709");
      expect(html).toContain("top-nav");
      expect(html).toContain("min-height: 44px;");
      expect(html).toContain('id="pricing"');
      expect(html).toContain("grid-template-columns: minmax(0, 1fr);");
      expect(html).toContain(".snippets > div");
      expect(html).toContain("min-width: 0;");
      expect(html).toContain('<link rel="canonical" href="https://api.paidmcp.dev/">');
      expect(html).toContain('href="/try"');
      expect(html).toContain('href="/uk-cbam-2027"');
      const cursorMatch = html.match(
        /href="(cursor:\/\/anysphere\.cursor-deeplink\/mcp\/install\?name=tariffbench&amp;config=([^"]+))"/
      );
      expect(cursorMatch).not.toBeNull();
      const decodedCursorConfig = JSON.parse(
        Buffer.from(decodeURIComponent(cursorMatch![2]!), "base64").toString("utf8")
      ) as { url?: string; headers?: Record<string, string> };
      expect(decodedCursorConfig).toEqual({ url: "https://api.paidmcp.dev/mcp" });
      expect(html).toContain("io.github.HGN-ind/tradecheck-mcp");
      expect(html).toContain("https://glama.ai/mcp/connectors/io.github.HGN-ind/tradecheck-mcp");
      expect(html).toContain("https://api.paidmcp.dev/mcp");
      expect(html).toContain("tariff_lookup");
      expect(html).toContain("tariff_lookup_batch");
      expect(html).toContain("freight_landed_cost_batch");
      expect(html).toContain("sanctions_screen_batch");
      expect(html).toContain("gpdo_class_a_rear_extension");
      expect(html).toContain("$0.03");
      expect(html).toContain("$0.50");
      expect(html).toContain("$0.75");
      expect(html).toContain("$1.00");
      expect(html).toContain("Stripe MPP");
      expect(html).toContain("0x1111111111111111111111111111111111111111");
      expect(html).toContain("prof_live_123");
      expect(html).toContain("https://buy.stripe.com/test_link");
      expect(html).toContain(store.getMetadata().sqliteSha256);
      expect(html).not.toContain("<script");
      expect(html).not.toContain("sk_test_dummy");
      expect(html).not.toContain("mpp_secret_test_1234567890");

      const expectedHash = createHash("sha256")
        .update(LANDING_PAGE_CSS, "utf8")
        .digest("base64");
      expect(LANDING_PAGE_CSP).toBe(
        `default-src 'none'; style-src 'sha256-${expectedHash}'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
      );
      expect(LANDING_PAGE_CSP).not.toContain("unsafe-inline");
      expect(html).toContain(`<style>${LANDING_PAGE_CSS}</style>`);
    } finally {
      store.close();
    }
  });

  it("escapes HTML-significant characters in dynamic config and snapshot fields and handles empty registries", () => {
    const config = loadConfig({
      NODE_ENV: "test",
      HTTP_MAX_RETRIES: "0",
      ACTIVE_PACKS: "tariff",
      GCP_REGION: "europe-west2",
      PUBLIC_BASE_URL: "https://api.paidmcp.dev/?q=<script>alert(1)</script>",
    });
    const registry = new DeterministicToolRegistry();
    const html = renderLandingPage(config, registry, {
      schemaVersion: "v1<img src=x onerror=alert(1)>",
      builtAtUtc: "2026-12-01T00:00:00Z",
      sqliteSha256: "abc\"'<>def",
      rowCounts: {},
    });

    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("v1&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("No tools registered");
    expect(html).toContain("Development standby");
  });

  it("caches rendered HTML across repeated calls for unchanged config, registry, and snapshot", () => {
    const config = loadConfig({
      NODE_ENV: "test",
      HTTP_MAX_RETRIES: "0",
      ACTIVE_PACKS: "tariff",
      PUBLIC_BASE_URL: "https://api.paidmcp.dev",
    });
    const store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    try {
      const registry = composeRegistry(config.ACTIVE_PACKS, store);
      const first = renderLandingPage(config, registry, store.getMetadata());
      const second = renderLandingPage(config, registry, store.getMetadata());
      expect(second).toBe(first);
    } finally {
      store.close();
    }
  });

  it("advertises Bearer API key rail, $29/mo Pro + $10 Credit Pack CTAs, and Stripe Tempo $0.01+ note on landing page and /llms.txt without leaking secrets", () => {
    const config = loadConfig({
      NODE_ENV: "production",
      HTTP_MAX_RETRIES: "0",
      ACTIVE_PACKS: "tariff",
      GCP_REGION: "europe-west2",
      PUBLIC_BASE_URL: "https://api.paidmcp.dev",
      STRIPE_SECRET_KEY: "sk_live_NEVER_LEAK_SECRET",
      STRIPE_PROFILE_ID: "prof_live_999",
      MPP_SECRET_KEY: "mpp_NEVER_LEAK_SECRET_1234567890",
      STRIPE_CHECKOUT_URL: "https://buy.stripe.com/pro_29_mo",
      STRIPE_CREDIT_PACK_URL: "https://buy.stripe.com/credit_pack_10",
      STRIPE_TEMPO_DEPOSIT_ADDRESS: "0x4444444444444444444444444444444444444444",
      STRIPE_WEBHOOK_SECRET: "whsec_NEVER_LEAK_WEBHOOK",
      STRIPE_PRO_PRICE_ID: "price_live_pro_29",
      API_KEY_STORE_MODE: "firestore",
      FREE_TRIAL_DAILY_LIMIT: "5",
      SMTP_HOST: "smtp.example.com",
      SMTP_USERNAME: "mailer@example.com",
      SMTP_PASSWORD: "smtp_NEVER_LEAK_PASSWORD",
      DEAD_LETTER_FROM_EMAIL: "noreply@paidmcp.dev",
    });
    const store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    try {
      const registry = composeRegistry(config.ACTIVE_PACKS, store);
      const html = renderLandingPage(config, registry, store.getMetadata());
      const llms = renderLlmsTxt(config, registry, store.getMetadata());

      for (const output of [html, llms]) {
        expect(output).toContain("Tariffbench MCP");
        expect(output).toContain("HGN Industries Ltd");
        expect(output).toContain("/privacy");
        expect(output).toContain("/terms");
        expect(output).toContain("/refunds");
        expect(output).toContain("/support");
        expect(output).toContain("Bearer tariffbench_trial");
        expect(output).toContain("Authorization: Bearer pmcp_live_");
        expect(output).toContain("https://buy.stripe.com/pro_29_mo");
        expect(output).toContain("https://buy.stripe.com/credit_pack_10");
        expect(output).toContain("$29/mo");
        expect(output).toContain("1,500");
        expect(output).toContain("$10");
        expect(output).toContain("250");
        expect(output).toContain("Tempo");
        expect(output).toContain("$0.01");
        expect(output).toContain("0x4444444444444444444444444444444444444444");
        expect(output).not.toContain("sk_live_NEVER_LEAK_SECRET");
        expect(output).not.toContain("mpp_NEVER_LEAK_SECRET_1234567890");
        expect(output).not.toContain("whsec_NEVER_LEAK_WEBHOOK");
        expect(output).not.toContain("smtp_NEVER_LEAK_PASSWORD");
      }

      expect(llms).toContain("GET https://api.paidmcp.dev/try");
      expect(llms).toContain("GET https://api.paidmcp.dev/uk-cbam-2027");
      expect(llms).toContain("GET https://api.paidmcp.dev/status");
      expect(llms).toContain("SC910709");
      expect(llms).toContain("Scots law");

      const cursorMatch = html.match(
        /cursor:\/\/anysphere\.cursor-deeplink\/mcp\/install\?name=tariffbench&amp;config=([^"]+)/
      );
      expect(cursorMatch).not.toBeNull();
      const trialCursorConfig = JSON.parse(
        Buffer.from(decodeURIComponent(cursorMatch![1]!), "base64").toString("utf8")
      ) as { url?: string; headers?: Record<string, string> };
      expect(trialCursorConfig).toEqual({
        url: "https://api.paidmcp.dev/mcp",
        headers: { Authorization: "Bearer tariffbench_trial" },
      });
    } finally {
      store.close();
    }
  });

  it("renders the tool catalog table with fixed proportional columns and stacked tool-cell layout", () => {
    const config = loadConfig({
      NODE_ENV: "test",
      HTTP_MAX_RETRIES: "0",
      ACTIVE_PACKS: "all",
      GCP_REGION: "europe-west2",
      PUBLIC_BASE_URL: "https://api.paidmcp.dev",
      STRIPE_SECRET_KEY: "sk_test_dummy",
      STRIPE_PROFILE_ID: "prof_live_123",
      STRIPE_CHECKOUT_URL: "https://buy.stripe.com/test_link",
      MPP_SECRET_KEY: "mpp_secret_test_1234567890",
    });
    const store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    try {
      const registry = composeRegistry(config.ACTIVE_PACKS, store);
      const html = renderLandingPage(config, registry, store.getMetadata());

      expect(html).toContain('<table class="catalog-table">');
      expect(html).toContain('<colgroup>');
      expect(html).toContain('<col class="col-tool">');
      expect(html).toContain('<col class="col-pack">');
      expect(html).toContain('<col class="col-price">');
      expect(html).toContain('<col class="col-desc">');
      expect(html).toContain('<div class="tool-cell"><span class="tool-name">');
      expect(LANDING_PAGE_CSS).toContain("table-layout: fixed;");
    } finally {
      store.close();
    }
  });
});
