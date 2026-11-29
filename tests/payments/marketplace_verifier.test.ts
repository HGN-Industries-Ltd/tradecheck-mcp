import { describe, expect, it, vi } from "vitest";
import { FatalUpstreamHttpError } from "../../src/http/strict_fetch.js";
import { MarketplaceLicenseVerifier } from "../../src/payments/marketplace_verifier.js";

describe("MarketplaceLicenseVerifier", () => {
  it("rejects malformed keys before network call, caches valid keys within TTL, and enforces quota", async () => {
    let nowMs = 1_000_000;
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({ active: true, keyId: "key_42", tier: "pro_29", remainingCalls: 2 }),
        { status: 200 }
      )
    );

    const verifier = new MarketplaceLicenseVerifier({
      apiKey: "mkt_secret_key",
      verifyUrl: "https://marketplace.example/v1/verify",
      fetchImpl: fetchMock,
      cacheTtlMs: 60_000,
      nowFn: () => nowMs,
    });

    const shortKey = await verifier.verify("too-short", "tariff_lookup");
    expect(shortKey.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    const validKey = "mcp_live_key_1234567890abcdef";
    const first = await verifier.verify(validKey, "tariff_lookup");
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.settlementId).toMatch(/^mkt_key_42_/);
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const second = await verifier.verify(validKey, "tariff_lookup");
    expect(second.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const thirdExhausted = await verifier.verify(validKey, "tariff_lookup");
    expect(thirdExhausted).toEqual({
      ok: false,
      rail: "mcp_marketplace_key",
      reason: "MCP Marketplace license key call quota exhausted.",
    });

    nowMs += 61_000;
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ active: false, keyId: "key_42", tier: "pro_29", remainingCalls: 0 }), {
        status: 200,
      })
    );
    const revoked = await verifier.verify(validKey, "tariff_lookup");
    expect(revoked.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("fails closed with zero retries when marketplace upstream returns 401/500", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("unauthorized", { status: 401 }));
    const verifier = new MarketplaceLicenseVerifier({
      apiKey: "mkt_bad",
      verifyUrl: "https://marketplace.example/v1/verify",
      fetchImpl: fetchMock,
    });

    await expect(
      verifier.verify("mcp_live_key_1234567890abcdef", "tariff_lookup")
    ).rejects.toThrow(FatalUpstreamHttpError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
