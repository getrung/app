import test from "node:test";
import assert from "node:assert/strict";

import {
  MAX_PERIOD_BLOCKS,
  MAX_SILENCE_BLOCKS,
  MAX_TOTAL_AMOUNT_MICRONOID,
  MIN_FEE_CAP_MICRONOID,
  MIN_RUNG_AMOUNT_MICRONOID,
  NOMINAL_BLOCKS_PER_DAY,
  buildTerms,
  validateLadderParams,
  type LadderParams,
} from "../src/ladder.ts";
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
    maxFeeMicroNoid: MIN_FEE_CAP_MICRONOID,
    ...overrides,
  };
}

function expectCode(fn: () => unknown, code: string): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof RungError, `expected RungError, got ${String(err)}`);
    assert.equal((err as RungError).code, code);
    return true;
  });
}

test("buildTerms: deterministic expiry schedule and role swap", () => {
  const terms = buildTerms(baseParams({ rungCount: 3, startHeight: 100, silenceBlocks: 10, periodBlocks: 20 }));
  assert.equal(terms.length, 3);
  assert.deepEqual(
    terms.map((t) => t.expiryHeight),
    [110, 130, 150],
  );
  for (const [k, term] of terms.entries()) {
    assert.equal(term.index, k);
    // Role swap: payer is the heir, payee is the owner.
    assert.equal(term.payer, "heir-addr");
    assert.equal(term.payee, "owner-addr");
    assert.equal(term.amountMicroNoid, 1_000);
    assert.equal(term.maxFeeMicroNoid, MIN_FEE_CAP_MICRONOID);
  }
});

test("buildTerms: single rung expires at start + silence", () => {
  const terms = buildTerms(baseParams({ rungCount: 1, silenceBlocks: 5, periodBlocks: 7 }));
  assert.equal(terms.length, 1);
  assert.equal(terms[0]!.expiryHeight, 105);
});

test("buildTerms: equal split of total across rungs", () => {
  const terms = buildTerms(baseParams({ rungCount: 4, totalAmountMicroNoid: 8_000 }));
  assert.deepEqual(terms.map((t) => t.amountMicroNoid), [2_000, 2_000, 2_000, 2_000]);
});

test("validateLadderParams: rejects identical owner and heir", () => {
  expectCode(() => validateLadderParams(baseParams({ heir: "owner-addr" })), "INVALID_ADDRESSES");
});

test("validateLadderParams: rejects empty and whitespace addresses", () => {
  expectCode(() => validateLadderParams(baseParams({ owner: "" })), "INVALID_ADDRESSES");
  expectCode(() => validateLadderParams(baseParams({ heir: "" })), "INVALID_ADDRESSES");
  expectCode(() => validateLadderParams(baseParams({ heir: "   " })), "INVALID_ADDRESSES");
  expectCode(() => validateLadderParams(baseParams({ owner: 5 as unknown as string })), "INVALID_ADDRESSES");
});

test("validateLadderParams: rejects non-integer or negative heights", () => {
  expectCode(() => validateLadderParams(baseParams({ startHeight: 1.5 })), "INVALID_HEIGHT");
  expectCode(() => validateLadderParams(baseParams({ startHeight: -1 })), "INVALID_HEIGHT");
  expectCode(() => validateLadderParams(baseParams({ startHeight: "10" as unknown as number })), "INVALID_HEIGHT");
});

test("validateLadderParams: rejects rungCount out of bounds", () => {
  expectCode(() => validateLadderParams(baseParams({ rungCount: 0 })), "INVALID_COUNT");
  expectCode(() => validateLadderParams(baseParams({ rungCount: 1.5 })), "INVALID_COUNT");
  expectCode(() => validateLadderParams(baseParams({ rungCount: 1025 })), "INVALID_COUNT");
});

test("validateLadderParams: rejects silence/period out of bounds", () => {
  expectCode(() => validateLadderParams(baseParams({ silenceBlocks: 0 })), "INVALID_PERIOD");
  expectCode(() => validateLadderParams(baseParams({ silenceBlocks: MAX_SILENCE_BLOCKS + 1 })), "INVALID_PERIOD");
  expectCode(() => validateLadderParams(baseParams({ silenceBlocks: 1.5 })), "INVALID_PERIOD");
  expectCode(() => validateLadderParams(baseParams({ periodBlocks: 0 })), "INVALID_PERIOD");
  expectCode(() => validateLadderParams(baseParams({ periodBlocks: MAX_PERIOD_BLOCKS + 1 })), "INVALID_PERIOD");
});

test("validateLadderParams: accepts boundary silence/period and nominal day constant", () => {
  assert.equal(NOMINAL_BLOCKS_PER_DAY, 2880);
  assert.doesNotThrow(() =>
    validateLadderParams(
      baseParams({ silenceBlocks: MAX_SILENCE_BLOCKS, periodBlocks: MAX_PERIOD_BLOCKS }),
    ),
  );
});

test("validateLadderParams: rejects amounts below per-rung dust floor", () => {
  expectCode(
    () => validateLadderParams(baseParams({ rungCount: 3, totalAmountMicroNoid: 3 * MIN_RUNG_AMOUNT_MICRONOID - 1 })),
    "INVALID_AMOUNT",
  );
});

test("validateLadderParams: rejects amounts not dividing evenly", () => {
  expectCode(() => validateLadderParams(baseParams({ totalAmountMicroNoid: 3_001 })), "INVALID_AMOUNT");
});

test("validateLadderParams: rejects amounts above the ladder cap", () => {
  expectCode(
    () => validateLadderParams(baseParams({ totalAmountMicroNoid: MAX_TOTAL_AMOUNT_MICRONOID + 1 })),
    "INVALID_AMOUNT",
  );
});

test("validateLadderParams: rejects fee caps below the minimum", () => {
  expectCode(
    () => validateLadderParams(baseParams({ maxFeeMicroNoid: MIN_FEE_CAP_MICRONOID - 1 })),
    "INVALID_AMOUNT",
  );
  // A cap below the estimated closing fee would strand the rung: neither
  // party could afford to close it.
  expectCode(
    () => validateLadderParams(baseParams({ maxFeeMicroNoid: 5_799 })),
    "INVALID_AMOUNT",
  );
  assert.equal(MIN_FEE_CAP_MICRONOID, 5_800);
});

test("validateLadderParams: rejects expiry schedules beyond the safe integer range", () => {
  expectCode(
    () =>
      validateLadderParams(
        baseParams({
          startHeight: Number.MAX_SAFE_INTEGER,
          silenceBlocks: 1,
          periodBlocks: 1,
          rungCount: 2,
          totalAmountMicroNoid: 2_000,
        }),
      ),
    "INVALID_HEIGHT",
  );
});

test("validateLadderParams: rejects non-object params", () => {
  expectCode(() => validateLadderParams(null as unknown as LadderParams), "INVALID_LADDER");
  expectCode(() => validateLadderParams(7 as unknown as LadderParams), "INVALID_LADDER");
});
