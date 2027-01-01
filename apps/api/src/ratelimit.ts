/**
 * Fixed-window in-memory rate limiter.
 *
 * One bucket per client key (API key id, else remote address). When the
 * window's quota is exhausted the limiter reports retryAfterSeconds so the
 * server can answer 429 with a Retry-After header. Counters are bounded:
 * stale windows are pruned on access and the map itself is size-capped.
 */
export interface RateLimitOptions {
  /** Window length in milliseconds. */
  windowMs: number;
  /** Maximum requests per client per window. */
  max: number;
}

/** Sensible defaults: 120 requests per minute per client. */
export const DEFAULT_RATE_LIMIT: RateLimitOptions = { windowMs: 60_000, max: 120 };

/** Hard cap on tracked buckets (protects the process from key-flood memory). */
const MAX_BUCKETS = 10_000;

export interface RateLimitDecision {
  allowed: boolean;
  /** Seconds after which the client may retry (only when not allowed). */
  retryAfterSeconds: number;
}

export class RateLimiter {
  private readonly buckets = new Map<string, { windowStart: number; count: number }>();
  private readonly windowMs: number;
  private readonly max: number;

  constructor(options: Partial<RateLimitOptions> = {}) {
    const windowMs = options.windowMs ?? DEFAULT_RATE_LIMIT.windowMs;
    const max = options.max ?? DEFAULT_RATE_LIMIT.max;
    if (!Number.isSafeInteger(windowMs) || windowMs <= 0) {
      throw new Error("rate limit windowMs must be a positive integer");
    }
    if (!Number.isSafeInteger(max) || max <= 0) {
      throw new Error("rate limit max must be a positive integer");
    }
    this.windowMs = windowMs;
    this.max = max;
  }

  /**
   * Bucket key for a request: the authenticated key id when present, else the
   * remote address. `headers` are the raw request headers.
   */
  keyFor(
    principalId: string | undefined,
    remoteAddress: string | undefined,
    headers: Record<string, string | string[] | undefined>,
  ): string {
    if (principalId !== undefined) {
      return `key:${principalId}`;
    }
    // Trust proxy headers only in principle; on a localhost-only server the
    // socket address is the honest identity. X-Forwarded-For is deliberately
    // ignored (spoofable), but a deployment behind a trusted proxy would
    // inject its own key here via a custom limiter.
    void headers;
    return `ip:${remoteAddress ?? "unknown"}`;
  }

  /** Record one request for `key` and decide whether it is allowed. */
  hit(key: string, nowMs: number = Date.now()): RateLimitDecision {
    // Prune stale buckets opportunistically so memory stays bounded.
    if (this.buckets.size >= MAX_BUCKETS) {
      for (const [k, b] of this.buckets) {
        if (nowMs - b.windowStart >= this.windowMs) {
          this.buckets.delete(k);
        }
      }
      if (this.buckets.size >= MAX_BUCKETS) {
        // Extreme pressure: shed the oldest bucket rather than grow forever.
        const oldest = this.buckets.keys().next();
        if (!oldest.done) {
          this.buckets.delete(oldest.value);
        }
      }
    }

    const bucket = this.buckets.get(key);
    if (bucket === undefined || nowMs - bucket.windowStart >= this.windowMs) {
      this.buckets.set(key, { windowStart: nowMs, count: 1 });
      return { allowed: true, retryAfterSeconds: 0 };
    }
    bucket.count += 1;
    if (bucket.count <= this.max) {
      return { allowed: true, retryAfterSeconds: 0 };
    }
    const resetMs = bucket.windowStart + this.windowMs - nowMs;
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil(resetMs / 1000)),
    };
  }

  /** Build the key from a node request and check it in one step. */
  check(
    req: {
      socket: { remoteAddress?: string | undefined };
      headers: Record<string, string | string[] | undefined>;
    },
    principalId: string | undefined,
    nowMs: number = Date.now(),
  ): RateLimitDecision {
    const key = this.keyFor(
      principalId,
      req.socket.remoteAddress,
      req.headers as Record<string, string | string[] | undefined>,
    );
    return this.hit(key, nowMs);
  }
}
