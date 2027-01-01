/** Plan builder tests: exact microNOID math for spike and full variants. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEMO_INPUT, fullPlan, spikePlan } from "./helpers.ts";
import { buildProofPlan, buildProofVariants } from "../src/plan.ts";
import { buildTerms } from "../../core/src/ladder.ts";
import { estimateCloseFee, estimateFundingTxFee } from "../../core/src/fees.ts";
import { ProofError } from "../src/errors.ts";

describe("proof plan (full variant, 10 rungs)", () => {
  const plan = fullPlan();

  it("has 10 rungs with deterministic expiry heights", () => {
    assert.equal(plan.terms.length, 10);
    const base = DEMO_INPUT.startHeight + DEMO_INPUT.silenceBlocks;
    plan.terms.forEach((term, k) => {
      assert.equal(term.index, k);
      assert.equal(term.expiryHeight, base + k * DEMO_INPUT.periodBlocks);
      assert.equal(term.payer, DEMO_INPUT.heir);
      assert.equal(term.payee, DEMO_INPUT.owner);
      assert.equal(term.amountMicroNoid, 1_000_000);
    });
  });

  it("terms match packages/core buildTerms exactly", () => {
    const coreTerms = buildTerms({
      owner: DEMO_INPUT.owner,
      heir: DEMO_INPUT.heir,
      startHeight: DEMO_INPUT.startHeight,
      rungCount: 10,
      silenceBlocks: DEMO_INPUT.silenceBlocks,
      periodBlocks: DEMO_INPUT.periodBlocks,
      totalAmountMicroNoid: DEMO_INPUT.amountPerRungMicroNoid * 10,
      maxFeeMicroNoid: DEMO_INPUT.maxFeeMicroNoid,
    });
    assert.deepEqual(plan.terms, coreTerms);
  });

  it("funding fee matches the kill-check number 37,800", () => {
    assert.equal(plan.totals.fundingFeeMicroNoid, 37_800);
    assert.equal(estimateFundingTxFee(10), 37_800);
  });

  it("each close step costs exactly 5,800", () => {
    assert.equal(estimateCloseFee(), 5_800);
    const closeSteps = plan.steps.filter((s) => s.signable && s.kind !== "fund-ladder");
    assert.equal(closeSteps.length, 2);
    for (const step of closeSteps) {
      assert.equal(step.expectedFeeMicroNoid, 5_800);
    }
  });

  it("totals are exact: ladder total + funding fee + 2 close fees", () => {
    const t = plan.totals;
    assert.equal(t.ladderTotalMicroNoid, 10_000_000);
    assert.equal(t.fundingFeeMicroNoid, 37_800);
    assert.equal(t.closeFeesMicroNoid, 11_600);
    assert.equal(t.totalPlannedFeesMicroNoid, 49_400);
    assert.equal(t.requiredBalanceMicroNoid, 10_049_400);
  });

  it("shows the exact math breakdown", () => {
    const lines = plan.totals.math.flatMap((m) => m.lines);
    assert.ok(lines.some((l) => l.includes("37,800")));
    assert.ok(lines.some((l) => l.includes("10,049,400")));
    assert.equal(plan.totals.math.length, 3);
  });

  it("has the six runbook steps in order", () => {
    assert.deepEqual(
      plan.steps.map((s) => s.kind),
      [
        "fund-ladder",
        "verify-instances",
        "owner-collect",
        "wait-advance",
        "heir-recover",
        "export-receipts",
      ],
    );
    assert.equal(plan.steps[0]!.signable, true);
    assert.equal(plan.steps[1]!.signable, false);
    assert.equal(plan.steps[5]!.signable, false);
  });

  it("owner collects rung 0 strictly before its expiry; heir recovers the last rung at/after expiry", () => {
    const collect = plan.steps.find((s) => s.kind === "owner-collect")!;
    const recover = plan.steps.find((s) => s.kind === "heir-recover")!;
    assert.deepEqual(collect.targetRungIndexes, [0]);
    assert.equal(collect.executeBeforeHeight, plan.terms[0]!.expiryHeight);
    assert.deepEqual(recover.targetRungIndexes, [9]);
    assert.equal(recover.executeAtOrAfterHeight, plan.terms[9]!.expiryHeight);
    assert.ok(plan.terms[0]!.expiryHeight < plan.terms[9]!.expiryHeight);
  });

  it("wait step has no upper height bound so the plan stays valid past the expiry block", () => {
    const wait = plan.steps.find((s) => s.kind === "wait-advance")!;
    assert.equal(wait.executeAtOrAfterHeight, DEMO_INPUT.startHeight);
    assert.equal(wait.executeBeforeHeight, undefined);
    assert.ok(wait.notes.some((n) => n.includes("no upper bound")));
  });

  it("exposes the exact guard contract", () => {
    assert.equal(plan.guardContract.liveFlagVar, "RUNG_PROOF_LIVE");
    assert.equal(plan.guardContract.approvedAmountVar, "RUNG_PROOF_APPROVED_MICRONOID");
    assert.equal(plan.guardContract.approvedAddressesVar, "RUNG_PROOF_APPROVED_ADDRESSES");
    assert.equal(plan.guardContract.expectedApprovedMicroNoid, "10049400");
    assert.equal(
      plan.guardContract.expectedApprovedAddresses,
      "DEMO_OWNER_ADDRESS,DEMO_HEIR_ADDRESS",
    );
  });
});

describe("proof plan (spike variant, 1 rung)", () => {
  const plan = spikePlan();

  it("has exactly 1 rung and matching totals", () => {
    assert.equal(plan.terms.length, 1);
    assert.equal(plan.variant, "spike");
    assert.equal(plan.totals.ladderTotalMicroNoid, 1_000_000);
    assert.equal(plan.totals.fundingFeeMicroNoid, estimateFundingTxFee(1));
  });

  it("spike funding fee is exactly 9,000 microNOID", () => {
    // 5,000 + 100 + 2x700 outputs + 1x2,500 slots
    assert.equal(plan.totals.fundingFeeMicroNoid, 9_000);
  });

  it("spike required balance is exact: 1,000,000 + 9,000 + 11,600", () => {
    assert.equal(plan.totals.totalPlannedFeesMicroNoid, 20_600);
    assert.equal(plan.totals.requiredBalanceMicroNoid, 1_020_600);
  });

  it("warns that owner collect and heir recover target the same single rung", () => {
    const collect = plan.steps.find((s) => s.kind === "owner-collect")!;
    const recover = plan.steps.find((s) => s.kind === "heir-recover")!;
    assert.deepEqual(collect.targetRungIndexes, [0]);
    assert.deepEqual(recover.targetRungIndexes, [0]);
    assert.ok(collect.notes.some((n) => n.includes("SAME single rung")));
  });
});

describe("plan builder validation", () => {
  it("rejects a fee cap below the estimated close fee (core floor is the close fee)", () => {
    // A cap of 1 would make both demo closes unspendable: the core
    // validator (whose MIN_FEE_CAP_MICRONOID is the close fee) must refuse
    // the plan before any step exists.
    assert.throws(
      () => buildProofPlan({ ...DEMO_INPUT, maxFeeMicroNoid: 1 }, "full"),
      (err: unknown) =>
        typeof err === "object" && err !== null && (err as { code?: string }).code === "INVALID_AMOUNT",
    );
  });

  it("rejects a variant label that is not spike/full", () => {
    assert.throws(
      () => buildProofPlan(DEMO_INPUT, "mega" as never),
      (err: unknown) => err instanceof ProofError && err.code === "INVALID_PROOF_PARAMS",
    );
  });

  it("rejects a per-rung amount that would push totals past the safe-integer range", () => {
    // MAX_SAFE_INTEGER per rung exceeds the core ladder cap, so totals can
    // never silently overflow into an inexact approval string.
    assert.throws(
      () =>
        buildProofPlan(
          { ...DEMO_INPUT, amountPerRungMicroNoid: Number.MAX_SAFE_INTEGER },
          "spike",
        ),
      (err: unknown) =>
        typeof err === "object" && err !== null && (err as { code?: string }).code === "INVALID_AMOUNT",
    );
  });

  it("rejects non-integer per-rung amounts", () => {
    assert.throws(
      () =>
        buildProofPlan(
          { ...DEMO_INPUT, amountPerRungMicroNoid: 1.5 },
          "full",
        ),
      (err: unknown) => err instanceof ProofError && err.code === "INVALID_PROOF_PARAMS",
    );
  });

  it("propagates core validation failures with core error codes", () => {
    assert.throws(
      () => buildProofPlan({ ...DEMO_INPUT, owner: DEMO_INPUT.heir }, "full"),
      (err: unknown) =>
        typeof err === "object" && err !== null && (err as { code?: string }).code === "INVALID_ADDRESSES",
    );
  });

  it("buildProofVariants returns both variants from one input", () => {
    const { spike, full } = buildProofVariants(DEMO_INPUT);
    assert.equal(spike.variant, "spike");
    assert.equal(full.variant, "full");
    assert.equal(spike.totals.ladderTotalMicroNoid * 10, full.totals.ladderTotalMicroNoid);
  });
});
