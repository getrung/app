/**
 * The real network adapter stub must fail closed: every method throws a
 * typed NOT_CONNECTED error, and the class carries no endpoint URLs, keys
 * or signing code.
 */
import { test } from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { ChainError, RealChainAdapter } from "../src/index.ts";

const adapter = new RealChainAdapter();
const TERMS = {
  payer: "heir",
  payee: "owner",
  expiryHeight: 100,
  maxFeeMicroNoid: 10_000,
  amountMicroNoid: 1_000,
};

test("every real-adapter method fails closed with NOT_CONNECTED", () => {
  const attempts: Array<[string, () => unknown]> = [
    ["createObject", () => adapter.createObject(TERMS)],
    ["getObjectInstances", () => adapter.getObjectInstances("obj-1")],
    ["previewObjectCall", () => adapter.previewObjectCall("inst-1", "owner", 1)],
    ["walletFundObject", () => adapter.walletFundObject("obj-1", 1_000)],
    ["walletCallObject", () => adapter.walletCallObject("inst-1", "owner")],
    ["exportReceipt", () => adapter.exportReceipt({ kind: "fund" } as never)],
    ["verifyReceipt", () => adapter.verifyReceipt("{}")],
  ];
  for (const [name, attempt] of attempts) {
    try {
      attempt();
      assert.fail(`${name} should have thrown`);
    } catch (err) {
      assert.ok(err instanceof ChainError, `${name} must throw ChainError`);
      assert.equal((err as ChainError).code, "NOT_CONNECTED", `${name} must be NOT_CONNECTED`);
      assert.match((err as ChainError).message, /not connected/);
    }
  }
});

test("the real adapter stub contains no endpoints, keys or signing code", () => {
  const source = readFileSync(new URL("../src/real-adapter.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /https?:\/\//i, "no endpoint URLs");
  assert.doesNotMatch(source, /apiKey|api_key|secret|privateKey|private_key/i, "no keys");
  assert.doesNotMatch(source, /\bsign\b|signTx|signTransaction|fetch\(|http\./i, "no signing or network code");
  assert.match(source, /NOT_CONNECTED/);
});

test("walletFundObjects is part of the interface and fails closed too", () => {
  try {
    adapter.walletFundObjects([{ objectId: "obj-1", amountMicroNoid: 1_000 }]);
    assert.fail("walletFundObjects should have thrown");
  } catch (err) {
    assert.ok(err instanceof ChainError);
    assert.equal((err as ChainError).code, "NOT_CONNECTED");
  }
});
