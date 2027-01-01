/**
 * Proof plan builder: the mainnet proof runbook as an ordered, checkable
 * step list.
 *
 * A proof run demonstrates the Rung mechanism on mainnet WITHOUT any
 * automation that signs or sends: this builder only computes what a
 * human-approved external signer would execute, what each step should
 * cost (kill-check fee floor), what state change to expect, and what to
 * verify afterwards. Mainnet proof is BLOCKED until the organizer NOID
 * allocation exists and the owner approves the exact source, destination,
 * asset and amount; nothing here may run live before that.
 *
 * Fees come from the shared kill-check floor in packages/core
 * (5,000/tx + 100/input + 700/output + 2,500/net new slot; reference
 * numbers: 10 rungs fund = 37,800 microNOID, one close = 5,800 microNOID).
 * They are ESTIMATES, not quotes.
 *
 * Pure functions only. No network calls. No signing.
 */
import {
  buildTerms,
  validateLadderParams,
  type LadderParams,
  type MicroNoid,
  type RungTerm,
} from "../../core/src/ladder.ts";
import {
  estimateCloseFee,
  estimateFundingTxFee,
  FEE_FLOOR,
} from "../../core/src/fees.ts";
import { ProofError } from "./errors.ts";

/** Which proof shape a plan is for. */
export type ProofVariant = "spike" | "full";

/** The kinds of steps a proof plan contains, in execution order. */
export type ProofStepKind =
  | "fund-ladder"
  | "verify-instances"
  | "owner-collect"
  | "wait-advance"
  | "heir-recover"
  | "export-receipts";

/** Who performs a step (the operator drives; a human approves any signing). */
export type ProofActor = "funder" | "owner" | "heir" | "operator";

/** One ordered step of the proof runbook. */
export interface ProofStep {
  /** 0-based position in the plan. */
  readonly index: number;
  readonly kind: ProofStepKind;
  readonly title: string;
  /** Who would perform it (the human-approved external signer in live mode). */
  readonly actor: ProofActor;
  /**
   * True when the step needs a chain transaction and therefore a
   * human-approved external signer. Read-only steps are false.
   */
  readonly signable: boolean;
  /** Rung indexes this step acts on (empty for ladder-wide steps). */
  readonly targetRungIndexes: readonly number[];
  /** Inclusive lower bound on the height this step may run at, if any. */
  readonly executeAtOrAfterHeight?: number;
  /** Exclusive upper bound: the step must run strictly before this height. */
  readonly executeBeforeHeight?: number;
  /** Expected fee from the kill-check floor, in microNOID (0 = read-only). */
  readonly expectedFeeMicroNoid: MicroNoid;
  /** What should change on chain, in plain language. */
  readonly expectedStateChange: string;
  /** What the operator must check after the step, in plain language. */
  readonly verificationCheck: string;
  /** Conditions/caveats the operator must respect. */
  readonly notes: readonly string[];
}

/** Exact microNOID math for one total, as human-readable lines. */
export interface MathBreakdown {
  /** What the total is. */
  readonly label: string;
  /** Final value in microNOID. */
  readonly valueMicroNoid: MicroNoid;
  /** Additive breakdown, e.g. "5,000 base + 100 input + 11x700 outputs + 10x2,500 slots". */
  readonly lines: readonly string[];
}

/** All money totals of a proof plan, with the exact math shown. */
export interface ProofTotals {
  /** Sum of all rung amounts, in microNOID. */
  readonly ladderTotalMicroNoid: MicroNoid;
  /** Funding tx fee (N rungs in 1 tx: 1 input, N+1 outputs, N slots). */
  readonly fundingFeeMicroNoid: MicroNoid;
  /** Sum of planned close fees (demo owner collect + demo heir recover). */
  readonly closeFeesMicroNoid: MicroNoid;
  /** fundingFeeMicroNoid + closeFeesMicroNoid. */
  readonly totalPlannedFeesMicroNoid: MicroNoid;
  /**
   * Conservative upper bound the funder must hold before starting:
   * ladder total + every planned fee. On mainnet a close draws its fee out
   * of the instance amount, so the true peak need may be lower; this number
   * is what the approval env must match exactly.
   */
  readonly requiredBalanceMicroNoid: MicroNoid;
  /** Exact math for each total, for eyeballing before approval. */
  readonly math: readonly MathBreakdown[];
}

