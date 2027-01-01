import test from "node:test";
import assert from "node:assert/strict";

import {
  FEE_FLOOR,
  estimateCheckInFee,
  estimateCloseFee,
  estimateFundingTxFee,
} from "../src/fees.ts";
import { RungError } from "../src/errors.ts";

function expectCode(fn: () => unknown, code: string): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof RungError, `expected RungError, got ${String(err)}`);
    assert.equal((err as RungError).code, code);
    return true;
  });
}

test("fee floor components match the 29 Dec kill-check constants", () => {
  assert.deepEqual(FEE_FLOOR, {
    basePerTx: 5_000,
    perInput: 100,
    perOutput: 700,
    perNetNewSlot: 2_500,
  });
});

test("kill-check number: funding 10 rungs in 1 tx (1 input, 11 outputs) = 37,800", () => {
  assert.equal(estimateFundingTxFee(10, 1), 37_800);
  // Default input count is 1.
  assert.equal(estimateFundingTxFee(10), 37_800);
});

test("kill-check number: closing one rung = 5,800", () => {
  assert.equal(estimateCloseFee(), 5_800);
});

test("funding fee scales linearly: 1 input, N+1 outputs, N net new slots", () => {
  // 1 rung: 5,000 + 100 + 700*2 + 2,500 = 9,000.
  assert.equal(estimateFundingTxFee(1), 9_000);
  assert.equal(estimateFundingTxFee(3), 5_000 + 100 + 700 * 4 + 2_500 * 3);
});

test("multi-input funding adds per-input fees and frees input slots", () => {
  // 2 inputs: 5,000 + 100*2 + 700*11 + 2,500*(11-2) = 35,400.
  // Consumed inputs free their own slots, so net new slots drop below 10.
  assert.equal(estimateFundingTxFee(10, 2), 35_400);
});

test("full check-in fee: collect all unexpired rungs + fund fresh ladder", () => {
  // 10 rungs to collect + fresh 10-rung ladder: 10 * 5,800 + 37,800.
  assert.equal(estimateCheckInFee(10, 10), 10 * 5_800 + 37_800);
  // No fresh ladder funded (nothing collectable, refill only).
  assert.equal(estimateCheckInFee(0, 10), 37_800);
  // Collect-only (fresh params pending).
  assert.equal(estimateCheckInFee(3, 0), 3 * 5_800);
  assert.equal(estimateCheckInFee(0, 0), 0);
});

test("fee estimators reject bad inputs with typed errors", () => {
  expectCode(() => estimateFundingTxFee(0), "INVALID_FEE_PARAMS");
  expectCode(() => estimateFundingTxFee(10, 0), "INVALID_FEE_PARAMS");
  expectCode(() => estimateFundingTxFee(1.5), "INVALID_FEE_PARAMS");
  expectCode(() => estimateFundingTxFee(-3), "INVALID_FEE_PARAMS");
  expectCode(() => estimateCheckInFee(-1, 10), "INVALID_FEE_PARAMS");
  expectCode(() => estimateCheckInFee(1, 2.5), "INVALID_FEE_PARAMS");
});
