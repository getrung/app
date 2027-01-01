/** Receipt verifier tests: valid, tampered fee, wrong-actor transitions, integrity. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  collectContext,
  validCollectReceipt,
} from "./helpers.ts";
import {
  canonicalJson,
  verifyReceiptJson,
  verifyReceiptText,
  type ReceiptCall,
  type ReceiptFund,
} from "../src/receipt.ts";
import { ProofError } from "../src/errors.ts";

/** Mirror of the simulator's exportReceipt envelope. */
function envelope(receipt: unknown): { version: number; integrity: string; receipt: unknown } {
  const payload = canonicalJson(receipt);
  // Same digest form as packages/chain/src/simulator.ts exportReceipt.
  // Recomputed here with the verifier's own canonicalJson + sha256 path.
  return { version: 1, integrity: sha256Hex(payload), receipt };
}

function sha256Hex(text: string): string {
  // eslint-disable-next-line -- tests may use node:crypto directly
  // biome-ignore lint: test helper
  return createHash("sha256").update(text, "utf8").digest("hex");
}

import { createHash } from "node:crypto";

const VALID_FUND: ReceiptFund = {
  kind: "fund",
  txId: "tx-fund-1",
  height: 1_000_001,
  actor: "DEMO_HEIR_ADDRESS",
  feeMicroNoid: 37_800,
  totalAmountMicroNoid: 10_000_000,
  funded: Array.from({ length: 10 }, (_, i) => ({
    objectId: "obj-1",
    instanceId: `inst-${i + 1}`,
    amountMicroNoid: 1_000_000,
  })),
  actorBalanceAfter: 0,
};

describe("receipt verifier: valid receipts", () => {
  it("accepts a valid owner-collect call receipt with full context", () => {
    const result = verifyReceiptJson(validCollectReceipt(), collectContext());
    assert.equal(result.valid, true);
    assert.equal(result.code, null);
    assert.equal((result.receipt as ReceiptCall).action, "collect");
    assert.equal(result.integrityChecked, false);
  });

  it("accepts a bare call receipt without context (shape + fee + role/action only)", () => {
    const result = verifyReceiptJson(validCollectReceipt());
    assert.equal(result.valid, true);
  });

  it("accepts a valid heir-recover receipt at/after expiry", () => {
    const receipt = validCollectReceipt({
      actor: "DEMO_HEIR_ADDRESS",
      role: "heir",
      action: "recover",
      instanceStatusAfter: "closed-by-heir",
      height: 1_028_800, // last rung expiry: 1_000_000 + 2_880 + 9*2_880
    });
    const result = verifyReceiptJson(receipt, collectContext());
    assert.equal(result.valid, true, result.message ?? "");
  });

  it("accepts a valid fund receipt and recomputes the 37,800 funding fee", () => {
    const result = verifyReceiptJson(VALID_FUND);
    assert.equal(result.valid, true, result.message ?? "");
  });

  it("accepts an exported envelope with a matching integrity digest", () => {
    const result = verifyReceiptJson(envelope(validCollectReceipt()), collectContext());
    assert.equal(result.valid, true, result.message ?? "");
    assert.equal(result.integrityChecked, true);
  });
});

describe("receipt verifier: tampering", () => {
  it("rejects a tampered fee on a bare receipt with RECEIPT_FEE_MISMATCH", () => {
    const tampered = validCollectReceipt({ feeMicroNoid: 5_799 });
    const result = verifyReceiptJson(tampered, collectContext());
    assert.equal(result.valid, false);
    assert.equal(result.code, "RECEIPT_FEE_MISMATCH");
  });

  it("rejects a tampered fee on a funding receipt", () => {
    const result = verifyReceiptJson({ ...VALID_FUND, feeMicroNoid: 37_000 });
    assert.equal(result.code, "RECEIPT_FEE_MISMATCH");
  });

  it("rejects an envelope whose payload was modified after export", () => {
    const tamperedPayload = validCollectReceipt({ feeMicroNoid: 1 });
    const env = { version: 1, integrity: envelope(validCollectReceipt()).integrity, receipt: tamperedPayload };
    const result = verifyReceiptJson(env, collectContext());
    assert.equal(result.valid, false);
    assert.equal(result.code, "RECEIPT_INTEGRITY_FAILED");
    // integrityChecked is true only when a digest was present AND matched;
    // on a mismatch it is false (the payload was NOT verified intact).
    assert.equal(result.integrityChecked, false);
  });

  it("rejects a wrong digest", () => {
    const env = envelope(validCollectReceipt());
    env.integrity = "0".repeat(64);
    const result = verifyReceiptJson(env);
    assert.equal(result.code, "RECEIPT_INTEGRITY_FAILED");
  });

  it("rejects a funded-amount sum that disagrees with the total", () => {
    const fund: ReceiptFund = {
      ...VALID_FUND,
      totalAmountMicroNoid: 9_000_000,
    };
    const result = verifyReceiptJson(fund);
    assert.equal(result.code, "RECEIPT_AMOUNT_MISMATCH");
  });

  it("rejects duplicate funded-instance references even when the amounts add up", () => {
    const dup: ReceiptFund = {
      ...VALID_FUND,
      totalAmountMicroNoid: 2_000_000,
      feeMicroNoid: 12_200, // would be a valid 2-instance funding fee
      funded: [
        { objectId: "obj-1", instanceId: "inst-1", amountMicroNoid: 1_000_000 },
        { objectId: "obj-1", instanceId: "inst-1", amountMicroNoid: 1_000_000 },
      ],
    };
    const result = verifyReceiptJson(dup);
    assert.equal(result.valid, false);
    assert.equal(result.code, "RECEIPT_MALFORMED");
    assert.match(result.message ?? "", /more than once/);
  });

  it("still accepts distinct funded instances", () => {
    const two: ReceiptFund = {
      kind: "fund",
      txId: "tx-fund-2",
      height: 1_000_001,
      actor: "DEMO_HEIR_ADDRESS",
      feeMicroNoid: 12_200, // 2 instances: 5,000 + 100 + 3x700 + 2x2,500
      totalAmountMicroNoid: 2_000_000,
      funded: [
        { objectId: "obj-1", instanceId: "inst-1", amountMicroNoid: 1_000_000 },
        { objectId: "obj-1", instanceId: "inst-2", amountMicroNoid: 1_000_000 },
      ],
      actorBalanceAfter: 0,
    };
    const result = verifyReceiptJson(two);
    assert.equal(result.valid, true, result.message ?? "");
  });

  it("rejects transferred != amount - fee", () => {
    const receipt = validCollectReceipt({ transferredMicroNoid: 990_000 });
    const result = verifyReceiptJson(receipt, collectContext());
    assert.equal(result.code, "RECEIPT_AMOUNT_MISMATCH");
  });
});

