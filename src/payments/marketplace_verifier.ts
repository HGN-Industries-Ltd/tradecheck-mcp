import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { strictFetchJson } from "../http/strict_fetch.js";
import type { Http402Challenge, VerificationOutcome } from "./types.js";

const LICENSE_KEY_PATTERN = /^[\x21-\x7e]{16,128}$/;
export const MAX_CACHE_ENTRIES = 10_000;
const DEFAULT_CACHE_TTL_MS = 60_000;
export const DEFAULT_NEGATIVE_CACHE_TTL_MS = 10_000;
const DEFAULT_MAX_CACHED_CALLS = 5;

const MarketplaceVerifyResponseSchema = z.object({
  active: z.boolean(),
  keyId: z.string().min(1),
  tier: z.string().min(1),
  remainingCalls: z.number().int().nonnegative(),
});

type CachedLicenseEntry =
  | {
      readonly status: "valid";
      readonly keyId: string;
      readonly tier: string;
      readonly toolName: string;
      remainingCalls: number;
      windowCallsRemaining: number;
      readonly expiresAtMs: number;
    }
  | {
      readonly status: "invalid";
      readonly reason: string;
      readonly expiresAtMs: number;
    };

interface InFlightVerification {
  readonly promise: Promise<void>;
  readonly controller: AbortController;
  liveWaiters: number;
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

function awaitWithAbort(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(
      signal.reason ?? new DOMException("The operation was aborted.", "AbortError")
    );
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

export class MarketplaceLicenseVerifier {
  private readonly apiKey: string;
  private readonly verifyUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly cacheTtlMs: number;
  private readonly negativeCacheTtlMs: number;
  private readonly maxCacheEntries: number;
  private readonly maxCachedCalls: number;
  private readonly nowFn: () => number;
  private readonly cache = new Map<string, CachedLicenseEntry>();
  private readonly inFlight = new Map<string, InFlightVerification>();

  constructor(options: {
    readonly apiKey: string;
    readonly verifyUrl: string;
    readonly fetchImpl?: typeof fetch;
    readonly cacheTtlMs?: number;
    readonly negativeCacheTtlMs?: number;
    readonly maxCacheEntries?: number;
    readonly maxCachedCalls?: number;
    readonly nowFn?: () => number;
  }) {
    this.apiKey = options.apiKey;
    this.verifyUrl = options.verifyUrl;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.negativeCacheTtlMs = options.negativeCacheTtlMs ?? DEFAULT_NEGATIVE_CACHE_TTL_MS;
    this.maxCacheEntries = options.maxCacheEntries ?? MAX_CACHE_ENTRIES;
    this.maxCachedCalls = options.maxCachedCalls ?? DEFAULT_MAX_CACHED_CALLS;
    this.nowFn = options.nowFn ?? Date.now;
  }

  private setCacheEntry(cacheKey: string, entry: CachedLicenseEntry): void {
    if (this.cache.has(cacheKey)) {
      this.cache.delete(cacheKey);
    } else if (this.cache.size >= this.maxCacheEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(cacheKey, entry);
  }

  private consumeCachedEntry(cacheKey: string, now: number): VerificationOutcome | null {
    const cached = this.cache.get(cacheKey);
    if (!cached) {
      return null;
    }
    if (cached.expiresAtMs <= now) {
      this.cache.delete(cacheKey);
      return null;
    }
    if (cached.status === "invalid") {
      return {
        ok: false,
        rail: "mcp_marketplace_key",
        reason: cached.reason,
      };
    }
    if (cached.remainingCalls <= 0) {
      return {
        ok: false,
        rail: "mcp_marketplace_key",
        reason: "MCP Marketplace license key call quota exhausted.",
      };
    }
    if (cached.windowCallsRemaining <= 0) {
      this.cache.delete(cacheKey);
      return null;
    }
    cached.remainingCalls -= 1;
    cached.windowCallsRemaining -= 1;
    return {
      ok: true,
      rail: "mcp_marketplace_key",
      settlementId: `mkt_${cached.keyId}_${randomUUID().slice(0, 8)}`,
    };
  }

  private startUpstreamLookup(
    cacheKey: string,
    trimmed: string,
    toolName: string
  ): InFlightVerification {
    const controller = new AbortController();
    const lookupPromise = (async () => {
      try {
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
            signal: controller.signal,
            fetchImpl: this.fetchImpl,
          },
          MarketplaceVerifyResponseSchema
        );

        const completedAt = this.nowFn();
        if (!response.active) {
          this.setCacheEntry(cacheKey, {
            status: "invalid",
            reason: "MCP Marketplace license key is inactive or revoked.",
            expiresAtMs: completedAt + this.negativeCacheTtlMs,
          });
          return;
        }

        if (response.remainingCalls <= 0) {
          this.setCacheEntry(cacheKey, {
            status: "invalid",
            reason: "MCP Marketplace license key call quota exhausted.",
            expiresAtMs: completedAt + this.negativeCacheTtlMs,
          });
          return;
        }

        this.setCacheEntry(cacheKey, {
          status: "valid",
          keyId: response.keyId,
          tier: response.tier,
          toolName,
          remainingCalls: response.remainingCalls,
          windowCallsRemaining: Math.min(response.remainingCalls, this.maxCachedCalls),
          expiresAtMs: completedAt + this.cacheTtlMs,
        });
      } finally {
        this.inFlight.delete(cacheKey);
      }
    })();

    const entry: InFlightVerification = {
      promise: lookupPromise,
      controller,
      liveWaiters: 0,
    };
    this.inFlight.set(cacheKey, entry);
    return entry;
  }

  async verify(
    rawLicenseKey: string,
    toolName: string,
    signal?: AbortSignal
  ): Promise<VerificationOutcome> {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
    }

    const trimmed = rawLicenseKey.trim();
    if (!LICENSE_KEY_PATTERN.test(trimmed)) {
      return {
        ok: false,
        rail: "mcp_marketplace_key",
        reason: "Invalid x-mcp-license-key format.",
      };
    }

    const cacheKey = createHash("sha256").update(`${trimmed}\0${toolName}`).digest("hex");
    const cachedHit = this.consumeCachedEntry(cacheKey, this.nowFn());
    if (cachedHit) {
      return cachedHit;
    }

    let flight = this.inFlight.get(cacheKey);
    if (!flight) {
      flight = this.startUpstreamLookup(cacheKey, trimmed, toolName);
    }

    flight.liveWaiters += 1;
    let decremented = false;
    const releaseWaiter = (): void => {
      if (decremented) {
        return;
      }
      decremented = true;
      flight.liveWaiters -= 1;
      if (flight.liveWaiters <= 0 && !flight.controller.signal.aborted) {
        flight.controller.abort(
          signal?.reason ?? new DOMException("All waiting callers aborted.", "AbortError")
        );
      }
    };

    const onCallerAbort = (): void => {
      releaseWaiter();
    };
    signal?.addEventListener("abort", onCallerAbort, { once: true });

    try {
      await awaitWithAbort(flight.promise, signal);
    } finally {
      signal?.removeEventListener("abort", onCallerAbort);
      if (!decremented) {
        decremented = true;
        flight.liveWaiters -= 1;
      }
    }

    const freshResult = this.consumeCachedEntry(cacheKey, this.nowFn());
    if (freshResult) {
      return freshResult;
    }

    return {
      ok: false,
      rail: "mcp_marketplace_key",
      reason: "MCP Marketplace license key verification expired before completion.",
    };
  }
}
