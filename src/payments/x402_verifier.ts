import { randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { strictFetchJson } from "../http/strict_fetch.js";
import { canonicalizeJson, sanitizePreview64, sha256Hex } from "../tools/error_sanitizer.js";
import type { Http402Challenge, VerificationOutcome } from "./types.js";
import {
  InMemoryX402ReplayStore,
  X402DuplicateTransactionError,
  type X402ReplayStore,
} from "./x402_replay_store.js";

export const BASE_CAIP2_NETWORK = "eip155:8453";
export const SOLANA_CAIP2_NETWORK = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
export const BASE_USDC_ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const SOLANA_USDC_ASSET = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const USDC_DECIMALS = 6;
const MAX_SIGNATURE_HEADER_BYTES = 16_384;
const MAX_X402_VALID_BEFORE_WINDOW_SEC = 315;
const DEFAULT_SETTLEMENT_LEASE_MS = 30_000;
const DEFAULT_SETTLEMENT_MAX_CONCURRENT = 10;

export interface X402PaymentRequirement {
  readonly scheme: "exact";
  readonly network: string;
  readonly maxAmountRequired: string;
  readonly resource: string;
  readonly description: string;
  readonly asset: string;
  readonly payTo: string;
  readonly maxTimeoutSeconds: number;
  readonly extra?: Readonly<Record<string, unknown>>;
}

export function extractSingleX402PaymentHeader(
  rawHeaders: readonly string[]
): { readonly ok: true; readonly value: string | undefined } | { readonly ok: false; readonly reason: string } {
  const matches: string[] = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const key = (rawHeaders[i] ?? "").toLowerCase();
    if (key === "payment-signature" || key === "x-payment") {
      matches.push(rawHeaders[i + 1] ?? "");
    }
  }
  if (matches.length === 0) {
    return { ok: true, value: undefined };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      reason: "Duplicate or simultaneous Payment-Signature / X-Payment headers are forbidden.",
    };
  }
  const single = matches[0]!;
  if (single.includes(",")) {
    return {
      ok: false,
      reason: "Comma-merged x402 payment headers are forbidden.",
    };
  }
  return { ok: true, value: single };
}

export function computeX402RequestBinding(params: {
  readonly method: string;
  readonly path: string;
  readonly toolName: string;
  readonly argumentsObj: Record<string, unknown>;
}): string {
  return sha256Hex(
    `${params.method.toUpperCase()}|${params.path}|${params.toolName}|${canonicalizeJson(params.argumentsObj)}`
  );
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
  const fixedStr = amountUsd.toFixed(USDC_DECIMALS);
  const [wholePart = "0", fracPart = "0"] = fixedStr.split(".");
  const paddedFrac = fracPart.padEnd(USDC_DECIMALS, "0").slice(0, USDC_DECIMALS);
  const atomic = BigInt(`${wholePart}${paddedFrac}`);
  if (atomic <= 0n || atomic > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`x402 atomic USDC amount out of safe bounds: ${atomic.toString()}`);
  }
  return atomic.toString();
}

