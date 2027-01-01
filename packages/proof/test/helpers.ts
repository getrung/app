/** Shared test fixtures for the proof package tests. */
import type { ProofPlanInput } from "../src/plan.ts";
import { buildProofPlan, type ProofPlan } from "../src/plan.ts";
import type { ReceiptCall, ReceiptContext } from "../src/receipt.ts";

/** Demo proof input: 10 rungs x 1,000,000 microNOID, 1-day silence/period. */
export const DEMO_INPUT: ProofPlanInput = {
  owner: "DEMO_OWNER_ADDRESS",
  heir: "DEMO_HEIR_ADDRESS",
  startHeight: 1_000_000,
  rungCount: 10,
  amountPerRungMicroNoid: 1_000_000,
  silenceBlocks: 2_880,
  periodBlocks: 2_880,
  maxFeeMicroNoid: 10_000,
};

export function fullPlan(): ProofPlan {
  return buildProofPlan(DEMO_INPUT, "full");
}

export function spikePlan(): ProofPlan {
  return buildProofPlan(DEMO_INPUT, "spike");
}

/** A valid owner-collect (call) receipt matching the lane-3 adapter shape. */
export function validCollectReceipt(overrides: Partial<ReceiptCall> = {}): ReceiptCall {
  return {
    kind: "call",
    txId: "tx-collect-1",
    height: 1_000_100,
    actor: "DEMO_OWNER_ADDRESS",
    instanceId: "inst-1",
    objectId: "obj-1",
    role: "owner",
    action: "collect",
    feeMicroNoid: 5_800,
    transferredMicroNoid: 994_200,
    instanceStatusAfter: "closed-by-owner",
    actorBalanceAfter: 2_000_000,
    ...overrides,
  };
}

/** Context matching the valid collect receipt. */
export function collectContext(): ReceiptContext {
  return {
    expectedOwner: "DEMO_OWNER_ADDRESS",
    expectedHeir: "DEMO_HEIR_ADDRESS",
    expiryHeight: 1_002_880,
    amountMicroNoid: 1_000_000,
    expectedInstanceId: "inst-1",
  };
}