/** The exact env contract a live run must satisfy. */
export interface GuardContract {
  readonly liveFlagVar: "RUNG_PROOF_LIVE";
  readonly approvedAmountVar: "RUNG_PROOF_APPROVED_MICRONOID";
  readonly approvedAddressesVar: "RUNG_PROOF_APPROVED_ADDRESSES";
  /** RUNG_PROOF_APPROVED_MICRONOID must equal this exactly. */
  readonly expectedApprovedMicroNoid: string;
  /** RUNG_PROOF_APPROVED_ADDRESSES must equal this exactly ("owner,heir"). */
  readonly expectedApprovedAddresses: string;
}

/** A complete proof plan for one variant. */
export interface ProofPlan {
  readonly variant: ProofVariant;
  readonly params: {
    readonly owner: string;
    readonly heir: string;
    readonly startHeight: number;
    readonly rungCount: number;
    readonly amountPerRungMicroNoid: MicroNoid;
    readonly silenceBlocks: number;
    readonly periodBlocks: number;
    readonly maxFeeMicroNoid: MicroNoid;
  };
  /** Deterministic terms, one per rung (from packages/core buildTerms). */
  readonly terms: readonly RungTerm[];
  readonly steps: readonly ProofStep[];
  readonly totals: ProofTotals;
  readonly guardContract: GuardContract;
}

/** Owner-provided proof input. Amounts are PER RUNG here. */
export interface ProofPlanInput {
  owner: string;
  heir: string;
  startHeight: number;
  /** Number of rungs (1 for the spike variant, 10 for the full variant). */
  rungCount: number;
  /** Amount locked into each rung, in microNOID. */
  amountPerRungMicroNoid: MicroNoid;
  silenceBlocks: number;
  periodBlocks: number;
  maxFeeMicroNoid: MicroNoid;
}

/** Validate the proof input and derive the core ladder params from it. */
function toLadderParams(input: ProofPlanInput): LadderParams {
  if (input === null || typeof input !== "object") {
    throw new ProofError("INVALID_PROOF_PARAMS", "proof plan input must be an object");
  }
  const perRung = input.amountPerRungMicroNoid;
  if (typeof perRung !== "number" || !Number.isSafeInteger(perRung) || perRung < 1) {
    throw new ProofError(
      "INVALID_PROOF_PARAMS",
      `amountPerRungMicroNoid must be a positive integer, got ${String(perRung)}`,
    );
  }
  const rungCount = input.rungCount;
  if (typeof rungCount !== "number" || !Number.isSafeInteger(rungCount) || rungCount < 1) {
    throw new ProofError(
      "INVALID_PROOF_PARAMS",
      `rungCount must be a positive integer, got ${String(rungCount)}`,
    );
  }
  const params: LadderParams = {
    owner: input.owner,
    heir: input.heir,
    startHeight: input.startHeight,
    rungCount,
    silenceBlocks: input.silenceBlocks,
    periodBlocks: input.periodBlocks,
    totalAmountMicroNoid: perRung * rungCount,
    maxFeeMicroNoid: input.maxFeeMicroNoid,
  };
  // Full core validation (addresses, bounds, dust floor, divisibility).
  validateLadderParams(params);
  return params;
}

/** Exact math lines for the funding tx fee. */
function fundingFeeMath(rungCount: number, fee: MicroNoid): MathBreakdown {
  const outputs = rungCount + 1;
  return {
    label: "funding tx fee (1 tx, 1 input, N rungs + change)",
    valueMicroNoid: fee,
    lines: [
      `${FEE_FLOOR.basePerTx.toLocaleString("en-US")} base per tx`,
      `+ ${FEE_FLOOR.perInput} x 1 input = ${FEE_FLOOR.perInput}`,
      `+ ${FEE_FLOOR.perOutput} x ${outputs} outputs (${rungCount} rungs + 1 change) = ${FEE_FLOOR.perOutput * outputs}`,
      `+ ${FEE_FLOOR.perNetNewSlot} x ${rungCount} net new slots = ${FEE_FLOOR.perNetNewSlot * rungCount}`,
      `= ${fee.toLocaleString("en-US")} microNOID`,
    ],
  };
}

/**
 * Build the proof plan for one variant. `variant` fixes the rung count
 * (spike = 1, full = 10) and overrides input.rungCount accordingly, so a
 * plan can never disagree with its variant label.
 */
