/**
 * Boundary, race and actor tests: expiry-1 / expiry / expiry+1 for both
 * roles, wrong actor in both directions, double close, boundary race
 * (first closing call in a height wins), and preview agreement.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ChainError,
  ChainSimulator,
  CLOSE_FEE_MICRONOID,
  type RefundablePaymentTerms,
} from "../src/index.ts";

const OWNER = "owner-x";
const HEIR = "heir-y";
const STRANGER = "stranger-z";

function setup(): { sim: ChainSimulator; instanceId: string; expiryHeight: number } {
  const sim = new ChainSimulator();
  sim.createWallet(OWNER, 1_000_000);
  sim.createWallet(HEIR, 1_000_000);
  sim.createWallet(STRANGER, 1_000_000);
  const terms: RefundablePaymentTerms = {
    payer: HEIR,
    payee: OWNER,
    expiryHeight: 500,
    maxFeeMicroNoid: 10_000,
    amountMicroNoid: 50_000,
  };
  const objectId = sim.createObject(terms);
  sim.connectWallet(HEIR);
  const fund = sim.walletFundObject(objectId, 50_000);
  return { sim, instanceId: fund.funded[0]!.instanceId, expiryHeight: 500 };
}

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof ChainError, `expected ChainError, got ${String(err)}`);
    assert.equal((err as ChainError).code, code);
    return;
  }
  assert.fail(`expected ChainError with code ${code}, but the call succeeded`);
}

test("owner can collect at expiry-1 and expiry+1 is heir-only", () => {
  const { sim, instanceId, expiryHeight } = setup();
  const preview = sim.previewObjectCall(instanceId, OWNER, expiryHeight - 1);
  assert.equal(preview.allowed, true);
  assert.equal(preview.role, "owner");
  assert.equal(preview.action, "collect");
  assert.equal(preview.estimatedFeeMicroNoid, CLOSE_FEE_MICRONOID);
  const receipt = sim.walletCallObject(instanceId, OWNER);
  assert.equal(receipt.instanceStatusAfter, "closed-by-owner");
  assert.equal(receipt.height, 0);
});

test("owner collect at expiry and expiry+1 is TOO_LATE", () => {
  for (const delta of [0, 1]) {
    const { sim, instanceId, expiryHeight } = setup();
    const preview = sim.previewObjectCall(instanceId, OWNER, expiryHeight + delta);
    assert.equal(preview.allowed, false);
    assert.equal(preview.reason, "TOO_LATE");
    assert.equal(preview.estimatedFeeMicroNoid, null);
    sim.advanceTo(expiryHeight + delta);
    expectCode(() => sim.walletCallObject(instanceId, OWNER), "TOO_LATE");
    // Rejected closes leave the instance funded.
    assert.equal(sim.getInstance(instanceId).status, "funded");
  }
});

test("heir recover before expiry is TOO_EARLY; allowed at expiry and expiry+1", () => {
  for (const delta of [-1, 0, 1]) {
    const { sim, instanceId, expiryHeight } = setup();
    const preview = sim.previewObjectCall(instanceId, HEIR, expiryHeight + delta);
    if (delta < 0) {
      assert.equal(preview.allowed, false);
      assert.equal(preview.reason, "TOO_EARLY");
      assert.equal(preview.role, "heir");
      assert.equal(preview.action, null);
    } else {
      assert.equal(preview.allowed, true);
      assert.equal(preview.reason, null);
    }
    if (delta < 0) {
      sim.advanceTo(expiryHeight + delta);
      expectCode(() => sim.walletCallObject(instanceId, HEIR), "TOO_EARLY");
      assert.equal(sim.getInstance(instanceId).status, "funded");
    } else {
      sim.advanceTo(expiryHeight + delta);
      const receipt = sim.walletCallObject(instanceId, HEIR);
      assert.equal(receipt.instanceStatusAfter, "closed-by-heir");
    }
  }
});

test("wrong actor both directions: a third address is rejected in both windows", () => {
  const { sim, instanceId, expiryHeight } = setup();
  // Owner window (before expiry): stranger is not a party.
  let preview = sim.previewObjectCall(instanceId, STRANGER, expiryHeight - 1);
  assert.equal(preview.allowed, false);
  assert.equal(preview.reason, "WRONG_ACTOR");
  assert.equal(preview.role, null);
  expectCode(() => sim.walletCallObject(instanceId, STRANGER), "WRONG_ACTOR");

  // Heir window (at/after expiry): stranger still not a party.
  sim.advanceTo(expiryHeight + 1);
  preview = sim.previewObjectCall(instanceId, STRANGER, expiryHeight + 1);
  assert.equal(preview.allowed, false);
  assert.equal(preview.reason, "WRONG_ACTOR");
  expectCode(() => sim.walletCallObject(instanceId, STRANGER), "WRONG_ACTOR");
  assert.equal(sim.getInstance(instanceId).status, "funded");
});

test("boundary race: at the expiry height the first closing call wins", () => {
  // Heir closes first at the boundary; the owner's call in the same block
  // (same height, nothing advanced in between) sees ALREADY_CLOSED.
  const a = setup();
  a.sim.advanceTo(a.expiryHeight);
  const winner = a.sim.walletCallObject(a.instanceId, HEIR);
  assert.equal(winner.action, "recover");
  assert.equal(winner.height, a.expiryHeight);
  expectCode(() => a.sim.walletCallObject(a.instanceId, OWNER), "ALREADY_CLOSED");

  // Symmetric race before expiry: owner closes at expiry-1, the heir's
  // same-height call loses and sees ALREADY_CLOSED (not TOO_EARLY).
  const b = setup();
  b.sim.advanceTo(b.expiryHeight - 1);
  const ownerWinner = b.sim.walletCallObject(b.instanceId, OWNER);
  assert.equal(ownerWinner.action, "collect");
  const preview = b.sim.previewObjectCall(b.instanceId, HEIR, b.expiryHeight - 1);
  assert.equal(preview.allowed, false);
  assert.equal(preview.reason, "ALREADY_CLOSED");
  expectCode(() => b.sim.walletCallObject(b.instanceId, HEIR), "ALREADY_CLOSED");
});

test("double close in either direction is ALREADY_CLOSED", () => {
  const { sim, instanceId, expiryHeight } = setup();
  sim.advanceTo(expiryHeight);
  sim.walletCallObject(instanceId, HEIR);
  expectCode(() => sim.walletCallObject(instanceId, HEIR), "ALREADY_CLOSED");
  expectCode(() => sim.walletCallObject(instanceId, OWNER), "ALREADY_CLOSED");
});

test("a fresh instance can be funded from the same object after a close", () => {
  // Objects stay open: closing one instance does not close the object, so
  // griefers can keep funding lookalikes from it at any time.
  const { sim, instanceId, expiryHeight } = setup();
  sim.advanceTo(expiryHeight);
  const closed = sim.walletCallObject(instanceId, HEIR);
  sim.connectWallet(HEIR);
  const again = sim.walletFundObject(closed.objectId, 50_000);
  assert.notEqual(again.funded[0]!.instanceId, instanceId);
  assert.equal(sim.getObjectInstances(closed.objectId).length, 2);
});

test("a party previewing a closed instance still sees their role", () => {
  const { sim, instanceId, expiryHeight } = setup();
  sim.advanceTo(expiryHeight);
  sim.walletCallObject(instanceId, HEIR);
  const heirPreview = sim.previewObjectCall(instanceId, HEIR, expiryHeight + 1);
  assert.equal(heirPreview.allowed, false);
  assert.equal(heirPreview.reason, "ALREADY_CLOSED");
  assert.equal(heirPreview.role, "heir");
  assert.equal(heirPreview.action, null);
  const ownerPreview = sim.previewObjectCall(instanceId, OWNER, expiryHeight + 1);
  assert.equal(ownerPreview.role, "owner");
  assert.equal(ownerPreview.reason, "ALREADY_CLOSED");
  const strangerPreview = sim.previewObjectCall(instanceId, STRANGER, expiryHeight + 1);
  assert.equal(strangerPreview.role, null);
});
