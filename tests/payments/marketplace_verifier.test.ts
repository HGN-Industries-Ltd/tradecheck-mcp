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

  it("scopes cache by toolName so authorizing one tool cannot bypass verification for another tool", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { toolName?: string };
      if (body.toolName === "tariff_lookup") {
        return new Response(
          JSON.stringify({ active: true, keyId: "key_scope", tier: "starter", remainingCalls: 10 }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({ active: false, keyId: "key_scope", tier: "starter", remainingCalls: 0 }),
        { status: 200 }
      );
    });

    const verifier = new MarketplaceLicenseVerifier({
      apiKey: "mkt_secret_key",
      verifyUrl: "https://marketplace.example/v1/verify",
      fetchImpl: fetchMock,
    });

    const key = "mcp_live_scoped_key_1234567890";
    const allowed = await verifier.verify(key, "tariff_lookup");
    expect(allowed.ok).toBe(true);

    const deniedOtherTool = await verifier.verify(key, "freight_landed_cost");
    expect(deniedOtherTool.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("coalesces concurrent cache-miss requests and prevents quota amplification on remainingCalls=1", async () => {
    let resolveFetch!: (response: Response) => void;
    const fetchMock = vi.fn<typeof fetch>(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        })
    );

    const verifier = new MarketplaceLicenseVerifier({
      apiKey: "mkt_secret_key",
      verifyUrl: "https://marketplace.example/v1/verify",
      fetchImpl: fetchMock,
    });

    const key = "mcp_live_race_key_1234567890";
    const pending = Promise.all(
      Array.from({ length: 5 }, () => verifier.verify(key, "tariff_lookup"))
    );

    await Promise.resolve();
    resolveFetch(
      new Response(
        JSON.stringify({ active: true, keyId: "key_race", tier: "pro", remainingCalls: 1 }),
        { status: 200 }
      )
    );

    const outcomes = await pending;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(outcomes.filter((o) => o.ok)).toHaveLength(1);
    expect(outcomes.filter((o) => !o.ok)).toHaveLength(4);
  });

  it("negatively caches inactive/exhausted keys for 10s, enforces bounded FIFO cache size, and propagates AbortSignal", async () => {
    let nowMs = 5_000_000;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(
      async () =>
        new Response(
          JSON.stringify({ active: false, keyId: "key_bad", tier: "none", remainingCalls: 0 }),
          { status: 200 }
        )
    );

    const verifier = new MarketplaceLicenseVerifier({
      apiKey: "mkt_secret_key",
      verifyUrl: "https://marketplace.example/v1/verify",
      fetchImpl: fetchMock,
      nowFn: () => nowMs,
      maxCacheEntries: 2,
    });

    const badKey = "mcp_live_revoked_key_1234567890";
    const first = await verifier.verify(badKey, "tariff_lookup");
    const second = await verifier.verify(badKey, "tariff_lookup");
    expect(first.ok).toBe(false);
    expect(second.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    nowMs += 10_001;
    const afterNegTtl = await verifier.verify(badKey, "tariff_lookup");
    expect(afterNegTtl.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // FIFO eviction with maxCacheEntries=2
    await verifier.verify("mcp_live_evict_key_a_123456789", "tariff_lookup");
    await verifier.verify("mcp_live_evict_key_b_123456789", "tariff_lookup");
    expect(fetchMock).toHaveBeenCalledTimes(4);
    // badKey was evicted by FIFO, so calling it again re-queries upstream
    await verifier.verify(badKey, "tariff_lookup");
    expect(fetchMock).toHaveBeenCalledTimes(5);

    const aborted = new AbortController();
    aborted.abort(new Error("client_aborted"));
    await expect(
      verifier.verify("mcp_live_abort_key_1234567890", "tariff_lookup", aborted.signal)
    ).rejects.toThrow(/client_aborted/);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });
});
