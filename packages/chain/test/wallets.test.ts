/**
 * Wallet, height and validation rules: inactive wallets cannot fund or
 * close, heights advance monotonically, unknown ids and malformed arguments
 * are rejected with typed codes, and funding validates the whole batch
 * before applying any of it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ChainError, ChainSimulator } from "../src/index.ts";

const OWNER = "owner-w";
const HEIR = "heir-w";
const GRIEFER = "griefer-w";

function expectCode(fn: () => unknown, code: string): ChainError {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof ChainError, `expected ChainError, got ${String(err)}`);
    assert.equal((err as ChainError).code, code);
    return err as ChainError;
  }
  assert.fail(`expected ChainError with code ${code}, but the call succeeded`);
}

function fundedSim(expiryHeight = 100, amount = 50_000, maxFee = 10_000) {
  const sim = new ChainSimulator();
  sim.createWallet(OWNER, 1_000_000);
  sim.createWallet(HEIR, 1_000_000);
  sim.createWallet(GRIEFER, 1_000_000);
  const objectId = sim.createObject({
    payer: HEIR,
    payee: OWNER,
    expiryHeight,
    maxFeeMicroNoid: maxFee,
    amountMicroNoid: amount,
  });
  sim.connectWallet(HEIR);
  const fund = sim.walletFundObject(objectId, amount);
  return { sim, objectId, instanceId: fund.funded[0]!.instanceId };
}

test("an inactive receiving wallet blocks the close, state unchanged", () => {
  const { sim, instanceId, } = fundedSim(100);
  sim.setWalletActive(OWNER, false);
  const preview = sim.previewObjectCall(instanceId, OWNER, 50);
  assert.equal(preview.allowed, false);
  assert.equal(preview.reason, "INACTIVE_WALLET");
  expectCode(() => sim.walletCallObject(instanceId, OWNER), "INACTIVE_WALLET");
  assert.equal(sim.getInstance(instanceId).status, "funded");
  // Reactivating restores the collect window (still before expiry).
  sim.setWalletActive(OWNER, true);
  const receipt = sim.walletCallObject(instanceId, OWNER);
  assert.equal(receipt.instanceStatusAfter, "closed-by-owner");
});

test("an inactive heir cannot recover even at/after expiry", () => {
  const { sim, instanceId } = fundedSim(100);
  sim.advanceTo(100);
  sim.setWalletActive(HEIR, false);
  expectCode(() => sim.walletCallObject(instanceId, HEIR), "INACTIVE_WALLET");
  assert.equal(sim.getInstance(instanceId).status, "funded");
  sim.setWalletActive(HEIR, true);
  assert.equal(sim.walletCallObject(instanceId, HEIR).action, "recover");
});

test("an inactive wallet cannot fund either", () => {
  const { sim, objectId } = fundedSim();
  sim.connectWallet(GRIEFER);
  sim.setWalletActive(GRIEFER, false);
  expectCode(() => sim.walletFundObject(objectId, 50_000), "INACTIVE_WALLET");
});

test("funding without a connected wallet is a VALIDATION error", () => {
  const sim = new ChainSimulator();
  sim.createWallet(HEIR, 1_000);
  const objectId = sim.createObject({
    payer: HEIR,
    payee: OWNER,
    expiryHeight: 10,
    maxFeeMicroNoid: 10_000,
    amountMicroNoid: 50_000,
  });
  expectCode(() => sim.walletFundObject(objectId, 50_000), "VALIDATION");
  sim.connectWallet(HEIR);
  expectCode(() => sim.walletFundObjects([]), "VALIDATION");
});

test("insufficient balance is rejected and leaves nothing funded", () => {
  const { sim, objectId } = fundedSim();
  sim.connectWallet(GRIEFER);
  expectCode(() => sim.walletFundObject(objectId, 2_000_000), "VALIDATION");
  assert.equal(sim.getObjectInstances(objectId).length, 1, "only the original instance exists");
});

test("all-or-nothing batch funding: one bad entry funds nothing", () => {
  const { sim, objectId } = fundedSim();
  const other = sim.createObject({
    payer: HEIR,
    payee: OWNER,
    expiryHeight: 200,
    maxFeeMicroNoid: 10_000,
    amountMicroNoid: 50_000,
  });
  sim.connectWallet(GRIEFER);
  expectCode(
    () =>
      sim.walletFundObjects([
        { objectId, amountMicroNoid: 50_000 },
        { objectId: "obj-missing", amountMicroNoid: 50_000 },
      ]),
    "UNKNOWN_INSTANCE",
  );
  assert.equal(sim.getObjectInstances(objectId).length, 1);
  assert.equal(sim.getObjectInstances(other).length, 0);
  assert.equal(sim.getBalance(GRIEFER), 1_000_000);
});

test("height is explicit and monotonic", () => {
  const sim = new ChainSimulator({ startHeight: 10 });
  assert.equal(sim.height, 10);
  sim.advanceTo(15);
  sim.advanceBlocks(5);
  assert.equal(sim.height, 20);
  expectCode(() => sim.advanceTo(19), "VALIDATION");
  expectCode(() => sim.advanceBlocks(-1), "VALIDATION");
  assert.equal(sim.height, 20);
});

test("unknown instance and unknown object ids are UNKNOWN_INSTANCE", () => {
  const { sim, objectId, instanceId } = fundedSim();
  expectCode(() => sim.getInstance("inst-nope"), "UNKNOWN_INSTANCE");
  expectCode(() => sim.getObjectInstances("obj-nope"), "UNKNOWN_INSTANCE");
  expectCode(() => sim.walletFundObject("obj-nope", 1_000), "UNKNOWN_INSTANCE");
  expectCode(() => sim.previewObjectCall("inst-nope", OWNER, 1), "UNKNOWN_INSTANCE");
  expectCode(() => sim.walletCallObject("inst-nope", OWNER), "UNKNOWN_INSTANCE");
  // Existing ids keep working.
  assert.equal(sim.getObjectInstances(objectId)[0]!.instanceId, instanceId);
});

test("invalid terms are rejected with VALIDATION", () => {
  const sim = new ChainSimulator();
  const base = {
    payer: HEIR,
    payee: OWNER,
    expiryHeight: 100,
    maxFeeMicroNoid: 10_000,
    amountMicroNoid: 50_000,
  };
  expectCode(() => sim.createObject({ ...base, payer: OWNER }), "VALIDATION"); // payer == payee
  expectCode(() => sim.createObject({ ...base, payer: " " }), "VALIDATION"); // blank address
  expectCode(() => sim.createObject({ ...base, expiryHeight: 0 }), "VALIDATION");
  expectCode(() => sim.createObject({ ...base, expiryHeight: 1.5 }), "VALIDATION");
  expectCode(() => sim.createObject({ ...base, maxFeeMicroNoid: 99 }), "VALIDATION");
  expectCode(() => sim.createObject({ ...base, amountMicroNoid: 0 }), "VALIDATION");
  expectCode(() => sim.createObject({ ...base, amountMicroNoid: Number.MAX_SAFE_INTEGER + 1 }), "VALIDATION");
  expectCode(() => sim.createObject(null as unknown as typeof base), "VALIDATION");
  // Nothing was created.
  assert.equal(sim.listInstances().length, 0);
});

test("wallets must be registered and unique", () => {
  const sim = new ChainSimulator();
  expectCode(() => sim.getBalance("nobody"), "VALIDATION");
  sim.createWallet("a", 1);
  expectCode(() => sim.createWallet("a", 2), "VALIDATION");
  expectCode(() => sim.createWallet("", 1), "VALIDATION");
  expectCode(() => sim.createWallet("b", -1), "VALIDATION");
  expectCode(() => sim.connectWallet("nobody"), "VALIDATION");
  expectCode(() => sim.setWalletActive("nobody", true), "VALIDATION");
});

test("sparse funding entries are rejected before anything is applied", () => {
  const { sim, objectId } = fundedSim();
  sim.connectWallet(GRIEFER);
  // A hole at index 1 must not let one instance get funded without a debit.
  const sparse: Array<{ objectId: string; amountMicroNoid: number }> = [
    { objectId, amountMicroNoid: 50_000 },
  ];
  Object.defineProperty(sparse, "length", { value: 2 }); // creates the hole
  expectCode(() => sim.walletFundObjects(sparse), "VALIDATION");
  assert.equal(sim.getObjectInstances(objectId).length, 1, "only the original instance exists");
  assert.equal(sim.getBalance(GRIEFER), 1_000_000, "griefer not debited");
});

test("an instance whose amount cannot cover the close fee cannot be closed", () => {
  // Dust lookalike: amount 100 < close fee 5,800.
  const { sim, objectId } = fundedSim();
  sim.connectWallet(GRIEFER);
  const dust = sim.walletFundObject(objectId, 100);
  const dustId = dust.funded[0]!.instanceId;
  sim.connectWallet(HEIR);

  // Before expiry: owner is the right actor but the close is unaffordable.
  let preview = sim.previewObjectCall(dustId, OWNER, 50);
  assert.equal(preview.allowed, false);
  assert.equal(preview.reason, "VALIDATION");
  expectCode(() => sim.walletCallObject(dustId, OWNER), "VALIDATION");
  assert.equal(sim.getInstance(dustId).status, "funded");

  // After expiry: heir is the right actor, same rejection, no negative
  // balance anywhere.
  sim.advanceTo(100);
  preview = sim.previewObjectCall(dustId, HEIR, 100);
  assert.equal(preview.allowed, false);
  assert.equal(preview.reason, "VALIDATION");
  expectCode(() => sim.walletCallObject(dustId, HEIR), "VALIDATION");
  assert.equal(sim.getInstance(dustId).status, "funded");
  // The dust funding tx cost the griefer 100 + 9,000 fee; no close ever
  // happened, so nobody gained or lost anything further.
  assert.equal(sim.getBalance(HEIR), 1_000_000 - 50_000 - 9_000, "heir balance unchanged by the rejected close");
  assert.equal(sim.getBalance(OWNER), 1_000_000, "owner balance untouched");
});

test("a close that would overflow the receiving balance to an unsafe integer is rejected", () => {
  const sim = new ChainSimulator();
  sim.createWallet(OWNER, Number.MAX_SAFE_INTEGER);
  sim.createWallet(HEIR, 100_000);
  const objectId = sim.createObject({
    payer: HEIR,
    payee: OWNER,
    expiryHeight: 10,
    maxFeeMicroNoid: 10_000,
    amountMicroNoid: 5_801, // credits exactly 1 microNOID -> unsafe balance
  });
  sim.connectWallet(HEIR);
  const fund = sim.walletFundObject(objectId, 5_801);
  const instanceId = fund.funded[0]!.instanceId;

  const preview = sim.previewObjectCall(instanceId, OWNER, 5);
  assert.equal(preview.allowed, false);
  assert.equal(preview.reason, "VALIDATION");

  sim.advanceTo(5);
  expectCode(() => sim.walletCallObject(instanceId, OWNER), "VALIDATION");
  assert.equal(sim.getInstance(instanceId).status, "funded");
  assert.equal(sim.getBalance(OWNER), Number.MAX_SAFE_INTEGER, "owner balance untouched");
  // A safe amount still closes normally at the same balance level.
  const ok = sim.createObject({
    payer: HEIR,
    payee: OWNER,
    expiryHeight: 10,
    maxFeeMicroNoid: 10_000,
    amountMicroNoid: 5_800,
  });
  const fund2 = sim.walletFundObject(ok, 5_800);
  sim.advanceTo(10);
  assert.equal(sim.walletCallObject(fund2.funded[0]!.instanceId, HEIR).action, "recover");
});

test("height cannot be advanced past a safe integer", () => {
  const sim = new ChainSimulator({ startHeight: Number.MAX_SAFE_INTEGER });
  expectCode(() => sim.advanceBlocks(1), "VALIDATION");
  assert.equal(sim.height, Number.MAX_SAFE_INTEGER, "height unchanged by the rejected advance");
});
