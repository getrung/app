import test from "node:test";
import assert from "node:assert/strict";

import {
  detectRecoverableRungs,
  evaluateCheckInReminder,
  expiryDedupeKey,
  validateRungViews,
  watchExpiries,
} from "../src/domain.ts";
import { JobsError } from "../src/errors.ts";

function rungs(): Array<{ index: number; expiryHeight: number; amountMicroNoid: number; status: "funded" | "closed-by-owner" | "closed-by-heir" }> {
  // Expiries: 1000, 1100, 1200. All funded.
  return [
    { index: 0, expiryHeight: 1000, amountMicroNoid: 1000, status: "funded" },
    { index: 1, expiryHeight: 1100, amountMicroNoid: 1000, status: "funded" },
    { index: 2, expiryHeight: 1200, amountMicroNoid: 1000, status: "funded" },
  ];
}

const config = { ladderId: "ladder-1", leadBlocks: 200 };

test("reminder is silent well before the lead window", () => {
  const decision = evaluateCheckInReminder(rungs(), 700, config);
  assert.deepEqual(
    [decision.action, decision.reason],
    ["silent", "outside-lead-window"],
  );
  assert.equal(decision.blocksUntilExpiry, 300);
  assert.equal(decision.dedupeKey, null);
});

test("reminder fires at the lead-window boundary and inside it", () => {
  const atBoundary = evaluateCheckInReminder(rungs(), 800, config);
  assert.deepEqual([atBoundary.action, atBoundary.reason], ["remind", "within-lead-window"]);
  assert.equal(atBoundary.blocksUntilExpiry, 200);
  assert.equal(atBoundary.dedupeKey, "checkin-reminder:ladder-1:1000");

  const inside = evaluateCheckInReminder(rungs(), 950, config);
  assert.equal(inside.action, "remind");
  assert.equal(inside.blocksUntilExpiry, 50);
  // Same earliest expiry -> same dedupe key (one reminder per generation).
  assert.equal(inside.dedupeKey, atBoundary.dedupeKey);
});

test("reminder fires urgently with expired rungs present", () => {
  const decision = evaluateCheckInReminder(rungs(), 1050, config);
  assert.deepEqual([decision.action, decision.reason], ["remind", "expired-rungs-present"]);
  assert.equal(decision.blocksUntilExpiry, -50);
  assert.equal(decision.dedupeKey, "checkin-reminder:ladder-1:1000");
});

test("reminder keys on the earliest FUNDED expiry; closed rungs do not re-arm it", () => {
  const state = rungs();
  state[0]!.status = "closed-by-owner";
  const decision = evaluateCheckInReminder(state, 1099, config);
  assert.equal(decision.earliestFundedExpiry, 1100);
  assert.equal(decision.dedupeKey, "checkin-reminder:ladder-1:1100");
  assert.equal(decision.action, "remind");
});

test("reminder is silent when nothing is funded", () => {
  const state = rungs().map((r) => ({ ...r, status: "closed-by-heir" as const }));
  const decision = evaluateCheckInReminder(state, 500, config);
  assert.deepEqual(
    [decision.action, decision.reason, decision.dedupeKey],
    ["silent", "no-funded-rungs", null],
  );
  assert.equal(decision.earliestFundedExpiry, null);
});

test("reminder re-arms after a check-in replaces the funded rungs", () => {
  // Before check-in: earliest 1000, reminding inside the lead window.
  const before = evaluateCheckInReminder(rungs(), 950, config);
  assert.equal(before.dedupeKey, "checkin-reminder:ladder-1:1000");
  // After the check-in the fresh generation's expiries start at 3000: silent
  // at the old reminder height, and when the new window opens the dedupe key
  // has moved to the new generation's earliest expiry.
  const fresh = rungs().map((r) => ({ ...r, expiryHeight: r.expiryHeight + 2000 }));
  const rightAfter = evaluateCheckInReminder(fresh, 950, config);
  assert.deepEqual(
    [rightAfter.action, rightAfter.dedupeKey],
    ["silent", null],
  );
  const reArmed = evaluateCheckInReminder(fresh, 2900, config);
  assert.equal(reArmed.action, "remind");
  assert.equal(reArmed.dedupeKey, "checkin-reminder:ladder-1:3000");
  assert.notEqual(reArmed.dedupeKey, before.dedupeKey);
});

test("malformed rung snapshots are rejected", () => {
  assert.throws(() => evaluateCheckInReminder(rungs(), 1.5, config), JobsError);
  assert.throws(() => validateRungViews([{ index: 0, expiryHeight: 1 } as unknown]), JobsError);
  assert.throws(() => validateRungViews([...rungs(), rungs()[0]]), /duplicate rung index/);
  assert.throws(
    () => validateRungViews([{ ...rungs()[0], status: "weird" }]),
    /status must be/,
  );
  assert.throws(
    () => validateRungViews([null as unknown]),
    /must be an object/,
  );
});

