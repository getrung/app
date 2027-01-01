import test from "node:test";
import assert from "node:assert/strict";

import { buildTerms, type LadderParams } from "../src/ladder.ts";
import { Ladder } from "../src/state.ts";
import {
  freshLadderParams,
  planCheckIn,
  remainingCheckInActions,
} from "../src/checkin.ts";
import { RungError } from "../src/errors.ts";

function baseParams(overrides: Partial<LadderParams> = {}): LadderParams {
  return {
    owner: "owner-addr",
    heir: "heir-addr",
    startHeight: 100,
    rungCount: 3,
    silenceBlocks: 10,
    periodBlocks: 20,
    totalAmountMicroNoid: 3_000,
    maxFeeMicroNoid: 5_800,
    ...overrides,
  };
}

// Expiries: 110, 130, 150.
function freshLadder(): Ladder {
  return new Ladder(buildTerms(baseParams()));
}

function expectCode(fn: () => unknown, code: string): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof RungError, `expected RungError, got ${String(err)}`);
    assert.equal((err as RungError).code, code);
    return true;
  });
}

test("check-in plan before any expiry: every funded rung is collect", () => {
  const plan = planCheckIn(freshLadder(), 109);
  assert.deepEqual(plan.actions.map((a) => a.action), ["collect", "collect", "collect"]);
  assert.deepEqual([plan.collectCount, plan.lostCount, plan.closedCount], [3, 0, 0]);
  assert.equal(plan.collectableAmount, 3_000);
  assert.equal(plan.lostAmount, 0);
});

test("check-in plan at expiry boundary: expired rung is lost, not collectable", () => {
  const plan = planCheckIn(freshLadder(), 110);
  assert.equal(plan.actions[0]!.action, "already-expired-lost");
  assert.equal(plan.actions[1]!.action, "collect");
  assert.equal(plan.actions[2]!.action, "collect");
  assert.equal(plan.lostCount, 1);
  assert.equal(plan.lostAmount, 1_000);
  assert.equal(plan.collectableAmount, 2_000);
});

test("check-in plan after all expiries: nothing left to collect", () => {
  const plan = planCheckIn(freshLadder(), 200);
  assert.deepEqual(plan.actions.map((a) => a.action), [
    "already-expired-lost",
    "already-expired-lost",
    "already-expired-lost",
  ]);
  assert.equal(plan.collectCount, 0);
  assert.equal(plan.lostAmount, 3_000);
});

test("check-in plan skips already-closed rungs", () => {
  const ladder = freshLadder();
  ladder.ownerCollect(0, 100);
  ladder.heirRecover(1, 130);
  const plan = planCheckIn(ladder, 120);
  assert.equal(plan.actions[0]!.action, "already-closed");
  assert.equal(plan.actions[1]!.action, "already-closed");
  assert.equal(plan.actions[2]!.action, "collect");
  assert.deepEqual([plan.collectCount, plan.lostCount, plan.closedCount], [1, 0, 2]);
});

test("check-in plan actions carry expiry and amount for accounting", () => {
  const plan = planCheckIn(freshLadder(), 100);
  assert.deepEqual(plan.actions[2], {
    index: 2,
    action: "collect",
    expiryHeight: 150,
    amountMicroNoid: 1_000,
  });
});

test("partial check-in resume: only remaining actions are returned", () => {
  const ladder = freshLadder();
  const plan = planCheckIn(ladder, 100);
  const remaining = remainingCheckInActions(plan, [0, 1]);
  assert.deepEqual(remaining.map((a) => a.index), [2]);
  assert.equal(remaining[0]!.action, "collect");

  // Everything done -> empty remaining list.
  assert.deepEqual(remainingCheckInActions(plan, [0, 1, 2]), []);
  // Nothing done -> full plan.
  assert.equal(remainingCheckInActions(plan, []).length, 3);
});

test("partial check-in resume: completed indexes outside the plan are rejected", () => {
  const plan = planCheckIn(freshLadder(), 100);
  expectCode(() => remainingCheckInActions(plan, [7]), "INVALID_COMPLETED_INDEX");
  expectCode(() => remainingCheckInActions(plan, [1.5]), "INVALID_COMPLETED_INDEX");
});

test("partial check-in resume: duplicate completed indexes are rejected", () => {
  const plan = planCheckIn(freshLadder(), 100);
  expectCode(() => remainingCheckInActions(plan, [0, 0]), "DUPLICATE_COMPLETED_INDEX");
});

test("fresh ladder params: same shape, new start height, self-validating", () => {
  const previous = baseParams();
  const next = freshLadderParams(previous, 400);
  assert.deepEqual(next, { ...previous, startHeight: 400 });
  // The fresh params are independently valid and produce a valid schedule.
  const terms = buildTerms(next);
  assert.equal(terms.length, 3);
  assert.equal(terms[0]!.expiryHeight, 410);
});

test("fresh ladder params: rejects bad or regressive start heights", () => {
  const previous = baseParams();
  expectCode(() => freshLadderParams(previous, -1), "INVALID_HEIGHT");
  expectCode(() => freshLadderParams(previous, 99), "INVALID_HEIGHT");
  expectCode(() => freshLadderParams(previous, 1.5), "INVALID_HEIGHT");
});

test("check-in plan: rejects invalid heights with a typed error", () => {
  const ladder = freshLadder();
  expectCode(() => planCheckIn(ladder, Number.NaN), "INVALID_HEIGHT");
  expectCode(() => planCheckIn(ladder, -1), "INVALID_HEIGHT");
  expectCode(() => planCheckIn(ladder, 1.5), "INVALID_HEIGHT");
});

test("fresh ladder params: accepts same-height restart (immediate refill)", () => {
  const previous = baseParams();
  assert.doesNotThrow(() => freshLadderParams(previous, previous.startHeight));
});
