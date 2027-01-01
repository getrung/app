/**
 * Injectable clock and id generator for the Rung auth package.
 *
 * Every time-dependent decision (expiry, nonce lifetime, token-bucket
 * refills) reads time through this seam so tests can drive deterministic
 * clocks instead of sleeping.
 */

/** Monotonic-enough wall clock source, in fractional milliseconds. */
export type Clock = () => number;

import { randomBytes } from "node:crypto";

/**
 * Generate a fresh identifier (nonce / challenge / session id). Returns an
 * opaque, unpredictable, URL-safe string.
 */
export type IdGenerator = () => string;

/** Default id generator: 16 random bytes, base64url-encoded. */
export function randomId(): string {
  return randomBytes(16).toString("base64url");
}

/**
 * A mutable fake clock for tests: starts at `startMs`, advanced explicitly
 * with {@link advance}.
 */
export class FakeClock {
  private nowMs: number;

  constructor(startMs: number = 1_700_000_000_000) {
    this.nowMs = startMs;
  }

  /** The current fake time. */
  now(): number {
    return this.nowMs;
  }

  /** Move the fake time by `ms` milliseconds (may be negative to rewind). */
  advance(ms: number): void {
    if (typeof ms !== "number" || !Number.isFinite(ms)) {
      throw new Error("advance requires a finite number");
    }
    this.nowMs += ms;
  }

  /** The clock as a zero-arg function suitable for the Clock type. */
  asClock(): Clock {
    return () => this.nowMs;
  }
}
