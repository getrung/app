/** Status builder tests: counts at heights around expiry + readiness checklist. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fullPlan } from "./helpers.ts";
import {
  buildLadderStatus,
  buildReadiness,
  buildStatusData,
} from "../src/status.ts";
import { ProofError } from "../src/errors.ts";

const plan = fullPlan();
const terms = plan.terms;
const FIRST_EXPIRY = terms[0]!.expiryHeight; // 1,002,880
const LAST_EXPIRY = terms[9]!.expiryHeight; // 1,028,800

describe("ladder status at heights around expiry (10 rungs, all funded)", () => {
  it("before the first expiry: all 10 rungs collectable, next expiry = rung 0", () => {
    const s = buildLadderStatus(terms, FIRST_EXPIRY - 1);
    assert.equal(s.collectableCount, 10);
    assert.equal(s.collectableAmountMicroNoid, 10_000_000);
    assert.equal(s.recoverableCount, 0);
    assert.equal(s.closedByOwnerCount, 0);
    assert.equal(s.closedByHeirCount, 0);
    assert.equal(s.nextExpiryHeight, FIRST_EXPIRY);
    assert.equal(s.nextExpiryRungIndex, 0);
    assert.equal(s.expiredFundedCount, 0);
  });

  it("at the exact first expiry: rung 0 flips to recoverable, 9 collectable", () => {
    const s = buildLadderStatus(terms, FIRST_EXPIRY);
    assert.equal(s.collectableCount, 9);
    assert.equal(s.collectableAmountMicroNoid, 9_000_000);
    assert.equal(s.recoverableCount, 1);
    assert.equal(s.recoverableAmountMicroNoid, 1_000_000);
    assert.equal(s.expiredFundedCount, 1);
    assert.equal(s.nextExpiryHeight, terms[1]!.expiryHeight);
    assert.equal(s.nextExpiryRungIndex, 1);
  });

  it("between expiries: exactly k+1 rungs recoverable after k expiries", () => {
    const mid = terms[4]!.expiryHeight; // rung 4 expired, rung 5 not yet
    const s = buildLadderStatus(terms, mid);
    assert.equal(s.collectableCount, 5);
    assert.equal(s.recoverableCount, 5);
    assert.equal(s.nextExpiryRungIndex, 5);
  });

  it("at the last expiry: all 10 rungs recoverable, next expiry = null", () => {
    const s = buildLadderStatus(terms, LAST_EXPIRY);
    assert.equal(s.collectableCount, 0);
    assert.equal(s.recoverableCount, 10);
    assert.equal(s.recoverableAmountMicroNoid, 10_000_000);
    assert.equal(s.nextExpiryHeight, null);
    assert.equal(s.nextExpiryRungIndex, null);
    assert.equal(s.expiredFundedCount, 10);
  });

  it("closed rungs leave the collectable/recoverable buckets", () => {
    const statuses = terms.map((_, i) =>
      i === 0 ? ("closed-by-owner" as const) : i === 9 ? ("closed-by-heir" as const) : ("funded" as const),
    );
    const s = buildLadderStatus(terms, LAST_EXPIRY, statuses);
    assert.equal(s.closedByOwnerCount, 1);
    assert.equal(s.closedByOwnerAmountMicroNoid, 1_000_000);
    assert.equal(s.closedByHeirCount, 1);
    assert.equal(s.closedByHeirAmountMicroNoid, 1_000_000);
    assert.equal(s.recoverableCount, 8);
    assert.equal(s.collectableCount, 0);
    assert.equal(s.rungCount, 10);
  });

  it("a sparse statuses array defaults missing entries to funded", () => {
    const statuses = new Array(terms.length).fill(undefined);
    statuses[3] = "closed-by-owner" as const;
    const s = buildLadderStatus(terms, FIRST_EXPIRY - 1, statuses);
    assert.equal(s.collectableCount, 9);
    assert.equal(s.closedByOwnerCount, 1);
  });
});

describe("status builder validation", () => {
  it("rejects an illegal observed status with a typed error", () => {
    assert.throws(
      () => buildLadderStatus(terms, 0, ["nonsense" as never]),
      (err: unknown) => err instanceof ProofError && err.code === "INVALID_PROOF_STATUS",
    );
  });

  it("rejects a statuses array longer than the ladder", () => {
    assert.throws(
      () => buildLadderStatus(terms, 0, new Array(11).fill("funded" as const)),
      (err: unknown) => err instanceof ProofError && err.code === "INVALID_PROOF_STATUS",
    );
  });

  it("rejects a negative or fractional height", () => {
    for (const bad of [-1, 1.5]) {
      assert.throws(
        () => buildLadderStatus(terms, bad),
        (err: unknown) => err instanceof ProofError && err.code === "INVALID_PROOF_STATUS",
      );
    }
  });

  it("rejects empty terms", () => {
    assert.throws(
      () => buildLadderStatus([], 0),
      (err: unknown) => err instanceof ProofError && err.code === "INVALID_PROOF_PARAMS",
    );
  });
});

describe("proof readiness checklist", () => {
  it("all false: not ready, three blockers listed", () => {
    const r = buildReadiness({
      allocationReceived: false,
      approvalExact: false,
      adapterConnected: false,
    });
    assert.equal(r.ready, false);
    assert.equal(r.items.length, 3);
    assert.equal(r.blockers.length, 3);
  });

  it("partial: exactly the false items block", () => {
    const r = buildReadiness({
      allocationReceived: true,
      approvalExact: false,
      adapterConnected: true,
    });
    assert.equal(r.ready, false);
    assert.equal(r.blockers.length, 1);
    assert.match(r.blockers[0]!, /approval/);
  });

  it("all true: ready with zero blockers (booleans passed in, nothing fetched)", () => {
    const r = buildReadiness({
      allocationReceived: true,
      approvalExact: true,
      adapterConnected: true,
    });
    assert.equal(r.ready, true);
    assert.equal(r.blockers.length, 0);
  });

  it("truthy-but-not-true values do not count as ready", () => {
    const r = buildReadiness({
      allocationReceived: "yes" as never,
      approvalExact: 1 as never,
      adapterConnected: true,
    });
    assert.equal(r.ready, false);
  });

  it("rejects a non-object input", () => {
    assert.throws(
      // @ts-expect-error deliberate bad input
      () => buildReadiness(null),
      (err: unknown) => err instanceof ProofError && err.code === "INVALID_READINESS",
    );
  });
});

describe("combined status data", () => {
  it("returns ladder summary + readiness in one payload", () => {
    const data = buildStatusData(
      terms,
      FIRST_EXPIRY,
      undefined,
      { allocationReceived: false, approvalExact: false, adapterConnected: true },
    );
    assert.equal(data.ladder.recoverableCount, 1);
    assert.equal(data.ladder.collectableCount, 9);
    assert.equal(data.readiness.ready, false);
    assert.equal(data.readiness.items.length, 3);
  });
});
