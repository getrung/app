/**
 * Rung proof package: public exports.
 *
 * Runbook-as-code for the mainnet proof: dry-run by default, spends
 * nothing, signs nothing, no network access anywhere.
 */
export { ProofError, type ProofErrorCode } from "./errors.ts";
export {
  buildProofPlan,
  buildProofVariants,
  type GuardContract,
  type MathBreakdown,
  type ProofActor,
  type ProofPlan,
  type ProofPlanInput,
  type ProofStep,
  type ProofStepKind,
  type ProofTotals,
  type ProofVariant,
} from "./plan.ts";
export {
  evaluateGuard,
  type GuardCheck,
  type GuardEnvInput,
  type GuardVerdict,
} from "./guard.ts";
export {
  canonicalJson,
  verifyReceiptJson,
  verifyReceiptText,
  type ProofReceipt,
  type ReceiptAction,
  type ReceiptCall,
  type ReceiptContext,
  type ReceiptFund,
  type ReceiptFundedRef,
  type ReceiptInstanceStatus,
  type ReceiptRole,
  type ReceiptVerification,
} from "./receipt.ts";
export {
  buildLadderStatus,
  buildReadiness,
  buildStatusData,
  type LadderStatusAtHeight,
  type ObservedRungStatus,
  type ProofStatusData,
  type ReadinessChecklist,
  type ReadinessInput,
  type ReadinessItem,
} from "./status.ts";
