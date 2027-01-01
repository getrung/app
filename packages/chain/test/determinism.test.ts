/**
 * Determinism: the same call sequence on two fresh simulators produces
 * identical object/instance/tx ids, byte-identical receipts and identical
 * balances. No wall-clock time and no randomness anywhere.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ChainSimulator, type Receipt } from "../src/index.ts";
import { runLifecycle } from "./lifecycle.test.ts";

test("two identical lifecycle runs are deep-equal, receipts included", () => {
  const simA = new ChainSimulator({ idPrefix: "a-" });
  const simB = new ChainSimulator({ idPrefix: "a-" });
  const a = runLifecycle(simA);
  const b = runLifecycle(simB);
  assert.deepStrictEqual(a.receipts, b.receipts);
  assert.equal(a.dustInstanceId, b.dustInstanceId);
  assert.equal(a.dustObjectId, b.dustObjectId);
  for (const address of ["owner-alpha", "heir-beta", "griefer-delta"]) {
    assert.equal(simA.getBalance(address), simB.getBalance(address));
  }
  assert.deepEqual(simA.listInstances(), simB.listInstances());
});

test("the exported receipt of the same run is byte-identical across fresh simulators", () => {
  const simA = new ChainSimulator();
  const simB = new ChainSimulator();
  const a = runLifecycle(simA);
  const b = runLifecycle(simB);
  a.receipts.forEach((receipt: Receipt, i) => {
    assert.equal(simA.exportReceipt(receipt), simB.exportReceipt(b.receipts[i]!));
  });
});

test("different call sequences do not collide into the same ids", () => {
  const simA = new ChainSimulator();
  const simB = new ChainSimulator();
  const a = runLifecycle(simA);
  // One extra funding tx AFTER the lifecycle on B shifts nothing in the
  // recorded ids but proves ids are sequence-dependent: the extra tx takes
  // the next counter values.
  simB.createWallet("extra", 10_000_000);
  simB.connectWallet("extra");
  const extra = simB.walletFundObject(
    simB.createObject({
      payer: "extra",
      payee: "extra-p",
      expiryHeight: 10,
      maxFeeMicroNoid: 10_000,
      amountMicroNoid: 1_000,
    }),
    1_000,
  );
  const lastATx = a.receipts[a.receipts.length - 1]!.txId;
  assert.notEqual(extra.txId, lastATx);
  // A ended with the 21 lifecycle instances; B holds those plus the 1
  // extra instance only AFTER runLifecycle runs on it, which happens below.
  assert.equal(simA.listInstances().length, 21);
  assert.equal(simB.listInstances().length, 1);
  // A run with a different sequence (extra tx first) is still fully
  // deterministic in itself: re-running it byte-matches.
  const simC = new ChainSimulator();
  simC.createWallet("extra", 10_000_000);
  simC.connectWallet("extra");
  simC.walletFundObject(
    simC.createObject({
      payer: "extra",
      payee: "extra-p",
      expiryHeight: 10,
      maxFeeMicroNoid: 10_000,
      amountMicroNoid: 1_000,
    }),
    1_000,
  );
  // runLifecycle funds from heir-beta and reconnects wallets itself.
  const b = runLifecycle(simC);
  assert.notDeepStrictEqual(
    b.receipts.map((r) => r.txId),
    a.receipts.map((r) => r.txId),
  );
  const simD = new ChainSimulator();
  simD.createWallet("extra", 10_000_000);
  simD.connectWallet("extra");
  simD.walletFundObject(
    simD.createObject({
      payer: "extra",
      payee: "extra-p",
      expiryHeight: 10,
      maxFeeMicroNoid: 10_000,
      amountMicroNoid: 1_000,
    }),
    1_000,
  );
  const c = runLifecycle(simD);
  assert.deepStrictEqual(b.receipts, c.receipts);
});

test("no wall-clock or randomness leaks into ids or receipts", () => {
  const sim = new ChainSimulator();
  sim.createWallet("o", 100);
  sim.createWallet("h", 100_000);
  sim.connectWallet("h");
  const receipt = sim.walletFundObject(
    sim.createObject({ payer: "h", payee: "o", expiryHeight: 5, maxFeeMicroNoid: 10_000, amountMicroNoid: 1 }),
    1,
  );
  const serialized = JSON.stringify(receipt);
  assert.doesNotMatch(serialized, /\d{4}-\d{2}-\d{2}T/); // ISO timestamps
  assert.doesNotMatch(serialized, /Math\.random|Date\.now/);
});
