import { describe, expect, it, vi } from "vitest";
import { FatalUpstreamHttpError } from "../../src/http/strict_fetch.js";
import {
  BASE_CAIP2_NETWORK,
  BASE_USDC_ASSET,
  X402FacilitatorVerifier,
  buildX402ChallengeHeader,
  buildX402Requirement,
  toAtomicUsdcUnits,
} from "../../src/payments/x402_verifier.js";

describe("x402 facilitator verifier & codec", () => {
  const requirement = buildX402Requirement({
    amountUsd: 0.07,
    receiverAddress: "0x1111111111111111111111111111111111111111",
    resourceUrl: "https://api.paidmcp.dev/mcp",
    description: "PaidMCP freight_landed_cost",
    network: "base",
  });

  it("encodes exact atomic USDC units into Base64 PAYMENT-REQUIRED header", () => {
    expect(toAtomicUsdcUnits(0.03)).toBe("30000");
    expect(toAtomicUsdcUnits(0.07)).toBe("70000");
    expect(() => toAtomicUsdcUnits(0)).toThrow();

    const header = buildX402ChallengeHeader(requirement);
    const decoded = JSON.parse(Buffer.from(header, "base64").toString("utf8")) as {
      x402Version: number;
      accepts: Array<{ network: string; asset: string; maxAmountRequired: string }>;
    };
    expect(decoded.x402Version).toBe(2);
    expect(decoded.accepts[0]?.network).toBe(BASE_CAIP2_NETWORK);
    expect(decoded.accepts[0]?.asset).toBe(BASE_USDC_ASSET);
    expect(decoded.accepts[0]?.maxAmountRequired).toBe("70000");
  });

  it("verifies and settles valid signature via facilitator and emits PAYMENT-RESPONSE header", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ isValid: true }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ success: true, transaction: "0xabc123tx", network: BASE_CAIP2_NETWORK }),
          { status: 200 }
        )
      );

    const verifier = new X402FacilitatorVerifier({
      facilitatorUrl: "https://x402.org/facilitator/",
      fetchImpl: fetchMock,
    });
    const sig = Buffer.from(JSON.stringify({ signature: "0xsig", payer: "0xpayer" })).toString("base64");
    const result = await verifier.verifyAndSettle(sig, requirement);

    expect(result.outcome).toEqual({
      ok: true,
      rail: "x402",
      settlementId: "0xabc123tx",
    });
    expect(result.responseHeader).toBeDefined();
    const receipt = JSON.parse(Buffer.from(result.responseHeader!, "base64").toString("utf8")) as {
      transaction: string;
    };
    expect(receipt.transaction).toBe("0xabc123tx");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rejects malformed signature without calling facilitator, stops on verify failure, and halts on 401/403", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const verifier = new X402FacilitatorVerifier({
      facilitatorUrl: "https://x402.org/facilitator",
      fetchImpl: fetchMock,
    });

    const malformed = await verifier.verifyAndSettle("not-json-base64!!!", requirement);
    expect(malformed.outcome.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ isValid: false, invalidReason: "expired_nonce" }), { status: 200 })
    );
    const sig = Buffer.from(JSON.stringify({ signature: "0xbad" })).toString("base64");
    const rejected = await verifier.verifyAndSettle(sig, requirement);
    expect(rejected.outcome).toEqual({
      ok: false,
      rail: "x402",
      reason: "expired_nonce",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockResolvedValueOnce(new Response("unauthorized", { status: 401 }));
    await expect(verifier.verifyAndSettle(sig, requirement)).rejects.toThrow(FatalUpstreamHttpError);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const emptySig = await verifier.verifyAndSettle("   ", requirement);
    expect(emptySig.outcome.ok).toBe(false);

    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ isValid: true }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: false, errorReason: "insufficient_balance" }), {
          status: 200,
        })
      );
    const failedSettle = await verifier.verifyAndSettle(sig, requirement);
    expect(failedSettle.outcome).toEqual({
      ok: false,
      rail: "x402",
      reason: "insufficient_balance",
    });

    const solReq = buildX402Requirement({
      amountUsd: 0.03,
      receiverAddress: "So11111111111111111111111111111111111111112",
      resourceUrl: "https://api.paidmcp.dev/mcp",
      description: "Solana test",
      network: "solana",
    });
    expect(solReq.network).toContain("solana:");
  });
});
