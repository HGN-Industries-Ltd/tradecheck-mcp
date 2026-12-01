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

  it("rejects empty/non-object/mismatched x402 payloads locally before contacting /verify", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const verifier = new X402FacilitatorVerifier({
      facilitatorUrl: "https://x402.org/facilitator",
      fetchImpl: fetchMock,
    });

    const invalidPayloads = [
      "e30=", // {}
      Buffer.from("[]").toString("base64"),
      Buffer.from("null").toString("base64"),
      Buffer.from('"string"').toString("base64"),
      Buffer.from(JSON.stringify({ signature: "" })).toString("base64"),
      Buffer.from(JSON.stringify({ payload: {} })).toString("base64"),
      Buffer.from(JSON.stringify({ signature: "0xsig", network: "eip155:84532" })).toString("base64"),
      Buffer.from(JSON.stringify({ signature: "0xsig", scheme: "upto" })).toString("base64"),
    ];

    for (const badHeader of invalidPayloads) {
      const res = await verifier.verifyAndSettle(badHeader, requirement);
      expect(res.outcome.ok).toBe(false);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects settlement network mismatches, replayed transactions, and aborts before /settle on client disconnect", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      // Call 1: testnet network mismatch
      .mockResolvedValueOnce(new Response(JSON.stringify({ isValid: true }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ success: true, transaction: "0xtestnet_tx", network: "eip155:84532" }),
          { status: 200 }
        )
      )
      // Call 2: legitimate settlement
      .mockResolvedValueOnce(new Response(JSON.stringify({ isValid: true }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ success: true, transaction: "0xmainnet_tx_1", network: BASE_CAIP2_NETWORK }),
          { status: 200 }
        )
      )
      // Call 3: distinct signature returning replayed transaction ID
      .mockResolvedValueOnce(new Response(JSON.stringify({ isValid: true }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ success: true, transaction: "0xmainnet_tx_1", network: BASE_CAIP2_NETWORK }),
          { status: 200 }
        )
      );

    const verifier = new X402FacilitatorVerifier({
      facilitatorUrl: "https://x402.org/facilitator",
      fetchImpl: fetchMock,
    });

    const sig1 = Buffer.from(JSON.stringify({ signature: "0xsig1" })).toString("base64");
    const wrongNetwork = await verifier.verifyAndSettle(sig1, requirement);
    expect(wrongNetwork.outcome.ok).toBe(false);
    if (!wrongNetwork.outcome.ok) {
      expect(wrongNetwork.outcome.reason).toMatch(/network/i);
    }

    const sig2 = Buffer.from(JSON.stringify({ signature: "0xsig2" })).toString("base64");
    const firstValid = await verifier.verifyAndSettle(sig2, requirement);
    expect(firstValid.outcome.ok).toBe(true);

    // Same PAYMENT-SIGNATURE replayed immediately (rejected before hitting facilitator)
    const replayedSameSig = await verifier.verifyAndSettle(sig2, requirement);
    expect(replayedSameSig.outcome.ok).toBe(false);
    if (!replayedSameSig.outcome.ok) {
      expect(replayedSameSig.outcome.reason).toMatch(/replay/i);
    }
    expect(fetchMock).toHaveBeenCalledTimes(4);

    // Distinct PAYMENT-SIGNATURE whose facilitator returns the already-settled transaction ID
    const sig3 = Buffer.from(JSON.stringify({ signature: "0xsig3" })).toString("base64");
    const replayedTx = await verifier.verifyAndSettle(sig3, requirement);
    expect(replayedTx.outcome.ok).toBe(false);
    if (!replayedTx.outcome.ok) {
      expect(replayedTx.outcome.reason).toMatch(/replay/i);
    }

    // Abort between /verify and /settle must prevent calling /settle
    const controller = new AbortController();
    const abortFetch = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith("/verify")) {
        controller.abort(new Error("client_disconnected_mid_verify"));
        return new Response(JSON.stringify({ isValid: true }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ success: true, transaction: "0xshould_never_settle", network: BASE_CAIP2_NETWORK }),
        { status: 200 }
      );
    });
    const abortVerifier = new X402FacilitatorVerifier({
      facilitatorUrl: "https://x402.org/facilitator",
      fetchImpl: abortFetch,
    });
    const sig4 = Buffer.from(JSON.stringify({ signature: "0xsig4" })).toString("base64");
    await expect(abortVerifier.verifyAndSettle(sig4, requirement, controller.signal)).rejects.toThrow(
      /client_disconnected_mid_verify/
    );
    expect(abortFetch).toHaveBeenCalledTimes(1);
  });
});
