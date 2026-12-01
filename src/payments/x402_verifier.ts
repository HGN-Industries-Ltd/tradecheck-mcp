import { createHash } from "node:crypto";
import { z } from "zod";
import { strictFetchJson } from "../http/strict_fetch.js";
import type { Http402Challenge, VerificationOutcome } from "./types.js";

export const BASE_CAIP2_NETWORK = "eip155:8453";
export const SOLANA_CAIP2_NETWORK = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
export const BASE_USDC_ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const SOLANA_USDC_ASSET = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const USDC_DECIMALS = 6;
const MAX_SETTLED_REPLAY_ENTRIES = 10_000;
const MAX_SIGNATURE_HEADER_BYTES = 16_384;

export interface X402PaymentRequirement {
  readonly scheme: "exact";
  readonly network: string;
  readonly maxAmountRequired: string;
  readonly resource: string;
  readonly description: string;
  readonly asset: string;
  readonly payTo: string;
  readonly maxTimeoutSeconds: number;
}

const FacilitatorVerifyResponseSchema = z.object({
  isValid: z.boolean(),
  invalidReason: z.string().optional(),
});

const FacilitatorSettleResponseSchema = z.object({
  success: z.boolean(),
  transaction: z.string().min(1).optional(),
  network: z.string().min(1).optional(),
  errorReason: z.string().optional(),
});

export function toAtomicUsdcUnits(amountUsd: number): string {
  if (!Number.isFinite(amountUsd) || amountUsd <= 0) {
    throw new Error(`Invalid USD amount for x402: ${amountUsd}`);
  }
  return String(Math.round(amountUsd * 10 ** USDC_DECIMALS));
}

export function buildX402Requirement(params: {
  readonly amountUsd: number;
  readonly receiverAddress: string;
  readonly resourceUrl: string;
  readonly description: string;
  readonly network: "base" | "solana";
}): X402PaymentRequirement {
  return {
    scheme: "exact",
    network: params.network === "base" ? BASE_CAIP2_NETWORK : SOLANA_CAIP2_NETWORK,
    maxAmountRequired: toAtomicUsdcUnits(params.amountUsd),
    resource: params.resourceUrl,
    description: params.description,
    asset: params.network === "base" ? BASE_USDC_ASSET : SOLANA_USDC_ASSET,
    payTo: params.receiverAddress,
    maxTimeoutSeconds: 60,
  };
}

export function buildX402ChallengeHeader(requirement: X402PaymentRequirement): string {
  const envelope = {
    x402Version: 2,
    accepts: [requirement],
  };
  return Buffer.from(JSON.stringify(envelope), "utf8").toString("base64");
}

export function buildX402ChallengeDescriptor(params: {
  readonly amountUsd: number;
  readonly receiverAddress: string;
  readonly network: "base" | "solana";
}): Extract<Http402Challenge, { rail: "x402" }> {
  return {
    rail: "x402",
    network: params.network,
    amountUsd: params.amountUsd,
    receiverAddress: params.receiverAddress,
  };
}

export interface X402VerificationResult {
  readonly outcome: VerificationOutcome;
  readonly responseHeader?: string;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateX402DecodedPayload(
  decodedPayload: unknown,
  requirement: X402PaymentRequirement
): string | null {
  if (!isPlainObject(decodedPayload)) {
    return "PAYMENT-SIGNATURE payload must be a JSON object.";
  }

  if (decodedPayload["network"] !== undefined && decodedPayload["network"] !== requirement.network) {
    return "x402 payment payload network does not match payment requirement.";
  }

  if (decodedPayload["scheme"] !== undefined && decodedPayload["scheme"] !== requirement.scheme) {
    return "x402 payment payload scheme does not match payment requirement.";
  }

  if (isNonEmptyString(decodedPayload["signature"])) {
    return null;
  }

  const nestedPayload = decodedPayload["payload"];
  if (
    isPlainObject(nestedPayload) &&
    (isNonEmptyString(nestedPayload["signature"]) || isNonEmptyString(nestedPayload["transaction"]))
  ) {
    return null;
  }

  return "PAYMENT-SIGNATURE payload is missing required x402 proof fields.";
}

function addBoundedEntry(set: Set<string>, value: string, maxEntries: number): void {
  if (set.has(value)) {
    return;
  }
  if (set.size >= maxEntries) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) {
      set.delete(oldest);
    }
  }
  set.add(value);
}

