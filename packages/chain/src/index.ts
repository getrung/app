/**
 * Rung chain adapter: public exports.
 *
 * Kill-check adapter shapes plus a deterministic in-memory
 * refundable_payment simulator. No real network connection exists; the real
 * adapter is a fail-closed stub pending NOID allocation + SDK access.
 */
export {
  CLOSE_FEE_MICRONOID,
  FEE_FLOOR,
  MIN_FEE_CAP_MICRONOID,
  estimateCloseFee,
  estimateFundingFee,
  instanceMatchesTerms,
  validateTerms,
  type Address,
  type CallPreview,
  type CallReceipt,
  type ChainAdapter,
  type CloseAction,
  type FundReceipt,
  type FundReceiptInput,
  type FundedInstanceRef,
  type InstanceRole,
  type InstanceStatus,
  type MicroNoid,
  type ObjectInstance,
  type Receipt,
  type RefundablePaymentTerms,
} from "./adapter.ts";
export { ChainError, type ChainErrorCode } from "./errors.ts";
export { ChainSimulator, type SimulatorOptions } from "./simulator.ts";
export { RealChainAdapter } from "./real-adapter.ts";
