/**
 * Rate limiter: token-bucket behavior, burst + sustained windows, per-key
 * isolation, exhaustion semantics, validation, clock-driven determinism.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { AuthError, FakeClock, RateLimiter } from "../src/index.ts";

function expectCode(fn: () => unknown, code: string): AuthError {
  try {
    fn();
  } catch (err) {
    if (err instanceof AuthError && err.code === code) {
      return err;
    }
    throw err;
  }
  assert.fail(`expected AuthError with code ${code}, but the call succeeded`);
}

function limiter(overrides: { capacity?: number; refillPerMs?: number; clock?: FakeClock } = {}) {
  const clock = overrides.clock ?? new FakeClock();
  return {
    rl: new RateLimiter({
      capacity: overrides.capacity ?? 5,
      refillPerMs: overrides.refillPerMs ?? 1 / 1000, // 1 token per second
      clock: clock.asClock(),
    }),
    clock,
  };
}

test("full bucket allows burst up to capacity then denies", () => {
  const { rl } = limiter({ capacity: 5 });
  for (let i = 0; i < 5; i++) {
    assert.equal(rl.tryConsume("k"), true, `consume ${i}`);
  }
  assert.equal(rl.tryConsume("k"), false);
  assert.equal(rl.tryConsume("k"), false);
});

test("tokens refill over elapsed time (1/sec)", () => {
  const { rl, clock } = limiter({ capacity: 5, refillPerMs: 1 / 1000 });
  for (let i = 0; i < 5; i++) rl.tryConsume("k");
  assert.equal(rl.tryConsume("k"), false);
  clock.advance(999);
  assert.equal(rl.tryConsume("k"), false); // 0.999 tokens rounded by avail check
  clock.advance(1);
  assert.equal(rl.tryConsume("k"), true); // 1.0 token available
  assert.equal(rl.tryConsume("k"), false);
});

test("continuous refill accumulates and caps at capacity", () => {
  const { rl, clock } = limiter({ capacity: 5, refillPerMs: 1 / 1000 });
  for (let i = 0; i < 5; i++) rl.tryConsume("k");
  clock.advance(10_000); // 10 tokens' worth, capped at 5
  assert.equal(rl.tokens("k"), 5);
  for (let i = 0; i < 5; i++) assert.equal(rl.tryConsume("k"), true);
  assert.equal(rl.tryConsume("k"), false);
});

test("sustained rate: 1/sec window behavior across many small advances", () => {
  const { rl, clock } = limiter({ capacity: 2, refillPerMs: 1 / 1000 });
  assert.equal(rl.tryConsume("k"), true);
  assert.equal(rl.tryConsume("k"), true);
  assert.equal(rl.tryConsume("k"), false);
  // One token per second, no banking beyond capacity.
  for (let s = 0; s < 3; s++) {
    clock.advance(1000);
    assert.equal(rl.tryConsume("k"), true, `tick ${s}`);
    assert.equal(rl.tryConsume("k"), false);
  }
});

test("keys are isolated: exhausting one leaves others full", () => {
  const { rl } = limiter({ capacity: 2 });
  assert.equal(rl.tryConsume("key-a"), true);
  assert.equal(rl.tryConsume("key-a"), true);
  assert.equal(rl.tryConsume("key-a"), false);
  assert.equal(rl.tryConsume("key-b"), true);
  assert.equal(rl.tryConsume("key-b"), true);
  assert.equal(rl.tryConsume("ip:1.2.3.4"), true);
});

test("multi-cost consume fails atomically (bucket untouched)", () => {
  const { rl } = limiter({ capacity: 5 });
  assert.equal(rl.tryConsume("k", 3), true);
  assert.equal(rl.tokens("k"), 2);
  assert.equal(rl.tryConsume("k", 3), false);
  assert.equal(rl.tokens("k"), 2); // unchanged by the failed attempt
  assert.equal(rl.tryConsume("k", 2), true);
  assert.equal(rl.tokens("k"), 0);
});

test("zero-cost consume is a free check; does not reserve", () => {
  const { rl } = limiter({ capacity: 2 });
  assert.equal(rl.tryConsume("k", 0), true);
  assert.equal(rl.tokens("k"), 2);
});

test("snapshot reports fullInMs to refill completely", () => {
  const { rl, clock } = limiter({ capacity: 5, refillPerMs: 1 / 1000 });
  for (let i = 0; i < 5; i++) rl.tryConsume("k");
  const snap = rl.snapshot("k");
  assert.equal(snap.tokens, 0);
  assert.equal(snap.capacity, 5);
  assert.equal(Math.round(snap.fullInMs), 5000);
  clock.advance(2500);
  assert.equal(Math.round(rl.snapshot("k").fullInMs), 2500);
  clock.advance(2500);
  assert.equal(rl.snapshot("k").fullInMs, 0);
});

test("clock regression does not grant tokens or go negative", () => {
  const { rl, clock } = limiter({ capacity: 3, refillPerMs: 1 / 1000 });
  assert.equal(rl.tryConsume("k"), true);
  const before = rl.tokens("k");
  clock.advance(-1000);
  assert.equal(rl.tokens("k"), before);
  clock.advance(0);
  assert.equal(rl.tokens("k"), before);
});

test("validation: bad capacity, refill, keys, costs", () => {
  expectCode(() => new RateLimiter({ capacity: 0, refillPerMs: 1 }), "VALIDATION");
  expectCode(() => new RateLimiter({ capacity: 1.5, refillPerMs: 1 }), "VALIDATION");
  expectCode(() => new RateLimiter({ capacity: 5, refillPerMs: 0 }), "VALIDATION");
  expectCode(() => new RateLimiter({ capacity: 5, refillPerMs: -1 }), "VALIDATION");
  expectCode(() => new RateLimiter({ capacity: Number.NaN, refillPerMs: 1 }), "VALIDATION");
  // maxBuckets must be a positive safe integer: NaN would disable the cap.
  expectCode(() => new RateLimiter({ capacity: 5, refillPerMs: 1, maxBuckets: Number.NaN }), "VALIDATION");
  expectCode(() => new RateLimiter({ capacity: 5, refillPerMs: 1, maxBuckets: 0 }), "VALIDATION");
  expectCode(() => new RateLimiter({ capacity: 5, refillPerMs: 1, maxBuckets: -3 }), "VALIDATION");
  expectCode(() => new RateLimiter({ capacity: 5, refillPerMs: 1, maxBuckets: 2.5 }), "VALIDATION");
  expectCode(() => new RateLimiter({ capacity: 5, refillPerMs: 1, maxBuckets: Number.POSITIVE_INFINITY }), "VALIDATION");
  assert.ok(new RateLimiter({ capacity: 5, refillPerMs: 1, maxBuckets: 4 }));
  const { rl } = limiter();
  expectCode(() => rl.tryConsume(""), "VALIDATION");
  expectCode(() => rl.tryConsume("x".repeat(257)), "VALIDATION");
  expectCode(() => rl.tryConsume("k", 0.5), "VALIDATION");
  expectCode(() => rl.tryConsume("k", -1), "VALIDATION");
  expectCode(() => rl.tryConsume("k", Number.NaN), "VALIDATION");
});

test("maxBuckets cap rejects new identities deterministically", () => {
  const clock = new FakeClock();
  const rl = new RateLimiter({ capacity: 1, refillPerMs: 1, clock: clock.asClock(), maxBuckets: 3 });
  rl.tryConsume("a");
  rl.tryConsume("b");
  rl.tryConsume("c");
  expectCode(() => rl.tryConsume("d"), "VALIDATION");
  // Existing identity still works.
  assert.equal(rl.tryConsume("a"), false); // bucket a empty after first use? capacity 1, consumed
  rl.reset();
  assert.equal(rl.tryConsume("d"), true);
});

test("snapshot of unknown key lazily creates a full bucket", () => {
  const { rl } = limiter({ capacity: 4 });
  const snap = rl.snapshot("fresh");
  assert.equal(snap.tokens, 4);
  assert.equal(snap.fullInMs, 0);
  assert.equal(rl.size(), 1);
});