export class X402FacilitatorVerifier {
  private readonly facilitatorUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly inFlightSignatures = new Set<string>();
  private readonly settledSignatures = new Set<string>();
  private readonly settledTransactions = new Set<string>();

  constructor(options: {
    readonly facilitatorUrl: string;
    readonly fetchImpl?: typeof fetch;
    readonly timeoutMs?: number;
  }) {
    this.facilitatorUrl = options.facilitatorUrl.replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 5000;
  }

  async verifyAndSettle(
    signatureHeader: string,
    requirement: X402PaymentRequirement,
    signal?: AbortSignal
  ): Promise<X402VerificationResult> {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
    }

    const trimmed = signatureHeader.trim();
    if (!trimmed) {
      return {
        outcome: { ok: false, rail: "x402", reason: "Empty PAYMENT-SIGNATURE header." },
      };
    }

    if (Buffer.byteLength(trimmed, "utf8") > MAX_SIGNATURE_HEADER_BYTES) {
      return {
        outcome: { ok: false, rail: "x402", reason: "PAYMENT-SIGNATURE header exceeds maximum size." },
      };
    }

    let decodedPayload: unknown;
    try {
      const decodedJson = Buffer.from(trimmed, "base64").toString("utf8");
      decodedPayload = JSON.parse(decodedJson) as unknown;
    } catch {
      return {
        outcome: {
          ok: false,
          rail: "x402",
          reason: "Malformed Base64 JSON in PAYMENT-SIGNATURE header.",
        },
      };
    }

    const validationError = validateX402DecodedPayload(decodedPayload, requirement);
    if (validationError !== null) {
      return {
        outcome: {
          ok: false,
          rail: "x402",
          reason: validationError,
        },
      };
    }

    const signatureHash = createHash("sha256").update(trimmed).digest("hex");
    if (this.settledSignatures.has(signatureHash) || this.inFlightSignatures.has(signatureHash)) {
      return {
        outcome: {
          ok: false,
          rail: "x402",
          reason: "Replayed or duplicate x402 payment signature.",
        },
      };
    }

    const requestBody = JSON.stringify({
      paymentPayload: decodedPayload,
      paymentRequirements: requirement,
    });

    this.inFlightSignatures.add(signatureHash);
    try {
      const verifyRes = await strictFetchJson(
        `${this.facilitatorUrl}/verify`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: requestBody,
          maxRetries: 0,
          timeoutMs: this.timeoutMs,
          ...(signal ? { signal } : {}),
          fetchImpl: this.fetchImpl,
        },
        FacilitatorVerifyResponseSchema
      );

      if (!verifyRes.isValid) {
        return {
          outcome: {
            ok: false,
            rail: "x402",
            reason: verifyRes.invalidReason ?? "x402 facilitator rejected payment signature.",
          },
        };
      }

      if (signal?.aborted) {
        throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
      }

      const settleRes = await strictFetchJson(
        `${this.facilitatorUrl}/settle`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: requestBody,
          maxRetries: 0,
          timeoutMs: this.timeoutMs,
          ...(signal ? { signal } : {}),
          fetchImpl: this.fetchImpl,
        },
        FacilitatorSettleResponseSchema
      );

      if (!settleRes.success || !settleRes.transaction) {
        return {
          outcome: {
            ok: false,
            rail: "x402",
            reason: settleRes.errorReason ?? "x402 facilitator failed to settle payment.",
          },
        };
      }

      if (settleRes.network && settleRes.network !== requirement.network) {
        return {
          outcome: {
            ok: false,
            rail: "x402",
            reason: "x402 settlement network does not match payment requirement.",
          },
        };
      }

      if (this.settledTransactions.has(settleRes.transaction)) {
        return {
          outcome: {
            ok: false,
            rail: "x402",
            reason: "Replayed x402 settlement transaction.",
          },
        };
      }

      addBoundedEntry(this.settledTransactions, settleRes.transaction, MAX_SETTLED_REPLAY_ENTRIES);
      addBoundedEntry(this.settledSignatures, signatureHash, MAX_SETTLED_REPLAY_ENTRIES);

      const receiptPayload = {
        success: true,
        transaction: settleRes.transaction,
        network: settleRes.network ?? requirement.network,
      };
      const responseHeader = Buffer.from(JSON.stringify(receiptPayload), "utf8").toString("base64");

      return {
        outcome: {
          ok: true,
          rail: "x402",
          settlementId: settleRes.transaction,
        },
        responseHeader,
      };
    } finally {
      this.inFlightSignatures.delete(signatureHash);
    }
  }
}
