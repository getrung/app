/**
 * Full lifecycle E2E, mirroring the lane-1 check-in flow on the simulator:
 *
 *   fund 10 rungs -> advance -> check-in (collect every unexpired rung +
 *   fund a fresh ladder) -> silence past expiries -> heir recovers the fresh
 *   ladder rung by rung.
 *
 * Every step asserts exact balances and fees, so the lifecycle doubles as
 * an accounting proof.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ChainSimulator,
  CLOSE_FEE_MICRONOID,
  estimateFundingFee,
  instanceMatchesTerms,
  type ChainSimulator as Simulator,
  type Receipt,
} from "../src/index.ts";

const OWNER = "owner-alpha";
const HEIR = "heir-beta";
const GRIEFER = "griefer-delta";

const LADDER_START = 1_000;
const SILENCE = 500;
const PERIOD = 100;
const RUNGS = 10;
const RUNG_AMOUNT = 1_000_000;
const FEE_CAP = 10_000;

/** Expiry of rung k (0-based) for a ladder funded from startHeight. */
export function expiryOf(startHeight: number, k: number): number {
  return startHeight + SILENCE + k * PERIOD;
}

interface LadderIds {
  objectIds: string[];
  instanceIds: string[];
}

function fundLadder(sim: Simulator, startHeight: number, funder: string): LadderIds {
  sim.connectWallet(funder);
  const objectIds: string[] = [];
  for (let k = 0; k < RUNGS; k += 1) {
    objectIds.push(
      sim.createObject({
        payer: HEIR,
        payee: OWNER,
        expiryHeight: expiryOf(startHeight, k),
        maxFeeMicroNoid: FEE_CAP,
        amountMicroNoid: RUNG_AMOUNT,
      }),
    );
  }
  const fund = sim.walletFundObjects(
    objectIds.map((objectId) => ({ objectId, amountMicroNoid: RUNG_AMOUNT })),
  );
  assert.equal(fund.feeMicroNoid, estimateFundingFee(RUNGS));
  return { objectIds, instanceIds: fund.funded.map((f) => f.instanceId) };
}

/** One full lifecycle against a fresh simulator; returns everything observed. */
export function runLifecycle(sim: Simulator): {
  receipts: Receipt[];
  dustInstanceId: string;
  dustObjectId: string;
} {
  const receipts: Receipt[] = [];
  sim.createWallet(OWNER, 0);
  sim.createWallet(HEIR, 50_000_000);
  sim.createWallet(GRIEFER, 500_000);

  // 1. Fund the first ladder: 10 rungs in one tx at height 900.
  sim.advanceTo(LADDER_START - 100);
  const ladder1 = fundLadder(sim, LADDER_START, HEIR);
  assert.equal(ladder1.instanceIds.length, RUNGS);

  // 2. Advance past the first half of the expiries? No: check-in happens
  //    strictly before the FIRST expiry (900 + 500 = 1400).
  const checkInHeight = LADDER_START + SILENCE - 100; // 1400 - 100 = 1300
  sim.advanceTo(checkInHeight);

  // 3. Check-in: owner collects every unexpired rung (10 calls), then the
  //    heir funds a fresh ladder. Collect is one call per rung, NOT atomic.
  for (const instanceId of ladder1.instanceIds) {
    receipts.push(sim.walletCallObject(instanceId, OWNER));
  }
  const ladder2 = fundLadder(sim, checkInHeight, HEIR);
  assert.equal(ladder2.instanceIds.length, RUNGS);

  // 4. A third party funds a dust lookalike from one of the ladder-2
  //    openings; it coexists and is distinguishable by terms. Griefing is
  //    the griefer's own cost: their fee and dust amount stay spent.
  sim.connectWallet(GRIEFER);
  const dustObjectId = ladder2.objectIds[3]!;
  const dustFund = sim.walletFundObject(dustObjectId, 100);
  receipts.push(dustFund);
  const dustInstanceId = dustFund.funded[0]!.instanceId;
  sim.connectWallet(HEIR);

  // 5. Silence: nobody checks in again, so every ladder-2 expiry passes.
  sim.advanceTo(expiryOf(checkInHeight, RUNGS - 1) + 50);

  // 6. Heir recovers the fresh ladder rung by rung. The dust instance
  //    (amount 100 < close fee 5,800) cannot be closed by anyone: its
  //    amount cannot cover its own close fee, so it stays locked forever —
  //    the griefer's cost, nobody else's.
  for (const instanceId of ladder2.instanceIds) {
    receipts.push(sim.walletCallObject(instanceId, HEIR));
  }
  assert.equal(sim.getInstance(dustInstanceId).status, "funded");

  return { receipts, dustInstanceId, dustObjectId };
}

