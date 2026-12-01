import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { composeRegistry } from "../../src/packs/composer.js";
import {
  LANDING_PAGE_CSP,
  LANDING_PAGE_CSS,
  renderLandingPage,
} from "../../src/server/landing_page.js";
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
      expect(html).toContain("PaidMCP");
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
});
