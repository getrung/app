/**
 * Exact fee accounting per the 29 Dec kill-check formula:
 * fee = 5,000/tx + 100/input + 700/output + 2,500/net-new-slot.
 * Kill-check references: funding 10 rungs in one tx = 37,800; close = 5,800.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ChainSimulator,
  CLOSE_FEE_MICRONOID,
  FEE_FLOOR,
  estimateCloseFee,
  estimateFundingFee,
} from "../src/index.ts";

const OWNER = "owner-fee";
const HEIR = "heir-fee";

function freshSim(): ChainSimulator {
  const sim = new ChainSimulator();
  sim.createWallet(OWNER, 0);
  sim.createWallet(HEIR, 100_000_000);
  return sim;
}

test("kill-check reference: funding 10 rungs in one tx costs 37,800 microNOID", () => {
  assert.equal(estimateFundingFee(10), 37_800);
  assert.equal(
    estimateFundingFee(10),
    FEE_FLOOR.basePerTx +
      FEE_FLOOR.perInput +
      11 * FEE_FLOOR.perOutput +
      10 * FEE_FLOOR.perNetNewSlot,
  );
});

test("kill-check reference: closing one rung costs 5,800 microNOID", () => {
  assert.equal(estimateCloseFee(), 5_800);
  assert.equal(CLOSE_FEE_MICRONOID, 5_800);
  assert.equal(
    CLOSE_FEE_MICRONOID,
    FEE_FLOOR.basePerTx + FEE_FLOOR.perInput + FEE_FLOOR.perOutput,
  );
});

test("funding fee scales with instance count (1 output per instance + change)", () => {
  assert.equal(estimateFundingFee(1), 9_000);
  assert.equal(estimateFundingFee(2), 5000 + 100 + 3 * 700 + 2 * 2500);
  assert.equal(estimateFundingFee(3), 5000 + 100 + 4 * 700 + 3 * 2500);
});

test("funding tx debits exactly amounts + fee from the funder", () => {
  const sim = freshSim();
  const objectId = sim.createObject({
    payer: HEIR,
    payee: OWNER,
    expiryHeight: 100,
    maxFeeMicroNoid: 10_000,
    amountMicroNoid: 1_000_000,
  });
  sim.connectWallet(HEIR);
  const before = sim.getBalance(HEIR);
  const receipt = sim.walletFundObject(objectId, 1_000_000);
  assert.equal(receipt.feeMicroNoid, 9_000);
  assert.equal(receipt.totalAmountMicroNoid, 1_000_000);
  assert.equal(before - sim.getBalance(HEIR), 1_009_000);
  assert.equal(receipt.actorBalanceAfter, sim.getBalance(HEIR));
});

test("close fee is charged out of the instance amount; receiver nets amount - fee", () => {
  const sim = freshSim();
  const objectId = sim.createObject({
    payer: HEIR,
    payee: OWNER,
    expiryHeight: 10,
    maxFeeMicroNoid: 10_000,
    amountMicroNoid: 1_000_000,
  });
  sim.connectWallet(HEIR);
  const fund = sim.walletFundObject(objectId, 1_000_000);
  sim.advanceTo(5);
  const ownerBefore = sim.getBalance(OWNER);
  const receipt = sim.walletCallObject(fund.funded[0]!.instanceId, OWNER);
  assert.equal(receipt.feeMicroNoid, 5_800);
  assert.equal(receipt.transferredMicroNoid, 1_000_000 - 5_800);
  assert.equal(sim.getBalance(OWNER) - ownerBefore, 1_000_000 - 5_800);
  assert.equal(sim.getBalance(HEIR), 100_000_000 - 1_000_000 - 9_000);
  const instance = sim.getInstance(fund.funded[0]!.instanceId);
  assert.equal(instance.closeFeeMicroNoid, 5_800);
});

test("close fee must fit the instance fee cap", () => {
  const sim = freshSim();
  const objectId = sim.createObject({
    payer: HEIR,
    payee: OWNER,
    expiryHeight: 10,
    maxFeeMicroNoid: 5_799, // one below the close fee
    amountMicroNoid: 1_000_000,
  });
  sim.connectWallet(HEIR);
  const fund = sim.walletFundObject(objectId, 1_000_000);
  const preview = sim.previewObjectCall(fund.funded[0]!.instanceId, OWNER, 5);
  assert.equal(preview.allowed, false);
  assert.equal(preview.reason, "VALIDATION");
  sim.advanceTo(5);
  assert.throws(() => sim.walletCallObject(fund.funded[0]!.instanceId, OWNER), /fee cap/);
  assert.equal(sim.getInstance(fund.funded[0]!.instanceId).status, "funded");
});

test("funding fee with the exact kill-check batch equals the sum debited", () => {
  const sim = freshSim();
  const objectIds = Array.from({ length: 10 }, (_, k) =>
    sim.createObject({
      payer: HEIR,
      payee: OWNER,
      expiryHeight: 1_000 + 100 * k,
      maxFeeMicroNoid: 10_000,
      amountMicroNoid: 2_000_000,
    }),
  );
  sim.connectWallet(HEIR);
  const before = sim.getBalance(HEIR);
  const receipt = sim.walletFundObjects(
    objectIds.map((objectId) => ({ objectId, amountMicroNoid: 2_000_000 })),
  );
  assert.equal(receipt.feeMicroNoid, 37_800);
  assert.equal(before - sim.getBalance(HEIR), 10 * 2_000_000 + 37_800);
});
