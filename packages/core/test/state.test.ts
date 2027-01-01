import test from "node:test";
import assert from "node:assert/strict";

import { buildTerms, type LadderParams } from "../src/ladder.ts";
import {
  Ladder,
  allowedClose,
  guardClose,
  type Actor,
} from "../src/state.ts";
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

// Expiries: rung 0 -> 110, rung 1 -> 130, rung 2 -> 150.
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

test("owner collect: allowed strictly before expiry (expiry-1)", () => {
  const ladder = freshLadder();
  assert.doesNotThrow(() => ladder.ownerCollect(0, 109));
  assert.equal(ladder.getRung(0)!.status, "closed-by-owner");
  assert.equal(ladder.getRung(0)!.closedAtHeight, 109);
});

test("owner collect: rejected at exact expiry (boundary race -> heir side wins)", () => {
  const ladder = freshLadder();
  expectCode(() => ladder.ownerCollect(0, 110), "OWNER_TOO_EARLY");
});

test("owner collect: rejected at expiry+1", () => {
  const ladder = freshLadder();
  expectCode(() => ladder.ownerCollect(0, 111), "OWNER_TOO_EARLY");
});

test("heir recover: rejected at expiry-1", () => {
  const ladder = freshLadder();
  expectCode(() => ladder.heirRecover(0, 109), "HEIR_TOO_EARLY");
});

test("heir recover: allowed at exact expiry", () => {
  const ladder = freshLadder();
  assert.doesNotThrow(() => ladder.heirRecover(0, 110));
  assert.equal(ladder.getRung(0)!.status, "closed-by-heir");
  assert.equal(ladder.getRung(0)!.closedAtHeight, 110);
});

test("heir recover: allowed at expiry+1", () => {
  const ladder = freshLadder();
  assert.doesNotThrow(() => ladder.heirRecover(0, 111));
  assert.equal(ladder.getRung(0)!.status, "closed-by-heir");
});

test("wrong actor: heir acting where only owner may, and vice versa, is rejected", () => {
  const ladder = freshLadder();
  // Heir cannot collect before expiry: blocked by the expiry guard.
  expectCode(() => ladder.heirRecover(0, 109), "HEIR_TOO_EARLY");
  // Owner cannot act at/after expiry even on an unexpired-other rung.
  expectCode(() => ladder.ownerCollect(0, 110), "OWNER_TOO_EARLY");
});

test("double close: closed rung is terminal for both actors", () => {
  const ladder = freshLadder();
  ladder.ownerCollect(0, 100);
  expectCode(() => ladder.ownerCollect(0, 100), "ALREADY_CLOSED");
  expectCode(() => ladder.heirRecover(0, 110), "ALREADY_CLOSED");

  const ladder2 = freshLadder();
  ladder2.heirRecover(1, 130);
  expectCode(() => ladder2.heirRecover(1, 130), "ALREADY_CLOSED");
  expectCode(() => ladder2.ownerCollect(1, 129), "ALREADY_CLOSED");
  // Status never regresses.
  assert.equal(ladder2.getRung(1)!.status, "closed-by-heir");
});

test("close guards are shared: guardClose and allowedClose expose the same rules", () => {
  const ladder = freshLadder();
  const rung0 = ladder.getRung(0)!;
  assert.equal(allowedClose(rung0.term, "owner" as Actor, 100), "collect");
  assert.equal(allowedClose(rung0.term, "heir" as Actor, 150), "recover");
  assert.equal(guardClose(rung0, "owner", 100), "collect");
  expectCode(() => guardClose(rung0, "owner", 110), "OWNER_TOO_EARLY");
});

test("unknown rung index and bad height are typed errors", () => {
  const ladder = freshLadder();
  expectCode(() => ladder.ownerCollect(99, 100), "NOT_FOUND");
  expectCode(() => ladder.heirRecover(99, 100), "NOT_FOUND");
  expectCode(() => ladder.ownerCollect(0, 1.5), "INVALID_HEIGHT_STATE");
  expectCode(() => ladder.ownerCollect(0, -1), "INVALID_HEIGHT_STATE");
  expectCode(() => ladder.statusAt(-1), "INVALID_HEIGHT_STATE");
});

