/**
 * Simple in-memory per-key/IP sliding-window rate limiter.
 * Disabled when `maxPerMinute <= 0` (local-first default).
 *
 * Maintains insertion order by most-recent hit so active-key overflow beyond
 * `maxKeys` evicts the least-recently-used entries in O(1) per entry.
 */
export interface RateLimitDecision {
  allowed: boolean;
  retryAfterSec: number;
  remaining: number;
}

export const DEFAULT_MAX_RATE_LIMIT_KEYS = 5_000;

export class SlidingWindowRateLimiter {
  private hits = new Map<string, number[]>();
  private readonly windowMs = 60_000;
  private readonly maxKeys: number;

  constructor(
    private readonly maxPerMinute: number,
    options: { maxKeys?: number } = {}
  ) {
    this.maxKeys = options.maxKeys ?? DEFAULT_MAX_RATE_LIMIT_KEYS;
  }

  size(): number {
    return this.hits.size;
  }

  check(key: string): RateLimitDecision {
    if (this.maxPerMinute <= 0) {
      return { allowed: true, retryAfterSec: 0, remaining: Number.MAX_SAFE_INTEGER };
    }
    const now = Date.now();
    const cutoff = now - this.windowMs;
    const prev = (this.hits.get(key) ?? []).filter((ts) => ts > cutoff);
    if (prev.length >= this.maxPerMinute) {
      const retryAfterSec = Math.max(1, Math.ceil((prev[0] + this.windowMs - now) / 1000));
      this.hits.delete(key);
      this.hits.set(key, prev);
      return { allowed: false, retryAfterSec, remaining: 0 };
    }
    prev.push(now);
    // Delete-and-reinsert keeps Map ordered by most-recent hit for O(1) oldest eviction.
    this.hits.delete(key);
    this.hits.set(key, prev);
    if (this.hits.size > this.maxKeys) {
      for (const [k, arr] of this.hits) {
        if (arr.every((ts) => ts <= cutoff)) this.hits.delete(k);
      }
      while (this.hits.size > this.maxKeys) {
        const oldestKey = this.hits.keys().next().value;
        if (oldestKey === undefined) break;
        this.hits.delete(oldestKey);
      }
    }
    return { allowed: true, retryAfterSec: 0, remaining: Math.max(0, this.maxPerMinute - prev.length) };
  }
}