test("negative domain values are rejected (indexes, heights, amounts)", () => {
  assert.throws(
    () => validateRungViews([{ ...rungs()[0], index: -1 }]),
    /index must be >= 0/,
  );
  assert.throws(
    () => validateRungViews([{ ...rungs()[0], expiryHeight: -10 }]),
    /expiryHeight must be >= 0/,
  );
  assert.throws(
    () => validateRungViews([{ ...rungs()[0], amountMicroNoid: -5 }]),
    /amountMicroNoid must be >= 0/,
  );
  // A computed gap stays signed: an expired rung reports a negative gap.
  const decision = evaluateCheckInReminder(rungs(), 1050, config);
  assert.equal(decision.blocksUntilExpiry, -50);
});

test("expiry watcher reports exactly the expired funded rungs, ordered", () => {
  const watch = watchExpiries(rungs(), 1100);
  assert.deepEqual(
    watch.expired.map((r) => r.index),
    [0, 1],
  );
  assert.equal(watch.nowHeight, 1100);
});

test("expiry watcher is stable across re-runs at the same height", () => {
  const a = watchExpiries(rungs(), 1200);
  const b = watchExpiries(rungs(), 1200);
  assert.deepEqual(a.expired, b.expired);
  assert.deepEqual(a.expired.map((r) => r.index), [0, 1, 2]);
});

test("watcher ignores closed rungs that expired long ago", () => {
  const state = rungs();
  state[0]!.status = "closed-by-owner";
  state[1]!.status = "closed-by-heir";
  const watch = watchExpiries(state, 1300);
  assert.deepEqual(watch.expired.map((r) => r.index), [2]);
});

test("expiry dedupe key distinguishes ladder, expiry and rung", () => {
  const key = expiryDedupeKey("l1", { index: 3, expiryHeight: 900, amountMicroNoid: 10 });
  assert.equal(key, "rung-expired:l1:900:3");
  assert.notEqual(
    key,
    expiryDedupeKey("l1", { index: 4, expiryHeight: 900, amountMicroNoid: 10 }),
  );
  assert.notEqual(
    key,
    expiryDedupeKey("l2", { index: 3, expiryHeight: 900, amountMicroNoid: 10 }),
  );
  assert.throws(() => expiryDedupeKey("", { index: 0, expiryHeight: 1, amountMicroNoid: 1 }), JobsError);
});

test("recoverable detector partitions now vs horizon with amounts", () => {
  const report = detectRecoverableRungs(rungs(), 1050, { horizonBlocks: 100 });
  assert.deepEqual(report.recoverableNow.map((r) => r.index), [0]);
  assert.deepEqual(report.recoverableWithinHorizon.map((r) => r.index), [1]);
  assert.equal(report.recoverableNowAmount, 1000);
  assert.equal(report.recoverableWithinHorizonAmount, 1000);
  assert.equal(report.horizonHeight, 1150);
});

test("recoverable detector with a zero horizon reports only what is due now", () => {
  const report = detectRecoverableRungs(rungs(), 1100, { horizonBlocks: 0 });
  assert.deepEqual(report.recoverableNow.map((r) => r.index), [0, 1]);
  assert.deepEqual(report.recoverableWithinHorizon, []);
  assert.equal(report.recoverableNowAmount, 2000);
});

test("recoverable detector sorts by expiry then index and skips closed rungs", () => {
  const state = [
    { index: 5, expiryHeight: 900, amountMicroNoid: 500, status: "funded" as const },
    { index: 4, expiryHeight: 900, amountMicroNoid: 500, status: "funded" as const },
    { index: 6, expiryHeight: 800, amountMicroNoid: 500, status: "closed-by-owner" as const },
    { index: 7, expiryHeight: 1200, amountMicroNoid: 250, status: "funded" as const },
  ];
  const report = detectRecoverableRungs(state, 1000, { horizonBlocks: 500 });
  assert.deepEqual(
    report.recoverableNow.map((r) => r.index),
    [4, 5],
  );
  assert.deepEqual(report.recoverableWithinHorizon.map((r) => r.index), [7]);
  assert.equal(report.recoverableNowAmount, 1000);
});

test("negative horizon and non-integer heights are rejected", () => {
  assert.throws(() => detectRecoverableRungs(rungs(), 100, { horizonBlocks: -1 }), JobsError);
  assert.throws(() => watchExpiries(rungs(), Number.NaN), JobsError);
  assert.throws(
    () => evaluateCheckInReminder(rungs(), 100, { ladderId: "", leadBlocks: 10 }),
    JobsError,
  );
  // A negative lead window silently disables every advance reminder (the
  // gap would never fall inside it), so it is rejected as invalid config.
  assert.throws(
    () => evaluateCheckInReminder(rungs(), 100, { ladderId: "l", leadBlocks: -1 }),
    JobsError,
  );
  // A negative current height is not a valid block height in any evaluator
  // (a negative "now" would make expired/unexpired classification and gap
  // arithmetic meaningless) — rejected, not silently accepted.
  assert.throws(() => watchExpiries(rungs(), -1), JobsError);
  assert.throws(() => detectRecoverableRungs(rungs(), -1, { horizonBlocks: 10 }), JobsError);
  assert.throws(
    () => evaluateCheckInReminder(rungs(), -1, { ladderId: "l", leadBlocks: 10 }),
    JobsError,
  );
});
