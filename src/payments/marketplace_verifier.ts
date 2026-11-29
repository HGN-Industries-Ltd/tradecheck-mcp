import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { strictFetchJson } from "../http/strict_fetch.js";
import type { Http402Challenge, VerificationOutcome } from "./types.js";

const LICENSE_KEY_PATTERN = /^[\x21-\x7e]{16,128}$/;
const MAX_CACHE_ENTRIES = 1000;
const DEFAULT_CACHE_TTL_MS = 60_000;

const MarketplaceVerifyResponseSchema = z.object({
  active: z.boolean(),
  keyId: z.string().min(1),
  tier: z.string().min(1),
  remainingCalls: z.number().int().nonnegative(),
});

interface CachedLicenseEntry {
  readonly keyId: string;
  remainingCalls: number;
  readonly expiresAtMs: number;
}

export function buildMarketplaceChallengeDescriptor(
  priceUsd: number
): Extract<Http402Challenge, { rail: "mcp_marketplace_key" }> {
  return {
    rail: "mcp_marketplace_key",
    headerName: "x-mcp-license-key",
    priceUsd,
  };
}

export class MarketplaceLicenseVerifier {
  private readonly apiKey: string;
  private readonly verifyUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly cacheTtlMs: number;
  private readonly nowFn: () => number;
  private readonly cache = new Map<string, CachedLicenseEntry>();

  constructor(options: {
    readonly apiKey: string;
    readonly verifyUrl: string;
    readonly fetchImpl?: typeof fetch;
    readonly cacheTtlMs?: number;
    readonly nowFn?: () => number;
  }) {
    this.apiKey = options.apiKey;
    this.verifyUrl = options.verifyUrl;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.nowFn = options.nowFn ?? Date.now;
  }

  async verify(rawLicenseKey: string, toolName: string): Promise<VerificationOutcome> {
    const trimmed = rawLicenseKey.trim();
    if (!LICENSE_KEY_PATTERN.test(trimmed)) {
      return {
        ok: false,
        rail: "mcp_marketplace_key",
        reason: "Invalid x-mcp-license-key format.",
      };
    }

    const keyHash = createHash("sha256").update(trimmed).digest("hex");
    const now = this.nowFn();
    const cached = this.cache.get(keyHash);
    if (cached && cached.expiresAtMs > now) {
      if (cached.remainingCalls <= 0) {
        return {
          ok: false,
          rail: "mcp_marketplace_key",
          reason: "MCP Marketplace license key call quota exhausted.",
        };
      }
      cached.remainingCalls -= 1;
      return {
        ok: true,
        rail: "mcp_marketplace_key",
        settlementId: `mkt_${cached.keyId}_${randomUUID().slice(0, 8)}`,
      };
    }

    const response = await strictFetchJson(
      this.verifyUrl,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({ licenseKey: trimmed, toolName }),
        maxRetries: 0,
        fetchImpl: this.fetchImpl,
      },
      MarketplaceVerifyResponseSchema
    );

    if (!response.active) {
      this.cache.delete(keyHash);
      return {
        ok: false,
        rail: "mcp_marketplace_key",
        reason: "MCP Marketplace license key is inactive or revoked.",
      };
    }

    if (response.remainingCalls <= 0) {
      this.cache.delete(keyHash);
      return {
        ok: false,
        rail: "mcp_marketplace_key",
        reason: "MCP Marketplace license key call quota exhausted.",
      };
    }

    if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(keyHash, {
      keyId: response.keyId,
      remainingCalls: response.remainingCalls - 1,
      expiresAtMs: now + this.cacheTtlMs,
    });

    return {
      ok: true,
      rail: "mcp_marketplace_key",
      settlementId: `mkt_${response.keyId}_${randomUUID().slice(0, 8)}`,
    };
  }
}
