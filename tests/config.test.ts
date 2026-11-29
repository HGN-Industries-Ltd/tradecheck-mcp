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
