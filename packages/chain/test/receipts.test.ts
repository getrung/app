/**
 * Receipt export/verify: round-trip fidelity, tamper detection on the
 * payload and on the checksum, rejection of malformed envelopes, and
 * independence from call order (canonical JSON with sorted keys).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ChainError, ChainSimulator } from "../src/index.ts";

const OWNER = "owner-r";
const HEIR = "heir-r";

function withReceipts() {
  const sim = new ChainSimulator();
  sim.createWallet(OWNER, 0);
  sim.createWallet(HEIR, 10_000_000);
  const objectId = sim.createObject({
    payer: HEIR,
    payee: OWNER,
    expiryHeight: 100,
    maxFeeMicroNoid: 10_000,
    amountMicroNoid: 500_000,
  });
  sim.connectWallet(HEIR);
  const fund = sim.walletFundObject(objectId, 500_000);
  sim.advanceTo(50);
  const call = sim.walletCallObject(fund.funded[0]!.instanceId, OWNER);
  return { sim, fund, call };
}

test("receipt export/verify round-trip preserves the receipt exactly", () => {
  const { sim, fund, call } = withReceipts();
  for (const receipt of [fund, call]) {
    const exported = sim.exportReceipt(receipt);
    const verified = sim.verifyReceipt(exported);
    assert.deepStrictEqual(verified, receipt);
    // Round-trip is stable: re-exporting the verified receipt matches.
    assert.equal(sim.exportReceipt(verified), exported);
  }
});

test("tampering with the receipt payload is rejected", () => {
  const { sim, call } = withReceipts();
  const exported = sim.exportReceipt(call);
  const parsed = JSON.parse(exported) as { integrity: string; receipt: Record<string, unknown> };
  // A realism-preserving tamper: claim a different fee and re-serialize.
  const tamperedReceipt = { ...parsed.receipt, feeMicroNoid: 1 };
  const tampered = JSON.stringify({ version: 1, integrity: parsed.integrity, receipt: tamperedReceipt });
  expectCode(() => sim.verifyReceipt(tampered), "VALIDATION");
});

test("tampering with the checksum is rejected", () => {
  const { sim, call } = withReceipts();
  const exported = sim.exportReceipt(call);
  const parsed = JSON.parse(exported) as { integrity: string; receipt: unknown };
  const fakeIntegrity = "0".repeat(64);
  assert.notEqual(parsed.integrity, fakeIntegrity);
  const tampered = JSON.stringify({ ...parsed, integrity: fakeIntegrity });
  expectCode(() => sim.verifyReceipt(tampered), "VALIDATION");
});

test("malformed envelopes are rejected with VALIDATION", () => {
  const { sim } = withReceipts();
  expectCode(() => sim.verifyReceipt(""), "VALIDATION");
  expectCode(() => sim.verifyReceipt("not json"), "VALIDATION");
  expectCode(() => sim.verifyReceipt("[]"), "VALIDATION");
  expectCode(() => sim.verifyReceipt("{}"), "VALIDATION");
  expectCode(() => sim.verifyReceipt('{"version":2,"integrity":"x","receipt":{}}'), "VALIDATION");
  expectCode(
    () => sim.verifyReceipt('{"version":1,"integrity":"x","receipt":{"kind":"mystery"}}'),
    "VALIDATION",
  );
  expectCode(
    () => sim.verifyReceipt('{"version":1,"integrity":"x","receipt":{"kind":"call"}}'),
    "VALIDATION",
  );
});

test("receipt exports are canonical: key order in the original object does not matter", () => {
  const { sim, call } = withReceipts();
  const reordered = {
    actorBalanceAfter: call.actorBalanceAfter,
    instanceStatusAfter: call.instanceStatusAfter,
    transferredMicroNoid: call.transferredMicroNoid,
    feeMicroNoid: call.feeMicroNoid,
    action: call.action,
    role: call.role,
    objectId: call.objectId,
    instanceId: call.instanceId,
    actor: call.actor,
    height: call.height,
    txId: call.txId,
    kind: call.kind,
  };
  assert.equal(
    JSON.parse(sim.exportReceipt(reordered) as string).integrity,
    JSON.parse(sim.exportReceipt(call)).integrity,
  );
  // And the verified receipt of the reordered export deep-equals the call.
  assert.deepStrictEqual(sim.verifyReceipt(sim.exportReceipt(reordered)), call);
});

test("receipts carry the kill-check fields (height, actor, instance, fee, resulting state)", () => {
  const { sim, fund, call } = withReceipts();
  assert.equal(fund.kind, "fund");
  assert.equal(fund.height, 0);
  assert.equal(fund.actor, HEIR);
  assert.equal(fund.funded.length, 1);
  assert.equal(fund.actorBalanceAfter, 10_000_000 - 500_000 - 9_000);
  assert.equal(call.kind, "call");
  assert.equal(call.height, 50);
  assert.equal(call.actor, OWNER);
  assert.equal(call.instanceId, fund.funded[0]!.instanceId);
  assert.equal(call.feeMicroNoid, 5_800);
  assert.equal(call.instanceStatusAfter, "closed-by-owner");
  assert.equal(call.actorBalanceAfter, 500_000 - 5_800);
});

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

test("receipt numbers outside their integer/range constraints are rejected", () => {
  const { sim, fund, call } = withReceipts();
  const cases: Array<[unknown, string]> = [
    [{ ...fund, height: 0.5 }, "fund height 0.5"],
    [{ ...fund, feeMicroNoid: -1 }, "fund negative fee"],
    [{ ...fund, totalAmountMicroNoid: 0 }, "fund zero total"],
    [{ ...fund, funded: [{ objectId: "o", instanceId: "i", amountMicroNoid: -1 }] }, "funded amount -1"],
    [{ ...call, height: 0.5 }, "call height 0.5"],
    [{ ...call, transferredMicroNoid: 1.5 }, "call fractional transfer"],
  ];
  for (const [receipt, label] of cases) {
    expectCode(() => sim.verifyReceipt(sim.exportReceipt(receipt as never)), "VALIDATION");
    void label;
  }
});

test("receipt enum values outside the unions are rejected", () => {
  const { sim, call } = withReceipts();
  for (const mutated of [
    { ...call, role: "stranger" },
    { ...call, action: "refund" },
    { ...call, instanceStatusAfter: "pending" },
  ]) {
    expectCode(() => sim.verifyReceipt(sim.exportReceipt(mutated as never)), "VALIDATION");
  }
});

test("negative balances in either receipt kind are rejected", () => {
  const { sim, fund, call } = withReceipts();
  expectCode(() => sim.verifyReceipt(sim.exportReceipt({ ...fund, actorBalanceAfter: -1 } as never)), "VALIDATION");
  expectCode(() => sim.verifyReceipt(sim.exportReceipt({ ...call, actorBalanceAfter: -1 } as never)), "VALIDATION");
  // Zero balances stay valid.
  const zeroOk = sim.verifyReceipt(sim.exportReceipt({ ...fund, actorBalanceAfter: 0 } as never));
  assert.equal(zeroOk.actorBalanceAfter, 0);
});

test("fund receipt total must equal the sum of funded entries", () => {
  const { sim, fund } = withReceipts();
  expectCode(
    () => sim.verifyReceipt(sim.exportReceipt({ ...fund, totalAmountMicroNoid: 1 } as never)),
    "VALIDATION",
  );
  expectCode(
    () => sim.verifyReceipt(sim.exportReceipt({ ...fund, funded: [] } as never)),
    "VALIDATION",
  );
});

test("call receipt outcome must be one consistent tuple", () => {
  const { sim, call } = withReceipts();
  expectCode(
    () => sim.verifyReceipt(sim.exportReceipt({ ...call, instanceStatusAfter: "funded" } as never)),
    "VALIDATION",
  );
  expectCode(
    () =>
      sim.verifyReceipt(
        sim.exportReceipt(
          { ...call, role: "owner", action: "collect", instanceStatusAfter: "closed-by-heir" } as never,
        ),
      ),
    "VALIDATION",
  );
  expectCode(
    () =>
      sim.verifyReceipt(
        sim.exportReceipt({ ...call, role: "heir", action: "recover", instanceStatusAfter: "funded" } as never),
      ),
    "VALIDATION",
  );
});
