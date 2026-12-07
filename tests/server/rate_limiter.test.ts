import { describe, expect, it } from "vitest";
import { InMemoryIpRateLimiter } from "../../src/server/rate_limiter.js";

describe("InMemoryIpRateLimiter", () => {
  it("allows up to maxRequests within windowMs, returns retryAfterSec once exceeded, and resets after window elapses", () => {
    let nowMs = 1_700_000_000_000;
    const limiter = new InMemoryIpRateLimiter({
      nowFn: () => nowMs,
      maxTrackedKeys: 4,
    });

    const first = limiter.check("public_pages", "203.0.113.10", 2, 60_000);
    const second = limiter.check("public_pages", "203.0.113.10", 2, 60_000);
    const third = limiter.check("public_pages", "203.0.113.10", 2, 60_000);

    expect(first).toEqual({ allowed: true, limit: 2, remaining: 1, retryAfterSec: 0 });
    expect(second).toEqual({ allowed: true, limit: 2, remaining: 0, retryAfterSec: 0 });
    expect(third).toEqual({ allowed: false, limit: 2, remaining: 0, retryAfterSec: 60 });

    // Distinct buckets & distinct IPs stay isolated
    expect(limiter.check("checkout_success", "203.0.113.10", 2, 60_000).allowed).toBe(true);
    expect(limiter.check("public_pages", "203.0.113.11", 2, 60_000).allowed).toBe(true);

    // Advance window -> counter resets cleanly
    nowMs += 60_001;
    expect(limiter.check("public_pages", "203.0.113.10", 2, 60_000)).toEqual({
      allowed: true,
      limit: 2,
      remaining: 1,
      retryAfterSec: 0,
    });

    // Respects maxTrackedKeys cap without unbounded growth
    for (let i = 0; i < 10; i += 1) {
      limiter.check("public_pages", `198.51.100.${i}`, 2, 60_000);
    }
    expect(limiter.size()).toBeLessThanOrEqual(4);
  });
});
