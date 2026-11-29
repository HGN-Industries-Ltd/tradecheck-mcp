import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  DeterministicToolRegistry,
  DuplicateToolError,
  ToolNotFoundError,
  loadConfig,
} from "../src/index.js";

describe("loadConfig", () => {
  it("loads valid development defaults when HTTP_MAX_RETRIES is 0", () => {
    const cfg = loadConfig({ NODE_ENV: "development", HTTP_MAX_RETRIES: "0" });
    expect(cfg.PORT).toBe(8080);
    expect(cfg.HTTP_MAX_RETRIES).toBe(0);
  });

  it("fails fast if HTTP_MAX_RETRIES is non-zero", () => {
    expect(() => loadConfig({ HTTP_MAX_RETRIES: "2" })).toThrow(/HTTP_MAX_RETRIES must be 0/);
  });

  it("fails fast in production if zero payment rails are configured", () => {
    expect(() => loadConfig({ NODE_ENV: "production", HTTP_MAX_RETRIES: "0" })).toThrow(
      /at least one payment rail/
    );
  });

  it("accepts production config when x402 receiver is present", () => {
    const cfg = loadConfig({
      NODE_ENV: "production",
      HTTP_MAX_RETRIES: "0",
      X402_RECEIVER_ADDRESS: "0x1234567890abcdef1234567890abcdef12345678",
    });
    expect(cfg.X402_NETWORK).toBe("base");
    expect(cfg.X402_FACILITATOR_URL).toBe("https://x402.org/facilitator");
  });

  it("parses ACTIVE_PACKS subsets, deduplicates, and rejects unknown pack IDs", () => {
    const subset = loadConfig({ ACTIVE_PACKS: "tariff, planning, tariff", HTTP_MAX_RETRIES: "0" });
    expect(subset.ACTIVE_PACKS).toEqual(["tariff", "planning"]);

    const all = loadConfig({ ACTIVE_PACKS: "all", HTTP_MAX_RETRIES: "0" });
    expect(all.ACTIVE_PACKS).toEqual(["tariff", "validate", "sanctions", "planning"]);

    expect(() => loadConfig({ ACTIVE_PACKS: "unknown_pack", HTTP_MAX_RETRIES: "0" })).toThrow(
      /Unknown pack/
    );
    expect(() => loadConfig({ ACTIVE_PACKS: " , ", HTTP_MAX_RETRIES: "0" })).toThrow(
      /ACTIVE_PACKS/
    );
  });

  it("enforces complete Stripe MPP and MCP Marketplace configuration in production", () => {
    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        HTTP_MAX_RETRIES: "0",
        STRIPE_SECRET_KEY: "sk_live_test",
        STRIPE_PROFILE_ID: "prof_123",
      })
    ).toThrow(/MPP_SECRET_KEY/);

    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        HTTP_MAX_RETRIES: "0",
        MCP_MARKETPLACE_API_KEY: "mkt_key_123",
      })
    ).toThrow(/MCP_MARKETPLACE_VERIFY_URL/);

    const fullStripe = loadConfig({
      NODE_ENV: "production",
      HTTP_MAX_RETRIES: "0",
      STRIPE_SECRET_KEY: "sk_live_test",
      STRIPE_PROFILE_ID: "prof_123",
      MPP_SECRET_KEY: "0123456789abcdef0123456789abcdef",
      STRIPE_CHECKOUT_URL: "https://buy.stripe.com/test_checkout",
    });
    expect(fullStripe.GCP_REGION).toBe("europe-west2");
  });
});

describe("DeterministicToolRegistry", () => {
  it("validates inputs via Zod and executes deterministically", async () => {
    const registry = new DeterministicToolRegistry();
    registry.register({
      name: "calc_setback_ft",
      description: "Deterministic zoning setback calculator",
      priceUsd: 0.03,
      inputSchema: z.object({ lotWidthFt: z.number().positive(), pct: z.number().min(0).max(1) }),
      execute: ({ lotWidthFt, pct }) => ({ requiredSetbackFt: lotWidthFt * pct }),
    });

    const res = await registry.invoke("calc_setback_ft", { lotWidthFt: 100, pct: 0.15 });
    expect(res).toEqual({ requiredSetbackFt: 15 });
    expect(() =>
      registry.register({
        name: "calc_setback_ft",
        description: "Duplicate",
        priceUsd: 0.03,
        inputSchema: z.object({}),
        execute: () => ({}),
      })
    ).toThrow(DuplicateToolError);
    await expect(registry.invoke("missing_tool", {})).rejects.toThrow(ToolNotFoundError);
  });
});