export function buildX402Requirement(params: {
  readonly amountUsd: number;
  readonly receiverAddress: string;
  readonly resourceUrl: string;
  readonly description: string;
  readonly network: "base" | "solana";
  readonly requestBinding?: string;
  readonly maxTimeoutSeconds?: number;
}): X402PaymentRequirement {
  const timeoutSec = Math.min(Math.max(1, params.maxTimeoutSeconds ?? 60), 300);
  return {
    scheme: "exact",
    network: params.network === "base" ? BASE_CAIP2_NETWORK : SOLANA_CAIP2_NETWORK,
    maxAmountRequired: toAtomicUsdcUnits(params.amountUsd),
    resource: params.resourceUrl,
    description: params.description,
    asset: params.network === "base" ? BASE_USDC_ASSET : SOLANA_USDC_ASSET,
    payTo: params.receiverAddress,
    maxTimeoutSeconds: timeoutSec,
    ...(params.requestBinding ? { extra: { requestBinding: params.requestBinding } } : {}),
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
  readonly capacityExhausted?: boolean;
}

export class SettlementCapacityLimiter {
  private readonly maxConcurrent: number;
  private readonly leaseMs: number;
  private readonly nowFn: () => number;
  private readonly leases = new Map<string, number>();

  constructor(options?: {
    readonly maxConcurrent?: number;
    readonly leaseMs?: number;
    readonly nowFn?: () => number;
  }) {
    this.maxConcurrent = Math.max(1, options?.maxConcurrent ?? DEFAULT_SETTLEMENT_MAX_CONCURRENT);
    this.leaseMs = Math.max(1_000, options?.leaseMs ?? DEFAULT_SETTLEMENT_LEASE_MS);
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  private reapExpired(nowMs: number): void {
    for (const [id, acquiredAtMs] of this.leases.entries()) {
      if (nowMs - acquiredAtMs >= this.leaseMs) {
        this.leases.delete(id);
      }
    }
  }

  acquire(): (() => void) | null {
    const nowMs = this.nowFn();
    this.reapExpired(nowMs);
    if (this.leases.size >= this.maxConcurrent) {
      return null;
    }
    const id = randomUUID();
    this.leases.set(id, nowMs);
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.leases.delete(id);
      }
    };
  }

  activeCount(): number {
    this.reapExpired(this.nowFn());
    return this.leases.size;
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function constantTimeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.byteLength === bufB.byteLength && timingSafeEqual(bufA, bufB);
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

  if (decodedPayload["asset"] !== undefined && decodedPayload["asset"] !== requirement.asset) {
    return "x402 payment payload asset does not match payment requirement.";
  }

  const accepted = decodedPayload["accepted"];
  if (isPlainObject(accepted)) {
    if (accepted["scheme"] !== undefined && accepted["scheme"] !== requirement.scheme) {
      return "x402 accepted scheme does not match payment requirement.";
    }
    if (accepted["network"] !== undefined && accepted["network"] !== requirement.network) {
      return "x402 accepted network does not match payment requirement.";
    }
    if (accepted["asset"] !== undefined && accepted["asset"] !== requirement.asset) {
      return "x402 accepted asset does not match payment requirement.";
    }
    if (
      accepted["payTo"] !== undefined &&
      String(accepted["payTo"]).toLowerCase() !== requirement.payTo.toLowerCase()
    ) {
      return "x402 accepted payTo does not match payment requirement.";
    }
    if (
      accepted["amount"] !== undefined &&
      String(accepted["amount"]) !== requirement.maxAmountRequired
    ) {
      return "x402 accepted amount does not match payment requirement.";
    }
  }

  const expectedBinding =
    requirement.extra && typeof requirement.extra["requestBinding"] === "string"
      ? requirement.extra["requestBinding"]
      : undefined;
  const acceptedExtra = isPlainObject(accepted) && isPlainObject(accepted["extra"]) ? accepted["extra"] : undefined;
  const nestedPayload = isPlainObject(decodedPayload["payload"]) ? decodedPayload["payload"] : undefined;
  const suppliedBinding =
    typeof decodedPayload["requestBinding"] === "string"
      ? decodedPayload["requestBinding"]
      : typeof acceptedExtra?.["requestBinding"] === "string"
        ? acceptedExtra["requestBinding"]
        : typeof nestedPayload?.["requestBinding"] === "string"
          ? nestedPayload["requestBinding"]
          : undefined;
  if (expectedBinding !== undefined && suppliedBinding !== undefined) {
    if (!constantTimeStringEqual(expectedBinding, suppliedBinding)) {
      return "x402 payment requestBinding does not match request parameters.";
    }
  }

  if (nestedPayload && isPlainObject(nestedPayload["authorization"])) {
    const auth = nestedPayload["authorization"];
    if (
      auth["to"] !== undefined &&
      String(auth["to"]).toLowerCase() !== requirement.payTo.toLowerCase()
    ) {
      return "x402 EIP-3009 authorization recipient does not match payment requirement.";
    }
    if (auth["value"] !== undefined && /^\d+$/.test(String(auth["value"]))) {
      if (BigInt(String(auth["value"])) < BigInt(requirement.maxAmountRequired)) {
        return "x402 EIP-3009 authorization value is below required amount.";
      }
    }
    if (auth["validBefore"] !== undefined && /^\d+$/.test(String(auth["validBefore"]))) {
      const validBeforeSec = Number(auth["validBefore"]);
      const nowSec = Math.floor(Date.now() / 1000);
      if (validBeforeSec <= nowSec) {
        return "x402 EIP-3009 authorization has expired (validBefore in the past).";
      }
      if (validBeforeSec - nowSec > MAX_X402_VALID_BEFORE_WINDOW_SEC) {
        return "x402 EIP-3009 validBefore window exceeds 300s safety cap.";
      }
    }
  }

  if (isNonEmptyString(decodedPayload["signature"])) {
    return null;
  }

  if (
    nestedPayload &&
    (isNonEmptyString(nestedPayload["signature"]) || isNonEmptyString(nestedPayload["transaction"]))
  ) {
    return null;
  }

  return "PAYMENT-SIGNATURE payload is missing required x402 proof fields.";
}

export function extractCanonicalX402NonceKey(decodedPayload: unknown): string {
  if (isPlainObject(decodedPayload)) {
    const nested = isPlainObject(decodedPayload["payload"]) ? decodedPayload["payload"] : undefined;
    const auth = nested && isPlainObject(nested["authorization"]) ? nested["authorization"] : undefined;
    if (auth && isNonEmptyString(auth["from"]) && isNonEmptyString(auth["nonce"])) {
      return sha256Hex(
        `eip3009:${auth["from"].trim().toLowerCase()}:${auth["nonce"].trim().toLowerCase()}`
      );
    }
  }
  return sha256Hex(`payload:${canonicalizeJson(decodedPayload)}`);
}

export function validateX402SignatureHeaderFormat(
  signatureHeader: string,
  requirement: X402PaymentRequirement
): { readonly ok: true; readonly decodedPayload: unknown; readonly signatureHash: string } | { readonly ok: false; readonly reason: string } {
  const trimmed = signatureHeader.trim();
  if (!trimmed) {
    return { ok: false, reason: "Empty PAYMENT-SIGNATURE header." };
  }
  if (Buffer.byteLength(trimmed, "utf8") > MAX_SIGNATURE_HEADER_BYTES) {
    return { ok: false, reason: "PAYMENT-SIGNATURE header exceeds maximum size." };
  }
  const decodedBytes = Buffer.from(trimmed, "base64");
  if (decodedBytes.byteLength > MAX_SIGNATURE_HEADER_BYTES) {
    return { ok: false, reason: "Decoded PAYMENT-SIGNATURE payload exceeds maximum size." };
  }
  let decodedPayload: unknown;
  try {
    const decodedJson = decodedBytes.toString("utf8");
    decodedPayload = JSON.parse(decodedJson) as unknown;
  } catch {
    return { ok: false, reason: "Malformed Base64 JSON in PAYMENT-SIGNATURE header." };
  }
  const validationError = validateX402DecodedPayload(decodedPayload, requirement);
  if (validationError !== null) {
    return { ok: false, reason: validationError };
  }
  const signatureHash = extractCanonicalX402NonceKey(decodedPayload);
  return { ok: true, decodedPayload, signatureHash };
}

export class X402FacilitatorVerifier {
  private readonly facilitatorUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly replayStore: X402ReplayStore;
  private readonly capacityLimiter: SettlementCapacityLimiter;

  constructor(options: {
    readonly facilitatorUrl: string;
    readonly fetchImpl?: typeof fetch;
    readonly timeoutMs?: number;
    readonly replayStore?: X402ReplayStore;
    readonly maxConcurrentSettlements?: number;
    readonly settlementLeaseMs?: number;
  }) {
    this.facilitatorUrl = options.facilitatorUrl.replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.replayStore = options.replayStore ?? new InMemoryX402ReplayStore();
    this.capacityLimiter = new SettlementCapacityLimiter({
      maxConcurrent: options.maxConcurrentSettlements ?? DEFAULT_SETTLEMENT_MAX_CONCURRENT,
      leaseMs: options.settlementLeaseMs ?? DEFAULT_SETTLEMENT_LEASE_MS,
    });
  }

  async verifyAndSettle(
    signatureHeader: string,
    requirement: X402PaymentRequirement,
    signal?: AbortSignal
  ): Promise<X402VerificationResult> {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
    }

    const parsed = validateX402SignatureHeaderFormat(signatureHeader, requirement);
    if (!parsed.ok) {
      return {
        outcome: {
          ok: false,
          rail: "x402",
          reason: parsed.reason,
        },
      };
    }

    const releaseCapacity = this.capacityLimiter.acquire();
    if (releaseCapacity === null) {
      return {
        outcome: {
          ok: false,
          rail: "x402",
          reason: "x402 settlement capacity saturated; retry shortly.",
        },
        capacityExhausted: true,
      };
    }

    const { decodedPayload, signatureHash } = parsed;
    let settled = false;
    let settleInvoked = false;
    let claimed = false;

    try {
      const claim = await this.replayStore.claimSignature(signatureHash);
      if (claim !== "claimed") {
        return {
          outcome: {
            ok: false,
            rail: "x402",
            reason: "Replayed or duplicate x402 payment signature.",
          },
        };
      }
      claimed = true;

      const requestBody = JSON.stringify({
        paymentPayload: decodedPayload,
        paymentRequirements: requirement,
      });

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

      settleInvoked = true;
      let settleRes: z.infer<typeof FacilitatorSettleResponseSchema>;
      try {
        settleRes = await strictFetchJson(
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
      } catch (settleErr: unknown) {
        const reason = settleErr instanceof Error ? settleErr.message : String(settleErr);
        await this.replayStore.markPendingReconciliation?.(signatureHash, reason);
        throw settleErr;
      }

      if (!settleRes.success || !settleRes.transaction) {
        const reason = settleRes.errorReason ?? "x402 facilitator failed to settle payment.";
        await this.replayStore.markPendingReconciliation?.(signatureHash, reason);
        const failureReceipt = {
          success: false,
          network: settleRes.network ?? requirement.network,
          errorReason: sanitizePreview64(reason),
        };
        return {
          outcome: {
            ok: false,
            rail: "x402",
            reason,
          },
          responseHeader: Buffer.from(JSON.stringify(failureReceipt), "utf8").toString("base64"),
        };
      }

      if (settleRes.network && settleRes.network !== requirement.network) {
        const reason = "x402 settlement network does not match payment requirement.";
        await this.replayStore.markPendingReconciliation?.(signatureHash, reason);
        const failureReceipt = {
          success: false,
          network: settleRes.network,
          errorReason: sanitizePreview64(reason),
        };
        return {
          outcome: {
            ok: false,
            rail: "x402",
            reason,
          },
          responseHeader: Buffer.from(JSON.stringify(failureReceipt), "utf8").toString("base64"),
        };
      }

      if (await this.replayStore.hasSettledTransaction(settleRes.transaction)) {
        const reason = "Replayed x402 settlement transaction.";
        await this.replayStore.markPendingReconciliation?.(signatureHash, reason);
        return {
          outcome: {
            ok: false,
            rail: "x402",
            reason,
          },
        };
      }

      try {
        await this.replayStore.markSettled(signatureHash, settleRes.transaction);
      } catch (err: unknown) {
        if (err instanceof X402DuplicateTransactionError) {
          return {
            outcome: {
              ok: false,
              rail: "x402",
              reason: "Replayed x402 settlement transaction.",
            },
          };
        }
        throw err;
      }
      settled = true;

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
      releaseCapacity();
      if (claimed && !settled && !settleInvoked) {
        try {
          await this.replayStore.releaseSignature(signatureHash);
        } catch (cleanupErr: unknown) {
          const message = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
          process.stderr.write(
            `${JSON.stringify({ severity: "ERROR", event: "x402_replay_release_failed", signatureHash, error: message })}\n`
          );
        }
      }
    }
  }
}