export function buildProofPlan(
  input: ProofPlanInput,
  variant: ProofVariant,
): ProofPlan {
  if (variant !== "spike" && variant !== "full") {
    throw new ProofError("INVALID_PROOF_PARAMS", `unknown proof variant ${String(variant)}`);
  }
  const rungCount = variant === "spike" ? 1 : 10;
  const params = toLadderParams({ ...input, rungCount });
  const terms = buildTerms(params);
  const ladderTotal = params.totalAmountMicroNoid;
  const fundingFee = estimateFundingTxFee(rungCount);
  const closeFee = estimateCloseFee();

  // The owner proves a live check-in by collecting the EARLIEST-expiring
  // rung (index 0) strictly before its expiry. The heir proves recovery on
  // the LAST-expiring rung (index rungCount-1) at/after its expiry, so the
  // two demos never touch the same rung when rungCount >= 2.
  const collectIndex = 0;
  const recoverIndex = rungCount - 1;
  const collectDeadline = terms[collectIndex]!.expiryHeight;
  const recoverFrom = terms[recoverIndex]!.expiryHeight;

  const steps: ProofStep[] = [];
  const push = (step: Omit<ProofStep, "index">): void => {
    steps.push({ index: steps.length, ...step });
  };

  push({
    kind: "fund-ladder",
    title: `Fund ${rungCount} ladder rung${rungCount === 1 ? "" : "s"} in one tx`,
    actor: "funder",
    signable: true,
    targetRungIndexes: terms.map((t) => t.index),
    executeAtOrAfterHeight: params.startHeight,
    executeBeforeHeight: collectDeadline,
    expectedFeeMicroNoid: fundingFee,
    expectedStateChange:
      `${rungCount} refundable_payment instance${rungCount === 1 ? "" : "s"} funded ` +
      `(payer = heir, payee = owner, ${ladderTotal.toLocaleString("en-US")} microNOID total)`,
    verificationCheck:
      `exactly ${rungCount} instance${rungCount === 1 ? "" : "s"} exist from the opening; each matches ` +
      "the expected terms (parties, expiry height, fee cap, amount); no dust/lookalike instances are mistaken for rungs",
    notes: [
      "one tx: 1 input, N rung outputs + 1 change output",
      "the funding tx is the only place the whole ladder amount moves at once",
    ],
  });

  push({
    kind: "verify-instances",
    title: "Verify every funded instance against the expected terms",
    actor: "operator",
    signable: false,
    targetRungIndexes: terms.map((t) => t.index),
    expectedFeeMicroNoid: 0,
    expectedStateChange: "none (read-only)",
    verificationCheck:
      "for every rung: payer = heir, payee = owner, expiryHeight = start + silence + k*period, " +
      "amount = per-rung amount, fee cap = planned cap; dust/griefing lookalikes filtered out",
    notes: [
      "read-only; skip nothing — a wrong party or amount means STOP before any close",
    ],
  });

  const ownerCollectNotes = [
    "whole-instance close, no partial collection",
    "executing at/after this rung's expiry forfeits the rung to the heir (first-close-wins at the boundary)",
  ];
  if (rungCount === 1) {
    ownerCollectNotes.push(
      "spike: this close and the heir-recover step target the SAME single rung — " +
        "at most one of the two can execute (first-close-wins). Run the spike twice " +
        "(once per direction) or use the full variant for both proofs",
    );
  }
  push({
    kind: "owner-collect",
    title: `Owner (payee) collects rung ${collectIndex} — the "I'm alive" check-in proof`,
    actor: "owner",
    signable: true,
    targetRungIndexes: [collectIndex],
    executeAtOrAfterHeight: params.startHeight,
    executeBeforeHeight: collectDeadline,
    expectedFeeMicroNoid: closeFee,
    expectedStateChange:
      `rung ${collectIndex}: funded -> closed-by-owner; owner receives amount - close fee`,
    verificationCheck:
      `instance status = closed-by-owner; receipt fee = ${closeFee} microNOID; ` +
      "transferred = amount - fee; closing height < expiry height",
    notes: ownerCollectNotes,
  });

  push({
    kind: "wait-advance",
    title: `Wait for the chain to reach height ${recoverFrom} (rung ${recoverIndex} expiry)`,
    actor: "operator",
    signable: false,
    targetRungIndexes: [recoverIndex],
    executeAtOrAfterHeight: params.startHeight,
    expectedFeeMicroNoid: 0,
    expectedStateChange: "none (chain height advances on its own)",
    verificationCheck: `current height >= ${recoverFrom} before any heir recovery call`,
    notes: [
      "no upper bound: heir recovery stays legal at any height at/after expiry, so the plan remains valid if the exact expiry block is missed",
      "an already-expired rung cannot be stopped by the owner; do not collect past expiry",
      "at the exact expiry boundary the first closing call in the block wins the race — recovering promptly minimizes the window where a third party could close first",
    ],
  });

  push({
    kind: "heir-recover",
    title: `Heir (payer) recovers rung ${recoverIndex} at/after expiry`,
    actor: "heir",
    signable: true,
    targetRungIndexes: [recoverIndex],
    executeAtOrAfterHeight: recoverFrom,
    expectedFeeMicroNoid: closeFee,
    expectedStateChange:
      `rung ${recoverIndex}: funded -> closed-by-heir; heir receives amount - close fee`,
    verificationCheck:
      `instance status = closed-by-heir; receipt fee = ${closeFee} microNOID; ` +
      "transferred = amount - fee; closing height >= expiry height",
    notes: [
      "illegal strictly before expiry (that is the whole point of the mechanism)",
      "the heir's receiving wallet must be active at close",
    ],
  });

  push({
    kind: "export-receipts",
    title: "Export every receipt and verify them with the receipt verifier",
    actor: "operator",
    signable: false,
    targetRungIndexes: [],
    expectedFeeMicroNoid: 0,
    expectedStateChange: "none (read-only)",
    verificationCheck:
      "every exported receipt verifies: envelope integrity, expected fee, role/action " +
      "consistency, actor identity, height legality, resulting status",
    notes: [
      "receipts are the only durable proof artifact; keep them with the run report",
    ],
  });

  const closeCount = 2;
  const closeFees = closeCount * closeFee;
  const totalPlannedFees = fundingFee + closeFees;
  const requiredBalance = ladderTotal + totalPlannedFees;

  const totals: ProofTotals = {
    ladderTotalMicroNoid: ladderTotal,
    fundingFeeMicroNoid: fundingFee,
    closeFeesMicroNoid: closeFees,
    totalPlannedFeesMicroNoid: totalPlannedFees,
    requiredBalanceMicroNoid: requiredBalance,
    math: [
      fundingFeeMath(rungCount, fundingFee),
      {
        label: `close fees (${closeCount} demo closes x fixed close fee)`,
        valueMicroNoid: closeFees,
        lines: [
          `${closeFee} per close (1 input, 1 output, 0 net new slots)`,
          `x ${closeCount} closes (owner collect + heir recover)`,
          `= ${closeFees.toLocaleString("en-US")} microNOID`,
        ],
      },
      {
        label: "required funder balance (conservative upper bound)",
        valueMicroNoid: requiredBalance,
        lines: [
          `ladder total ${ladderTotal.toLocaleString("en-US")}`,
          `+ funding fee ${fundingFee.toLocaleString("en-US")}`,
          `+ close fees ${closeFees.toLocaleString("en-US")}`,
          `= ${requiredBalance.toLocaleString("en-US")} microNOID`,
        ],
      },
    ],
  };

  const guardContract: GuardContract = {
    liveFlagVar: "RUNG_PROOF_LIVE",
    approvedAmountVar: "RUNG_PROOF_APPROVED_MICRONOID",
    approvedAddressesVar: "RUNG_PROOF_APPROVED_ADDRESSES",
    expectedApprovedMicroNoid: String(requiredBalance),
    expectedApprovedAddresses: `${params.owner},${params.heir}`,
  };

  return {
    variant,
    params: {
      owner: params.owner,
      heir: params.heir,
      startHeight: params.startHeight,
      rungCount,
      amountPerRungMicroNoid: input.amountPerRungMicroNoid,
      silenceBlocks: params.silenceBlocks,
      periodBlocks: params.periodBlocks,
      maxFeeMicroNoid: params.maxFeeMicroNoid,
    },
    terms,
    steps,
    totals,
    guardContract,
  };
}

/** Build both standard variants (spike = 1 rung, full = 10 rungs). */
export function buildProofVariants(
  input: ProofPlanInput,
): { spike: ProofPlan; full: ProofPlan } {
  return {
    spike: buildProofPlan(input, "spike"),
    full: buildProofPlan(input, "full"),
  };
}