describe("receipt verifier: illegal state transitions", () => {
  it("rejects an owner-collect receipt whose height is at/after expiry", () => {
    const receipt = validCollectReceipt({ height: 1_002_880 }); // rung 0 expiry
    const result = verifyReceiptJson(receipt, collectContext());
    assert.equal(result.valid, false);
    assert.equal(result.code, "RECEIPT_HEIGHT_ILLEGAL");
  });

  it("rejects an heir-recover receipt strictly before expiry", () => {
    const receipt = validCollectReceipt({
      actor: "DEMO_HEIR_ADDRESS",
      role: "heir",
      action: "recover",
      instanceStatusAfter: "closed-by-heir",
      height: 1_002_879, // one block before rung 0 expiry
    });
    const result = verifyReceiptJson(receipt, collectContext());
    assert.equal(result.code, "RECEIPT_HEIGHT_ILLEGAL");
  });

  it("rejects a wrong actor: neither owner nor heir", () => {
    const receipt = validCollectReceipt({ actor: "ATTACKER_ADDRESS" });
    const result = verifyReceiptJson(receipt, collectContext());
    assert.equal(result.valid, false);
    assert.equal(result.code, "RECEIPT_ACTOR_MISMATCH");
  });

  it("rejects a role/action mismatch: heir claiming a collect", () => {
    const receipt = validCollectReceipt({
      actor: "DEMO_HEIR_ADDRESS",
      role: "heir",
      action: "collect",
    });
    const result = verifyReceiptJson(receipt, collectContext());
    assert.equal(result.code, "RECEIPT_ROLE_ACTION_MISMATCH");
  });

  it("rejects a status mismatch: owner collect ending closed-by-heir", () => {
    const receipt = validCollectReceipt({ instanceStatusAfter: "closed-by-heir" });
    const result = verifyReceiptJson(receipt, collectContext());
    assert.equal(result.code, "RECEIPT_STATUS_MISMATCH");
  });

  it("rejects a receipt for an unexpected instance id", () => {
    const receipt = validCollectReceipt({ instanceId: "inst-999" });
    const result = verifyReceiptJson(receipt, collectContext());
    assert.equal(result.code, "RECEIPT_CONTEXT_MISMATCH");
  });
});

describe("receipt verifier: malformed input", () => {
  it("rejects an unknown kind", () => {
    const result = verifyReceiptJson({ kind: "mint", txId: "t" });
    assert.equal(result.code, "RECEIPT_UNKNOWN_KIND");
  });

  it("rejects a call receipt missing fields", () => {
    const result = verifyReceiptJson({ kind: "call", txId: "t" });
    assert.equal(result.code, "RECEIPT_MALFORMED");
  });

  it("rejects a bad envelope version", () => {
    const result = verifyReceiptJson({ version: 2, integrity: "x", receipt: validCollectReceipt() });
    assert.equal(result.code, "RECEIPT_BAD_ENVELOPE");
  });

  it("rejects an envelope missing its integrity digest", () => {
    const result = verifyReceiptJson({ version: 1, receipt: validCollectReceipt() });
    assert.equal(result.code, "RECEIPT_BAD_ENVELOPE");
  });


  it("rejects a hostile kind object without crashing on string conversion", () => {
    // {toString: null, valueOf: null} throws on String() conversion; the
    // verifier must report RECEIPT_UNKNOWN_KIND instead.
    const result = verifyReceiptJson({ kind: { toString: null, valueOf: null }, txId: "t" });
    assert.equal(result.valid, false);
    assert.equal(result.code, "RECEIPT_UNKNOWN_KIND");
    assert.match(result.message ?? "", /kind must be/);
  });

  it("throws on text that is not JSON at all", () => {
    assert.throws(
      () => verifyReceiptText("not json"),
      (err: unknown) => err instanceof ProofError && err.code === "RECEIPT_MALFORMED",
    );
  });

  it("throws on an empty string", () => {
    assert.throws(
      () => verifyReceiptText(""),
      (err: unknown) => err instanceof ProofError && err.code === "RECEIPT_MALFORMED",
    );
  });

  it("verifies receipt text round-trip via JSON.stringify", () => {
    const result = verifyReceiptText(JSON.stringify(envelope(validCollectReceipt())), collectContext());
    assert.equal(result.valid, true);
  });
});
