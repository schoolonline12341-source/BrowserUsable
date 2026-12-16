/**
 * Simple in-memory per-key/IP sliding-window rate limiter.
 * Disabled when `maxPerMinute <= 0` (local-first default).
 */
export interface RateLimitDecision {
  allowed: boolean;
  retryAfterSec: number;
  remaining: number;
}

export class SlidingWindowRateLimiter {
  private hits = new Map<string, number[]>();
  private readonly windowMs = 60_000;

  constructor(private readonly maxPerMinute: number) {}

  check(key: string): RateLimitDecision {
    if (this.maxPerMinute <= 0) {
      return { allowed: true, retryAfterSec: 0, remaining: Number.MAX_SAFE_INTEGER };
    }
    const now = Date.now();
    const cutoff = now - this.windowMs;
    const prev = (this.hits.get(key) ?? []).filter((ts) => ts > cutoff);
    if (prev.length >= this.maxPerMinute) {
      const retryAfterSec = Math.max(1, Math.ceil((prev[0] + this.windowMs - now) / 1000));
      this.hits.set(key, prev);
      return { allowed: false, retryAfterSec, remaining: 0 };
    }
    prev.push(now);
    this.hits.set(key, prev);
    if (this.hits.size > 5_000) {
      // Bound map growth by pruning idle keys
      for (const [k, arr] of this.hits) {
        if (arr.every((ts) => ts <= cutoff)) this.hits.delete(k);
      }
    }
    return { allowed: true, retryAfterSec: 0, remaining: Math.max(0, this.maxPerMinute - prev.length) };
  }
}
