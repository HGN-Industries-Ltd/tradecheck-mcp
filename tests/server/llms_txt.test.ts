import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { composeRegistry } from "../../src/packs/composer.js";
import { renderLlmsTxt } from "../../src/server/llms_txt.js";
import { ReadOnlySnapshotStore } from "../../src/storage/snapshot_store.js";

const FIXTURE_DB = "data/paidmcp_test_fixture.sqlite";
const FIXTURE_MANIFEST = "data/paidmcp_test_fixture.manifest.json";

describe("renderLlmsTxt", () => {
  it("lists only active pack tools and active public rail metadata without leaking secrets", () => {
    const store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    try {
      const cfg = loadConfig({
        NODE_ENV: "production",
        HTTP_MAX_RETRIES: "0",
        ACTIVE_PACKS: "tariff,planning",
        PUBLIC_BASE_URL: "https://api.paidmcp.dev/",
        X402_RECEIVER_ADDRESS: "0x1111111111111111111111111111111111111111",
        STRIPE_SECRET_KEY: "sk_live_SUPER_SECRET_NEVER_EXPOSE",
        STRIPE_PROFILE_ID: "prof_public_stripe_123",
        MPP_SECRET_KEY: "mpp_SUPER_SECRET_KEY_1234567890",
        STRIPE_CHECKOUT_URL: "https://buy.stripe.com/paidmcp_tier",
        MCP_MARKETPLACE_API_KEY: "mkt_SUPER_SECRET_API_KEY",
        MCP_MARKETPLACE_VERIFY_URL: "https://marketplace.example/verify",
      });
      const registry = composeRegistry(cfg.ACTIVE_PACKS, store);
      const rendered = renderLlmsTxt(cfg, registry, store.getMetadata());

      expect(rendered).toContain("# Tariffbench MCP — Deterministic UK & Global Trade Compliance MCP Server");
      expect(rendered).toContain("HGN Industries Ltd");
      expect(rendered).toContain("https://api.paidmcp.dev/mcp");
      expect(rendered).toContain("prof_public_stripe_123");
      expect(rendered).toContain("$0.50 USD minimum");
      expect(rendered).toContain("0x1111111111111111111111111111111111111111");
      expect(rendered).toContain("https://buy.stripe.com/paidmcp_tier");
      expect(rendered).toContain("`tariff_lookup` ($0.03 USD/call | pack: `tariff`)");
      expect(rendered).toContain("`gpdo_class_a_rear_extension` ($0.03 USD/call | pack: `planning`)");
      expect(rendered).toContain("## Dataset Coverage");
      expect(rendered).toContain("Preview (sample dataset)");
      expect(rendered).not.toContain("85% rev share");
      expect(rendered).not.toContain("validate_openapi_31");
      expect(rendered).not.toContain("sanctions_screen_entity");
      expect(rendered).not.toContain("sk_live_SUPER_SECRET_NEVER_EXPOSE");
      expect(rendered).not.toContain("mpp_SUPER_SECRET_KEY_1234567890");
      expect(rendered).not.toContain("mkt_SUPER_SECRET_API_KEY");
    } finally {
      store.close();
    }
  });

  it("renders development mode notice when no production payment rails are configured", () => {
    const store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    try {
      const cfg = loadConfig({ NODE_ENV: "development", HTTP_MAX_RETRIES: "0", ACTIVE_PACKS: "tariff" });
      const registry = composeRegistry(cfg.ACTIVE_PACKS, store);
      const rendered = renderLlmsTxt(cfg, registry, store.getMetadata());
      expect(rendered).toContain("Development Mode");
      expect(rendered).toContain("tariff_lookup");
    } finally {
      store.close();
    }
  });

  it("caches rendered /llms.txt output and avoids recomputing tool schemas across repeated calls", () => {
    const store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    try {
      const cfg = loadConfig({ NODE_ENV: "development", HTTP_MAX_RETRIES: "0", ACTIVE_PACKS: "all" });
      const registry = composeRegistry(cfg.ACTIVE_PACKS, store);
      const listToolsSpy = vi.spyOn(registry, "listTools");
      const meta = store.getMetadata();

      const first = renderLlmsTxt(cfg, registry, meta);
      expect(listToolsSpy).toHaveBeenCalledTimes(1);

      const second = renderLlmsTxt(cfg, registry, meta);
      const third = renderLlmsTxt(cfg, registry, meta);
      expect(second).toBe(first);
      expect(third).toBe(first);
      expect(listToolsSpy).toHaveBeenCalledTimes(1);
    } finally {
      store.close();
    }
  });

  it("renders dynamic FREE_TRIAL_DAILY_LIMIT on /try endpoint description and omits free-calls copy when limit is 0", () => {
    const store = ReadOnlySnapshotStore.open(FIXTURE_DB, FIXTURE_MANIFEST);
    try {
      const cfg3 = loadConfig({
        NODE_ENV: "development",
        HTTP_MAX_RETRIES: "0",
        ACTIVE_PACKS: "cbam",
        FREE_TRIAL_DAILY_LIMIT: "3",
      });
      const rendered3 = renderLlmsTxt(cfg3, composeRegistry(cfg3.ACTIVE_PACKS, store), store.getMetadata());
      expect(rendered3).toContain("3 free calls/day");
      expect(rendered3).not.toContain("5 free calls/day");

      const cfg0 = loadConfig({
        NODE_ENV: "development",
        HTTP_MAX_RETRIES: "0",
        ACTIVE_PACKS: "cbam",
        FREE_TRIAL_DAILY_LIMIT: "0",
      });
      const rendered0 = renderLlmsTxt(cfg0, composeRegistry(cfg0.ACTIVE_PACKS, store), store.getMetadata());
      expect(rendered0).not.toContain("free calls/day");
    } finally {
      store.close();
    }
  });
});
