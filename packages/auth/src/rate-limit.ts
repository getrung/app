/**
 * Token-bucket rate limiter for the Rung auth package.
 *
 * One bucket per key (a caller-chosen identity string: API key id, IP, or
 * any composite). Buckets refill continuously at `refillPerMs` tokens up to
 * `capacity`, so the classic window behavior emerges from the parameters:
 * `capacity` burst + sustained `refillPerMs * dt` over any window.
 *
 * All time comes from the injected clock: no timers, no drift, deterministic
 * under the test clock.
 */
import { AuthError } from "./errors.ts";
import type { Clock } from "./clock.ts";

/** A snapshot of one bucket, for tests and diagnostics. */
export interface BucketSnapshot {
  tokens: number;
  capacity: number;
  /** ms until the bucket is completely full (0 when already full). */
  fullInMs: number;
}

/** Immutable settings for one limiter. */
export interface RateLimiterOptions {
  /** Maximum tokens a bucket may hold (burst size). Must be >= 1. */
  capacity: number;
  /** Tokens refilled per millisecond. Must be > 0. */
  refillPerMs: number;
  clock?: Clock;
  /** Maximum tracked buckets; protects against identity-flood memory growth. */
  maxBuckets?: number;
}

const DEFAULT_MAX_BUCKETS = 100_000;

interface Bucket {
  tokens: number;
  /** ms timestamp of the last refill application. */
  lastMs: number;
}

export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly capacity: number;
  private readonly refillPerMs: number;
  private readonly clock: Clock;
  private readonly maxBuckets: number;

  constructor(options: RateLimiterOptions) {
    if (!Number.isFinite(options.capacity) || options.capacity < 1 || !Number.isSafeInteger(options.capacity)) {
      throw new AuthError("VALIDATION", "capacity must be an integer >= 1");
    }
    if (!Number.isFinite(options.refillPerMs) || options.refillPerMs <= 0) {
      throw new AuthError("VALIDATION", "refillPerMs must be a finite number > 0");
    }
    const maxBuckets = options.maxBuckets ?? DEFAULT_MAX_BUCKETS;
    // NaN would bypass the size() >= maxBuckets guard (every comparison with
    // NaN is false) and remove the memory bound entirely.
    if (!Number.isSafeInteger(maxBuckets) || maxBuckets < 1) {
      throw new AuthError("VALIDATION", "maxBuckets must be an integer >= 1");
    }
    this.capacity = options.capacity;
    this.refillPerMs = options.refillPerMs;
    this.clock = options.clock ?? (() => Date.now());
    this.maxBuckets = maxBuckets;
  }

  /**
   * Consume `cost` tokens (default 1). Returns true and updates the bucket
   * on success; returns false and leaves the bucket untouched when
   * insufficient tokens are available.
   */
  tryConsume(key: string, cost: number = 1): boolean {
    if (!Number.isSafeInteger(cost) || cost < 0) {
      throw new AuthError("VALIDATION", "cost must be a non-negative integer");
    }
    if (cost > this.capacity) {
      throw new AuthError("VALIDATION", "cost must not exceed bucket capacity");
    }
    const bucket = this.bucketFor(key);
    this.refill(bucket);
    if (bucket.tokens < cost) {
      return false;
    }
    bucket.tokens -= cost;
    return true;
  }

  /** How many tokens the key's bucket currently holds (after refill). */
  tokens(key: string): number {
    const bucket = this.bucketFor(key);
    this.refill(bucket);
    return bucket.tokens;
  }

  /** Snapshot of a bucket (created if absent) after refill. */
  snapshot(key: string): BucketSnapshot {
    const bucket = this.bucketFor(key);
    this.refill(bucket);
    const missing = this.capacity - bucket.tokens;
    return {
      tokens: bucket.tokens,
      capacity: this.capacity,
      fullInMs: missing <= 0 ? 0 : missing / this.refillPerMs,
    };
  }

  /** Drop every bucket (test helper / operator reset). */
  reset(): void {
    this.buckets.clear();
  }

  /** Number of tracked buckets. */
  size(): number {
    return this.buckets.size;
  }

  private bucketFor(key: string): Bucket {
    if (typeof key !== "string" || key.length === 0 || key.length > 256) {
      throw new AuthError("VALIDATION", "key must be 1-256 chars");
    }
    let bucket = this.buckets.get(key);
    if (bucket !== undefined) {
      return bucket;
    }
    if (this.buckets.size >= this.maxBuckets) {
      throw new AuthError("VALIDATION", `too many buckets (limit ${this.maxBuckets})`);
    }
    bucket = { tokens: this.capacity, lastMs: this.clock() };
    this.buckets.set(key, bucket);
    return bucket;
  }

  /** Apply refill for elapsed time since the bucket's last refill point. */
  private refill(bucket: Bucket): void {
    const nowMs = this.clock();
    if (nowMs <= bucket.lastMs) {
      // Clock did not advance (or went backwards): no refill, never negative.
      return;
    }
    const elapsedMs = nowMs - bucket.lastMs;
    const gained = (elapsedMs * this.refillPerMs);
    if (gained > 0) {
      bucket.tokens = Math.min(this.capacity, bucket.tokens + gained);
      bucket.lastMs = nowMs;
    }
  }
}
