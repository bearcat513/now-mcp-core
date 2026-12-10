const MAX_KEYS = 10_000;

/**
 * Per-key token bucket: `perMinute` tool calls per minute, refilled continuously, bursts up to `perMinute`.
 * In memory, so the limit is per replica.
 */
export function makeRateLimiter(perMinute: number, now: () => number = Date.now) {
  const buckets = new Map<string, { tokens: number; at: number }>();
  const ratePerMs = perMinute / 60_000;

  const refill = (b: { tokens: number; at: number }, t: number) => {
    b.tokens = Math.min(perMinute, b.tokens + (t - b.at) * ratePerMs);
    b.at = t;
  };

  return {
    /** Takes `n` tokens for `key`; returns how long to wait when there aren't enough. */
    take(key: string, n = 1): { ok: true } | { ok: false; retryAfterSec: number } {
      const t = now();
      let b = buckets.get(key);
      if (!b) {
        if (buckets.size >= MAX_KEYS) {
          // Drop buckets that have refilled completely; they hold no state worth keeping.
          for (const [k, v] of buckets) {
            refill(v, t);
            if (v.tokens >= perMinute) buckets.delete(k);
          }
          if (buckets.size >= MAX_KEYS) buckets.clear();
        }
        b = { tokens: perMinute, at: t };
        buckets.set(key, b);
      }
      refill(b, t);
      if (b.tokens >= n) {
        b.tokens -= n;
        return { ok: true };
      }
      const wait = Math.min(n, perMinute) - b.tokens;
      return { ok: false, retryAfterSec: Math.max(1, Math.ceil(wait / ratePerMs / 1000)) };
    },
  };
}
