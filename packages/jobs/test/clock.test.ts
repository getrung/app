import test from "node:test";
import assert from "node:assert/strict";

import { ManualClock, requireTick } from "../src/clock.ts";
import { JobsError } from "../src/errors.ts";

function expectCode(fn: () => unknown, code: string): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof JobsError, `expected JobsError, got ${String(err)}`);
    assert.equal((err as JobsError).code, code);
    return true;
  });
}

test("manual clock starts at the initial tick and reports it", () => {
  const clock = new ManualClock(42);
  assert.equal(clock.now(), 42);
});

test("manual clock defaults to 0", () => {
  assert.equal(new ManualClock().now(), 0);
});

test("advanceTo moves forward and advanceBy accumulates", () => {
  const clock = new ManualClock(10);
  clock.advanceTo(25);
  assert.equal(clock.now(), 25);
  clock.advanceBy(7);
  assert.equal(clock.now(), 32);
});

test("advanceTo backwards is rejected (monotonic)", () => {
  const clock = new ManualClock(10);
  expectCode(() => clock.advanceTo(9), "INVALID_TIME");
  assert.equal(clock.now(), 10);
});

test("non-integer and negative ticks are rejected everywhere", () => {
  const clock = new ManualClock(0);
  expectCode(() => clock.advanceTo(1.5), "INVALID_TIME");
  expectCode(() => clock.advanceBy(-3), "INVALID_TIME");
  expectCode(() => new ManualClock(-1), "INVALID_TIME");
  expectCode(() => new ManualClock(Number.NaN), "INVALID_TIME");
  expectCode(() => requireTick("5", "tick"), "INVALID_TIME");
});
