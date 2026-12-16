import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import {
  FREE_TRIAL_BEARER_TOKEN,
  InMemoryFreeTrialStore,
  LEGACY_FREE_TRIAL_BEARER_TOKEN,
  extractClientIp,
  isFreeTrialBearerToken,
} from "../../src/payments/free_trial_store.js";

describe("extractClientIp", () => {
  it("ignores spoofed proxy headers by default and honors cf-connecting-ip / x-real-ip only when trustEdgeHeaders is true", () => {
    const reqSpoofed = {
      headers: {
        "cf-connecting-ip": "198.51.100.44",
        "x-real-ip": "203.0.113.10",
        "x-forwarded-for": "198.51.100.1, 10.0.0.1",
      },
      socket: { remoteAddress: "127.0.0.1" },
    } as unknown as IncomingMessage;
    expect(extractClientIp(reqSpoofed)).toBe("127.0.0.1");

    expect(extractClientIp(reqSpoofed, { trustEdgeHeaders: true })).toBe("198.51.100.44");

    const reqReal = {
      headers: { "x-real-ip": " 203.0.113.10 ", "x-forwarded-for": "198.51.100.1, 10.0.0.1" },
      socket: { remoteAddress: "127.0.0.1" },
    } as unknown as IncomingMessage;
    expect(extractClientIp(reqReal, { trustEdgeHeaders: true })).toBe("203.0.113.10");

    const reqXffOnly = {
      headers: { "x-forwarded-for": "198.51.100.7, 172.16.0.2" },
      socket: { remoteAddress: "127.0.0.1" },
    } as unknown as IncomingMessage;
    expect(extractClientIp(reqXffOnly, { trustEdgeHeaders: true })).toBe("127.0.0.1");

    const reqSock = {
      headers: {},
      socket: { remoteAddress: "::ffff:192.0.2.5" },
    } as unknown as IncomingMessage;
    expect(extractClientIp(reqSock)).toBe("::ffff:192.0.2.5");
  });

  it("rejects malformed or comma-merged IP headers and falls back safely", () => {
    const reqBad = {
      headers: {
        "cf-connecting-ip": "198.51.100.1, 10.0.0.1",
        "x-real-ip": "not an ip! <script>",
        "x-forwarded-for": `${"a".repeat(70)}, 198.51.100.9`,
      },
      socket: { remoteAddress: "127.0.0.1" },
    } as unknown as IncomingMessage;
    expect(extractClientIp(reqBad, { trustEdgeHeaders: true })).toBe("127.0.0.1");
  });
});

describe("InMemoryFreeTrialStore", () => {
  it("grants up to dailyIpLimit single-tool calls per IP per UTC day and resets next day", async () => {
    let nowMs = Date.parse("2026-12-01T12:00:00Z");
    const store = new InMemoryFreeTrialStore({ nowFn: () => nowMs });

    expect(FREE_TRIAL_BEARER_TOKEN).toBe("tariffbench_trial");

    const r1 = await store.consumeTrialCall({
      clientIp: "203.0.113.42",
      toolName: "cbam_scope_check",
      priceUsd: 0.05,
      dailyIpLimit: 2,
      globalDailyCap: 100,
    });
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.trialRemaining).toBe(1);
      expect(r1.dailyLimit).toBe(2);
      expect(r1.settlementId).toMatch(/^trial_/);
    }

    const r2 = await store.consumeTrialCall({
      clientIp: "203.0.113.42",
      toolName: "aml_country_risk",
      priceUsd: 0.04,
      dailyIpLimit: 2,
      globalDailyCap: 100,
    });
    expect(r2.ok).toBe(true);
    if (r2.ok) {
      expect(r2.trialRemaining).toBe(0);
    }

    const r3 = await store.consumeTrialCall({
      clientIp: "203.0.113.42",
      toolName: "tariff_lookup",
      priceUsd: 0.03,
      dailyIpLimit: 2,
      globalDailyCap: 100,
    });
    expect(r3.ok).toBe(false);
    if (!r3.ok) {
      expect(r3.reason).toMatch(/daily free trial limit/i);
    }

    // Different IP still gets its own daily allowance
    const otherIp = await store.consumeTrialCall({
      clientIp: "203.0.113.99",
      toolName: "tariff_lookup",
      priceUsd: 0.03,
      dailyIpLimit: 2,
      globalDailyCap: 100,
    });
    expect(otherIp.ok).toBe(true);

    // Advance to next UTC day -> original IP resets
    nowMs = Date.parse("2026-12-02T00:01:00Z");
    const nextDay = await store.consumeTrialCall({
      clientIp: "203.0.113.42",
      toolName: "cbam_scope_check",
      priceUsd: 0.05,
      dailyIpLimit: 2,
      globalDailyCap: 100,
    });
    expect(nextDay.ok).toBe(true);
    if (nextDay.ok) {
      expect(nextDay.trialRemaining).toBe(1);
    }
  });

  it("rejects bulk tools (>= $0.50) and enforces global daily cap across all IPs", async () => {
    const store = new InMemoryFreeTrialStore({ nowFn: () => Date.parse("2026-12-01T15:00:00Z") });

    const bulk = await store.consumeTrialCall({
      clientIp: "203.0.113.1",
      toolName: "cbam_batch_check",
      priceUsd: 0.75,
      dailyIpLimit: 5,
      globalDailyCap: 2,
    });
    expect(bulk.ok).toBe(false);
    if (!bulk.ok) {
      expect(bulk.reason).toMatch(/single-item tools/i);
    }

    const g1 = await store.consumeTrialCall({
      clientIp: "203.0.113.1",
      toolName: "tariff_lookup",
      priceUsd: 0.03,
      dailyIpLimit: 5,
      globalDailyCap: 2,
    });
    const g2 = await store.consumeTrialCall({
      clientIp: "203.0.113.2",
      toolName: "tariff_lookup",
      priceUsd: 0.03,
      dailyIpLimit: 5,
      globalDailyCap: 2,
    });
    const g3 = await store.consumeTrialCall({
      clientIp: "203.0.113.3",
      toolName: "tariff_lookup",
      priceUsd: 0.03,
      dailyIpLimit: 5,
      globalDailyCap: 2,
    });
    expect(g1.ok).toBe(true);
    expect(g2.ok).toBe(true);
    expect(g3.ok).toBe(false);
    if (!g3.ok) {
      expect(g3.reason).toMatch(/global free trial capacity/i);
    }
  });

  it("accepts tariffbench_trial and legacy tradecheck_trial / pmcp_trial tokens via isFreeTrialBearerToken", () => {
    expect(FREE_TRIAL_BEARER_TOKEN).toBe("tariffbench_trial");
    expect(LEGACY_FREE_TRIAL_BEARER_TOKEN).toBe("pmcp_trial");
    expect(isFreeTrialBearerToken("tariffbench_trial")).toBe(true);
    expect(isFreeTrialBearerToken("tradecheck_trial")).toBe(true);
    expect(isFreeTrialBearerToken("pmcp_trial")).toBe(true);
    expect(isFreeTrialBearerToken("pmcp_live_abc123")).toBe(false);
    expect(isFreeTrialBearerToken("")).toBe(false);
  });
});
