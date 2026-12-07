export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly limit: number;
  readonly remaining: number;
  readonly retryAfterSec: number;
}

export interface UnauthenticatedRateLimitConfig {
  readonly mcpDiscoveryPerMinute: number;
  readonly checkoutSuccessPerMinute: number;
  readonly publicPagesPerMinute: number;
  readonly windowMs: number;
}

export interface IpRateLimiter {
  check(bucket: string, clientIp: string, maxRequests: number, windowMs: number): RateLimitDecision;
}

interface WindowCounter {
  count: number;
  resetAtMs: number;
}

const DEFAULT_MAX_TRACKED_KEYS = 10_000;

export class InMemoryIpRateLimiter implements IpRateLimiter {
  private readonly nowFn: () => number;
  private readonly maxTrackedKeys: number;
  private readonly windows = new Map<string, WindowCounter>();

  constructor(options?: { readonly nowFn?: () => number; readonly maxTrackedKeys?: number }) {
    this.nowFn = options?.nowFn ?? (() => Date.now());
    this.maxTrackedKeys = options?.maxTrackedKeys ?? DEFAULT_MAX_TRACKED_KEYS;
  }

  size(): number {
    return this.windows.size;
  }

  check(bucket: string, clientIp: string, maxRequests: number, windowMs: number): RateLimitDecision {
    const nowMs = this.nowFn();
    const key = `${bucket}:${clientIp}`;
    const current = this.windows.get(key);

    if (!current || nowMs >= current.resetAtMs) {
      this.evictIfFull(nowMs);
      this.windows.delete(key);
      this.windows.set(key, { count: 1, resetAtMs: nowMs + windowMs });
      return {
        allowed: true,
        limit: maxRequests,
        remaining: Math.max(0, maxRequests - 1),
        retryAfterSec: 0,
      };
    }

    if (current.count >= maxRequests) {
      return {
        allowed: false,
        limit: maxRequests,
        remaining: 0,
        retryAfterSec: Math.max(1, Math.ceil((current.resetAtMs - nowMs) / 1000)),
      };
    }

    current.count += 1;
    return {
      allowed: true,
      limit: maxRequests,
      remaining: Math.max(0, maxRequests - current.count),
      retryAfterSec: 0,
    };
  }

  private evictIfFull(nowMs: number): void {
    if (this.windows.size < this.maxTrackedKeys) {
      return;
    }
    for (const [entryKey, entry] of this.windows) {
      if (nowMs >= entry.resetAtMs) {
        this.windows.delete(entryKey);
      }
      if (this.windows.size < this.maxTrackedKeys) {
        return;
      }
    }
    const oldestKey = this.windows.keys().next().value;
    if (oldestKey !== undefined) {
      this.windows.delete(oldestKey);
    }
  }
}