test("lifecycle: 10 rungs funded in one tx cost exactly 37,800 microNOID in fees", () => {
  const sim = new ChainSimulator();
  sim.createWallet(OWNER, 0);
  sim.createWallet(HEIR, 50_000_000);
  sim.advanceTo(LADDER_START - 100);
  const heirBefore = sim.getBalance(HEIR);
  const ladder = fundLadder(sim, LADDER_START, HEIR);
  assert.equal(ladder.instanceIds.length, RUNGS);
  const fundingFee = estimateFundingFee(RUNGS);
  assert.equal(fundingFee, 37_800);
  assert.equal(
    heirBefore - sim.getBalance(HEIR),
    RUNGS * RUNG_AMOUNT + fundingFee,
  );
});

test("lifecycle: check-in collects every unexpired rung, then funds a fresh ladder", () => {
  const sim = new ChainSimulator();
  sim.createWallet(OWNER, 0);
  sim.createWallet(HEIR, 50_000_000);
  sim.advanceTo(LADDER_START - 100);
  const ladder1 = fundLadder(sim, LADDER_START, HEIR);
  sim.advanceTo(LADDER_START + SILENCE - 100);

  const ownerBefore = sim.getBalance(OWNER);
  for (const instanceId of ladder1.instanceIds) {
    const receipt = sim.walletCallObject(instanceId, OWNER);
    assert.equal(receipt.role, "owner");
    assert.equal(receipt.action, "collect");
    assert.equal(receipt.feeMicroNoid, CLOSE_FEE_MICRONOID);
    assert.equal(receipt.transferredMicroNoid, RUNG_AMOUNT - CLOSE_FEE_MICRONOID);
  }
  assert.equal(sim.getBalance(OWNER) - ownerBefore, RUNGS * (RUNG_AMOUNT - CLOSE_FEE_MICRONOID));
  for (const instanceId of ladder1.instanceIds) {
    assert.equal(sim.getInstance(instanceId).status, "closed-by-owner");
    assert.equal(sim.getInstance(instanceId).closedBy, OWNER);
  }

  // Fresh ladder funded at the check-in height.
  const heirBefore = sim.getBalance(HEIR);
  const ladder2 = fundLadder(sim, LADDER_START + SILENCE - 100, HEIR);
  assert.notDeepStrictEqual(ladder2.instanceIds, ladder1.instanceIds);
  for (let k = 0; k < RUNGS; k += 1) {
    assert.equal(ladder2.objectIds[k] !== ladder1.objectIds[k], true);
  }
  assert.equal(
    heirBefore - sim.getBalance(HEIR),
    RUNGS * RUNG_AMOUNT + estimateFundingFee(RUNGS),
  );
});

