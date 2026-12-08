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
      PUBLIC_BASE_URL: "https://api.paidmcp.dev",
      X402_RECEIVER_ADDRESS: "0x1234567890abcdef1234567890abcdef12345678",
    });
    expect(cfg.X402_NETWORK).toBe("base");
    expect(cfg.X402_FACILITATOR_URL).toBe("https://x402.org/facilitator");
  });

  it("parses ACTIVE_PACKS subsets, deduplicates, and rejects unknown pack IDs", () => {
    const subset = loadConfig({ ACTIVE_PACKS: "tariff, planning, tariff", HTTP_MAX_RETRIES: "0" });
    expect(subset.ACTIVE_PACKS).toEqual(["tariff", "planning"]);

    const all = loadConfig({ ACTIVE_PACKS: "all", HTTP_MAX_RETRIES: "0" });
    expect(all.ACTIVE_PACKS).toEqual([
      "tariff",
      "validate",
      "sanctions",
      "planning",
      "cbam",
      "aml",
      "export_control",
    ]);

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
      PUBLIC_BASE_URL: "https://api.paidmcp.dev",
      STRIPE_SECRET_KEY: "sk_live_test",
      STRIPE_PROFILE_ID: "prof_123",
      MPP_SECRET_KEY: "0123456789abcdef0123456789abcdef",
      STRIPE_CHECKOUT_URL: "https://buy.stripe.com/test_checkout",
    });
    expect(fullStripe.GCP_REGION).toBe("europe-west2");
  });

  it("requires HTTPS protocol for all public and payment verifier URLs in production", () => {
    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        HTTP_MAX_RETRIES: "0",
        X402_RECEIVER_ADDRESS: "0x1234567890abcdef1234567890abcdef12345678",
      })
    ).toThrow(/PUBLIC_BASE_URL.*https/i);

    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        HTTP_MAX_RETRIES: "0",
        PUBLIC_BASE_URL: "http://api.paidmcp.dev",
        X402_RECEIVER_ADDRESS: "0x1234567890abcdef1234567890abcdef12345678",
      })
    ).toThrow(/PUBLIC_BASE_URL.*https/i);

    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        HTTP_MAX_RETRIES: "0",
        PUBLIC_BASE_URL: "https://api.paidmcp.dev",
        X402_RECEIVER_ADDRESS: "0x1234567890abcdef1234567890abcdef12345678",
        X402_FACILITATOR_URL: "http://facilitator.example",
      })
    ).toThrow(/X402_FACILITATOR_URL.*https/i);

    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        HTTP_MAX_RETRIES: "0",
        PUBLIC_BASE_URL: "https://api.paidmcp.dev",
        STRIPE_SECRET_KEY: "sk_live_test",
        STRIPE_PROFILE_ID: "prof_123",
        MPP_SECRET_KEY: "0123456789abcdef0123456789abcdef",
        STRIPE_CHECKOUT_URL: "http://buy.stripe.com/test_checkout",
      })
    ).toThrow(/STRIPE_CHECKOUT_URL.*https/i);

    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        HTTP_MAX_RETRIES: "0",
        PUBLIC_BASE_URL: "https://api.paidmcp.dev",
        MCP_MARKETPLACE_API_KEY: "mkt_key_123",
        MCP_MARKETPLACE_VERIFY_URL: "http://marketplace.example/verify",
      })
    ).toThrow(/MCP_MARKETPLACE_VERIFY_URL.*https/i);
  });

  it("rejects partial Stripe MPP or MCP Marketplace rail configurations in any environment", () => {
    expect(() =>
      loadConfig({
        NODE_ENV: "development",
        HTTP_MAX_RETRIES: "0",
        MCP_MARKETPLACE_API_KEY: "mkt_key_123",
      })
    ).toThrow(/MCP_MARKETPLACE_VERIFY_URL/);

    expect(() =>
      loadConfig({
        NODE_ENV: "development",
        HTTP_MAX_RETRIES: "0",
        MCP_MARKETPLACE_VERIFY_URL: "https://marketplace.example/verify",
      })
    ).toThrow(/MCP_MARKETPLACE_API_KEY/);

    expect(() =>
      loadConfig({
        NODE_ENV: "development",
        HTTP_MAX_RETRIES: "0",
        STRIPE_PROFILE_ID: "prof_123",
      })
    ).toThrow(/STRIPE_SECRET_KEY/);

    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        HTTP_MAX_RETRIES: "0",
        PUBLIC_BASE_URL: "https://api.paidmcp.dev",
        X402_RECEIVER_ADDRESS: "0x1234567890abcdef1234567890abcdef12345678",
        MPP_SECRET_KEY: "0123456789abcdef0123456789abcdef",
      })
    ).toThrow(/STRIPE_SECRET_KEY/);
  });

  it("validates Bearer API key store, Stripe webhook, SMTP, and Tempo deposit address settings", () => {
    expect(() =>
      loadConfig({
        NODE_ENV: "development",
        HTTP_MAX_RETRIES: "0",
        STRIPE_WEBHOOK_SECRET: "whsec_test_123",
      })
    ).toThrow(/API_KEY_STORE_MODE/);

    expect(() =>
      loadConfig({
        NODE_ENV: "development",
        HTTP_MAX_RETRIES: "0",
        SMTP_HOST: "smtp.gmail.com",
      })
    ).toThrow(/SMTP_USERNAME/);

    expect(() =>
      loadConfig({
        NODE_ENV: "development",
        HTTP_MAX_RETRIES: "0",
        STRIPE_TEMPO_DEPOSIT_ADDRESS: "not-an-address",
      })
    ).toThrow(/STRIPE_TEMPO_DEPOSIT_ADDRESS/);

    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        HTTP_MAX_RETRIES: "0",
        PUBLIC_BASE_URL: "https://mcp.hgn.industries",
        API_KEY_STORE_MODE: "firestore",
        STRIPE_CREDIT_PACK_URL: "http://buy.stripe.com/insecure",
      })
    ).toThrow(/STRIPE_CREDIT_PACK_URL.*https/i);

    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        HTTP_MAX_RETRIES: "0",
        PUBLIC_BASE_URL: "https://mcp.hgn.industries",
        API_KEY_STORE_MODE: "firestore",
        STRIPE_WEBHOOK_SECRET: "whsec_live_example",
      })
    ).toThrow(/STRIPE_PRO_PRICE_ID|STRIPE_PRO_PAYMENT_LINK_ID/);

    const bearerWithPriceOnly = loadConfig({
      NODE_ENV: "production",
      HTTP_MAX_RETRIES: "0",
      PUBLIC_BASE_URL: "https://mcp.hgn.industries",
      API_KEY_STORE_MODE: "firestore",
      STRIPE_WEBHOOK_SECRET: "whsec_live_example",
      STRIPE_PRO_PRICE_ID: "price_1UhvrM209Bk5gWYXaeLbIP8y",
    });
    expect(bearerWithPriceOnly.STRIPE_PRO_PRICE_ID).toBe("price_1UhvrM209Bk5gWYXaeLbIP8y");

    const bearerAndTempo = loadConfig({
      NODE_ENV: "production",
      HTTP_MAX_RETRIES: "0",
      PUBLIC_BASE_URL: "https://mcp.hgn.industries",
      API_KEY_STORE_MODE: "firestore",
      STRIPE_WEBHOOK_SECRET: "whsec_live_example",
      STRIPE_PRO_PAYMENT_LINK_ID: "plink_1Uhvri209Bk5gWYX645fNFqH",
      STRIPE_CREDIT_PACK_URL: "https://buy.stripe.com/credit_pack",
      STRIPE_SECRET_KEY: "rk_live_test",
      STRIPE_PROFILE_ID: "profile_123",
      MPP_SECRET_KEY: "0123456789abcdef0123456789abcdef",
      STRIPE_CHECKOUT_URL: "https://buy.stripe.com/pro_checkout",
      STRIPE_TEMPO_DEPOSIT_ADDRESS: "0x1111111111111111111111111111111111111111",
      SMTP_HOST: "smtp.gmail.com",
      SMTP_PORT: "587",
      SMTP_USERNAME: "ops@hgn.industries",
      SMTP_PASSWORD: "app-password-placeholder",
      DEAD_LETTER_FROM_EMAIL: "ops@hgn.industries",
    });
    expect(bearerAndTempo.API_KEY_STORE_MODE).toBe("firestore");
    expect(bearerAndTempo.STRIPE_PRO_PAYMENT_LINK_ID).toBe("plink_1Uhvri209Bk5gWYX645fNFqH");
    expect(bearerAndTempo.STRIPE_TEMPO_DEPOSIT_ADDRESS).toBe(
      "0x1111111111111111111111111111111111111111"
    );
  });

  it("parses GCS_SNAPSHOT_REFRESH_INTERVAL_MS with a 1-hour default and validates bounds", () => {
    expect(loadConfig({ HTTP_MAX_RETRIES: "0" }).GCS_SNAPSHOT_REFRESH_INTERVAL_MS).toBe(3_600_000);
    expect(
      loadConfig({ HTTP_MAX_RETRIES: "0", GCS_SNAPSHOT_REFRESH_INTERVAL_MS: "  " })
        .GCS_SNAPSHOT_REFRESH_INTERVAL_MS
    ).toBe(3_600_000);
    expect(
      loadConfig({ HTTP_MAX_RETRIES: "0", GCS_SNAPSHOT_REFRESH_INTERVAL_MS: "0" })
        .GCS_SNAPSHOT_REFRESH_INTERVAL_MS
    ).toBe(0);
    expect(
      loadConfig({ HTTP_MAX_RETRIES: "0", GCS_SNAPSHOT_REFRESH_INTERVAL_MS: "60000" })
        .GCS_SNAPSHOT_REFRESH_INTERVAL_MS
    ).toBe(60_000);
    expect(() =>
      loadConfig({ HTTP_MAX_RETRIES: "0", GCS_SNAPSHOT_REFRESH_INTERVAL_MS: "-1" })
    ).toThrow();
    expect(() =>
      loadConfig({ HTTP_MAX_RETRIES: "0", GCS_SNAPSHOT_REFRESH_INTERVAL_MS: "1.5" })
    ).toThrow();
  });

  it("forbids API_KEY_STORE_MODE='memory' in production while allowing it in development/test", () => {
    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        HTTP_MAX_RETRIES: "0",
        PUBLIC_BASE_URL: "https://mcp.hgn.industries",
        X402_RECEIVER_ADDRESS: "0x1234567890abcdef1234567890abcdef12345678",
        API_KEY_STORE_MODE: "memory",
      })
    ).toThrow(/API_KEY_STORE_MODE.*memory/i);

    expect(
      loadConfig({
        NODE_ENV: "development",
        HTTP_MAX_RETRIES: "0",
        API_KEY_STORE_MODE: "memory",
      }).API_KEY_STORE_MODE
    ).toBe("memory");

    expect(
      loadConfig({
        NODE_ENV: "test",
        HTTP_MAX_RETRIES: "0",
        API_KEY_STORE_MODE: "memory",
      }).API_KEY_STORE_MODE
    ).toBe("memory");

    expect(
      loadConfig({
        NODE_ENV: "production",
        HTTP_MAX_RETRIES: "0",
        PUBLIC_BASE_URL: "https://mcp.hgn.industries",
        X402_RECEIVER_ADDRESS: "0x1234567890abcdef1234567890abcdef12345678",
        API_KEY_STORE_MODE: "disabled",
      }).API_KEY_STORE_MODE
    ).toBe("disabled");
  });

  it("parses EDGE_ORIGIN_SECRET optionally and enforces minimum 16-char length when set", () => {
    expect(loadConfig({ HTTP_MAX_RETRIES: "0" }).EDGE_ORIGIN_SECRET).toBeUndefined();
    expect(
      loadConfig({ HTTP_MAX_RETRIES: "0", EDGE_ORIGIN_SECRET: "   " }).EDGE_ORIGIN_SECRET
    ).toBeUndefined();
    expect(() =>
      loadConfig({ HTTP_MAX_RETRIES: "0", EDGE_ORIGIN_SECRET: "too-short" })
    ).toThrow();
    expect(
      loadConfig({
        HTTP_MAX_RETRIES: "0",
        EDGE_ORIGIN_SECRET: "  0123456789abcdef  ",
      }).EDGE_ORIGIN_SECRET
    ).toBe("0123456789abcdef");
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
