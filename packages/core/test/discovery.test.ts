import test from "node:test";
import assert from "node:assert/strict";

import { buildTerms, type LadderParams } from "../src/ladder.ts";
import { discoverInstances, type CandidateInstance } from "../src/discovery.ts";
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

// Expiries: 110, 130, 150; amounts 1,000 each; fee cap 1,000.
const terms = buildTerms(baseParams());

function candidate(index: number, overrides: Partial<CandidateInstance> = {}): CandidateInstance {
  const term = terms[index]!;
  return {
    id: `inst-${index}`,
    payer: term.payer,
    payee: term.payee,
    amountMicroNoid: term.amountMicroNoid,
    maxFeeMicroNoid: term.maxFeeMicroNoid,
    expiryHeight: term.expiryHeight,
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

test("discovery: accepts exact rung instances and binds them to slots", () => {
  const result = discoverInstances([candidate(0), candidate(1), candidate(2)], terms);
  assert.equal(result.acceptedCount, 3);
  assert.equal(result.rejectedCount, 0);
  assert.deepEqual(result.matches, [
    { id: "inst-0", termIndex: 0 },
    { id: "inst-1", termIndex: 1 },
    { id: "inst-2", termIndex: 2 },
  ]);
});

test("discovery: order-independent slot binding", () => {
  const result = discoverInstances([candidate(2), candidate(0)], terms);
  assert.deepEqual(result.matches, [
    { id: "inst-2", termIndex: 2 },
    { id: "inst-0", termIndex: 0 },
  ]);
});

test("discovery: rejects dust amounts with DUST_AMOUNT", () => {
  const result = discoverInstances([candidate(0, { amountMicroNoid: 999 })], terms);
  assert.equal(result.acceptedCount, 0);
  assert.equal(result.rejectedCount, 1);
  assert.equal(result.rejections[0]!.reason, "DUST_AMOUNT");
});

test("discovery: rejects third-party griefing instances (party mismatch)", () => {
  const grief = candidate(0, { id: "grief-1", payer: "griefer", payee: "owner-addr" });
  const result = discoverInstances([grief], terms);
  assert.equal(result.rejections[0]!.reason, "PARTY_MISMATCH");
});

test("discovery: rejects amount mismatch on otherwise-matching parties", () => {
  const odd = candidate(0, { amountMicroNoid: 2_000 });
  const result = discoverInstances([odd], terms);
  assert.equal(result.rejections[0]!.reason, "AMOUNT_MISMATCH");
});

test("discovery: rejects fee-cap mismatch (griefer re-funds with a higher cap)", () => {
  const greedy = candidate(0, { maxFeeMicroNoid: 5_000 });
  const result = discoverInstances([greedy], terms);
  assert.equal(result.rejections[0]!.reason, "FEE_CAP_MISMATCH");
});

test("discovery: rejects expiry mismatch", () => {
  const shifted = candidate(0, { expiryHeight: 111 });
  const result = discoverInstances([shifted], terms);
  assert.equal(result.rejections[0]!.reason, "EXPIRY_MISMATCH");
});

test("discovery: duplicate re-fund of the same slot is rejected as griefing", () => {
  const result = discoverInstances([candidate(1), candidate(1, { id: "inst-1-copy" })], terms);
  assert.equal(result.acceptedCount, 1);
  assert.equal(result.rejectedCount, 1);
  assert.equal(result.rejections[0]!.reason, "DUPLICATE_SLOT");
  assert.deepEqual(result.matches, [{ id: "inst-1", termIndex: 1 }]);
});

test("discovery: mixed scan reports counts and keeps accepted separate", () => {
  const result = discoverInstances(
    [
      candidate(0),
      candidate(0, { id: "dup" }),
      candidate(1, { payer: "stranger" }),
      candidate(2, { amountMicroNoid: 1 }),
    ],
    terms,
  );
  assert.equal(result.acceptedCount, 1);
  assert.equal(result.rejectedCount, 3);
  assert.equal(result.rejections.filter((r) => r.reason === "DUPLICATE_SLOT").length, 1);
  assert.equal(result.rejections.filter((r) => r.reason === "PARTY_MISMATCH").length, 1);
  assert.equal(result.rejections.filter((r) => r.reason === "DUST_AMOUNT").length, 1);
});

test("discovery: empty scan and empty-term guard", () => {
  const empty = discoverInstances([], terms);
  assert.equal(empty.acceptedCount, 0);
  assert.equal(empty.rejectedCount, 0);
  expectCode(() => discoverInstances([candidate(0)], []), "INVALID_LADDER");
});

test("discovery: malformed candidates throw INVALID_CANDIDATE", () => {
  expectCode(() => discoverInstances([null], terms), "INVALID_CANDIDATE");
  expectCode(() => discoverInstances([{ id: "x" }], terms), "INVALID_CANDIDATE");
  expectCode(
    () => discoverInstances([candidate(0, { amountMicroNoid: 1.5 })], terms),
    "INVALID_CANDIDATE",
  );
  expectCode(() => discoverInstances([candidate(0, { id: "" })], terms), "INVALID_CANDIDATE");
});