test("lifecycle: after silence the heir recovers the fresh ladder rung by rung", () => {
  const sim = new ChainSimulator();
  sim.createWallet(OWNER, 0);
  sim.createWallet(HEIR, 50_000_000);
  sim.advanceTo(LADDER_START - 100);
  fundLadder(sim, LADDER_START, HEIR);
  sim.advanceTo(LADDER_START + SILENCE - 100);
  for (const instance of sim.listInstances()) {
    sim.walletCallObject(instance.instanceId, OWNER);
  }
  const ladder2 = fundLadder(sim, LADDER_START + SILENCE - 100, HEIR);

  // Silence: no check-in, all ladder-2 expiries pass.
  sim.advanceTo(expiryOf(LADDER_START + SILENCE - 100, RUNGS - 1) + 1);
  const heirBefore = sim.getBalance(HEIR);
  ladder2.instanceIds.forEach((instanceId, i) => {
    const receipt = sim.walletCallObject(instanceId, HEIR);
    assert.equal(receipt.role, "heir");
    assert.equal(receipt.action, "recover");
    assert.equal(receipt.height, expiryOf(LADDER_START + SILENCE - 100, RUNGS - 1) + 1);
    assert.equal(receipt.instanceStatusAfter, "closed-by-heir");
    assert.equal(
      receipt.transferredMicroNoid,
      RUNG_AMOUNT - CLOSE_FEE_MICRONOID,
      `rung ${i} must net amount minus close fee`,
    );
  });
  assert.equal(sim.getBalance(HEIR) - heirBefore, RUNGS * (RUNG_AMOUNT - CLOSE_FEE_MICRONOID));
  // Nothing left funded anywhere.
  assert.equal(sim.listInstances().every((i) => i.status !== "funded"), true);
});

test("lifecycle: dust instance from a third party coexists and is ignored by terms match", () => {
  const sim = new ChainSimulator();
  sim.createWallet(OWNER, 0);
  sim.createWallet(HEIR, 50_000_000);
  sim.createWallet(GRIEFER, 500_000);
  sim.advanceTo(LADDER_START - 100);
  const ladder = fundLadder(sim, LADDER_START, HEIR);

  // Third party funds a dust lookalike from the 4th rung's opening.
  sim.connectWallet(GRIEFER);
  const dustFund = sim.walletFundObject(ladder.objectIds[3]!, 100);
  sim.connectWallet(HEIR);

  const instances = sim.getObjectInstances(ladder.objectIds[3]!);
  assert.equal(instances.length, 2, "genuine + dust instance coexist on one object");
  const expected = {
    payer: HEIR,
    payee: OWNER,
    expiryHeight: expiryOf(LADDER_START, 3),
    maxFeeMicroNoid: FEE_CAP,
    amountMicroNoid: RUNG_AMOUNT,
  };
  const genuine = instances.filter((i) => instanceMatchesTerms(i, expected));
  const lookalikes = instances.filter((i) => !instanceMatchesTerms(i, expected));
  assert.equal(genuine.length, 1);
  assert.equal(lookalikes.length, 1);
  assert.equal(lookalikes[0]!.instanceId, dustFund.funded[0]!.instanceId);
  assert.equal(lookalikes[0]!.funder, GRIEFER);
  assert.equal(lookalikes[0]!.amountMicroNoid, 100);
  assert.equal(lookalikes[0]!.instanceId !== genuine[0]!.instanceId, true);
});

test("lifecycle: runLifecycle drives the full flow end to end", () => {
  const sim = new ChainSimulator();
  const { receipts, dustInstanceId } = runLifecycle(sim);
  assert.equal(receipts.length, 2 * RUNGS + 1);
  // Final balances: owner keeps the check-in collections; the griefer pays
  // their own dust funding (fee + amount, by design not a gift to anyone);
  // the heir funded two ladders and recovered one of them plus nothing
  // from the dust (its amount cannot cover the close fee, so it stays
  // locked).
  assert.equal(sim.getBalance(OWNER), RUNGS * (RUNG_AMOUNT - CLOSE_FEE_MICRONOID));
  assert.equal(sim.getBalance(GRIEFER), 500_000 - 100 - estimateFundingFee(1));
  const heirTotal =
    50_000_000 -
    2 * (RUNGS * RUNG_AMOUNT + estimateFundingFee(RUNGS)) + // funded two ladders
    RUNGS * (RUNG_AMOUNT - CLOSE_FEE_MICRONOID); // recovered ladder 2
  assert.equal(sim.getBalance(HEIR), heirTotal);
  // The unclosable dust instance is the only thing left funded.
  assert.equal(sim.getInstance(dustInstanceId).status, "funded");
  assert.equal(
    sim.listInstances().filter((i) => i.status === "funded").length,
    1,
  );
});