test("allowedClose validates height directly (NaN / negative cannot unlock an action)", () => {
  const ladder = freshLadder();
  const rung0 = ladder.getRung(0)!;
  expectCode(() => allowedClose(rung0.term, "owner", Number.NaN), "INVALID_HEIGHT_STATE");
  expectCode(() => allowedClose(rung0.term, "heir", Number.NaN), "INVALID_HEIGHT_STATE");
  expectCode(() => allowedClose(rung0.term, "owner", -1), "INVALID_HEIGHT_STATE");
  expectCode(() => allowedClose(rung0.term, "heir", -1), "INVALID_HEIGHT_STATE");
  expectCode(() => allowedClose(rung0.term, "heir", 1.5), "INVALID_HEIGHT_STATE");
});

test("statusAt: counts and amounts split by collectable / recoverable / closed", () => {
  const ladder = freshLadder();
  let s = ladder.statusAt(100);
  assert.deepEqual(
    [s.collectableCount, s.recoverableCount, s.closedByOwnerCount, s.closedByHeirCount],
    [3, 0, 0, 0],
  );
  assert.equal(s.collectableAmount, 3_000);

  ladder.ownerCollect(0, 100); // rung 0 closed by owner
  s = ladder.statusAt(100);
  assert.deepEqual(
    [s.collectableCount, s.collectableAmount, s.closedByOwnerCount, s.closedByOwnerAmount],
    [2, 2_000, 1, 1_000],
  );

  // At height 130: rung 0 closed, rung 1 closed-by-owner earlier is still
  // closed; rung 2 unexpired (150) -> collectable; rung 1 was collected at
  // 120 so not recoverable. Rung recovery split:
  const ladder2 = freshLadder();
  ladder2.ownerCollect(0, 105);
  s = ladder2.statusAt(130);
  // rung 0 closed-by-owner; rung 1 (expiry 130) funded at expiry -> recoverable;
  // rung 2 (expiry 150) funded -> collectable.
  assert.deepEqual([s.collectableCount, s.recoverableCount], [1, 1]);
  assert.equal(s.recoverableAmount, 1_000);

  ladder2.heirRecover(1, 130);
  s = ladder2.statusAt(150);
  // At height 150 rung 2 is exactly at its expiry -> recoverable, not
  // collectable (the boundary belongs to the heir).
  assert.deepEqual(
    [s.collectableCount, s.recoverableCount, s.closedByHeirCount, s.closedByHeirAmount],
    [0, 1, 1, 1_000],
  );
});

test("ladder construction: rejects empty terms and duplicate indexes", () => {
  expectCode(() => new Ladder([]), "INVALID_LADDER");
  const terms = buildTerms(baseParams());
  expectCode(() => new Ladder([...terms, terms[0]!]), "INVALID_LADDER");
});

test("regression: mutating returned snapshots cannot reopen a closed rung", () => {
  const ladder = freshLadder();
  ladder.ownerCollect(0, 100);
  const snap = ladder.getRung(0)!;
  const snaps = ladder.allRungs();
  // Tamper with every returned object.
  (snap as { status: string }).status = "funded";
  (snap as { closedAtHeight?: number }).closedAtHeight = undefined;
  for (const s of snaps) {
    (s as { status: string }).status = "funded";
  }
  // The engine's own state is untouched; terminal state still holds.
  assert.equal(ladder.getRung(0)!.status, "closed-by-owner");
  expectCode(() => ladder.ownerCollect(0, 100), "ALREADY_CLOSED");
  expectCode(() => ladder.heirRecover(0, 110), "ALREADY_CLOSED");
});

test("parties: reports owner and heir from the swapped roles", () => {
  const ladder = freshLadder();
  assert.deepEqual(ladder.parties(), { owner: "owner-addr", heir: "heir-addr" });
});

test("allRungs: ordered by index regardless of construction order", () => {
  const terms = buildTerms(baseParams());
  const shuffled = new Ladder([terms[2]!, terms[0]!, terms[1]!]);
  assert.deepEqual(shuffled.allRungs().map((r) => r.term.index), [0, 1, 2]);
});
