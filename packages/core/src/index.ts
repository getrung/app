/**
 * Rung core engine: public exports.
 *
 * Pure, zero-dependency engine for ladders of `refundable_payment` rungs.
 * No chain calls here; chain integration lives in later lanes.
 */
export {
  RungError,
  type RungErrorCode,
} from "./errors.ts";
export {
  MAX_PERIOD_BLOCKS,
  MAX_SILENCE_BLOCKS,
  MAX_TOTAL_AMOUNT_MICRONOID,
  MIN_FEE_CAP_MICRONOID,
  MIN_RUNG_AMOUNT_MICRONOID,
  NOMINAL_BLOCKS_PER_DAY,
  buildTerms,
  validateLadderParams,
  type Address,
  type LadderParams,
  type MicroNoid,
  type RungTerm,
} from "./ladder.ts";
export {
  Ladder,
  allowedClose,
  closeRung,
  guardClose,
  type Actor,
  type CloseKind,
  type LadderStatusSummary,
  type RungState,
  type RungStatus,
} from "./state.ts";
export {
  freshLadderParams,
  planCheckIn,
  remainingCheckInActions,
  type CheckInAction,
  type CheckInActionKind,
  type CheckInPlan,
} from "./checkin.ts";
export {
  FEE_FLOOR,
  estimateCheckInFee,
  estimateCloseFee,
  estimateFundingTxFee,
} from "./fees.ts";
export {
  discoverInstances,
  type CandidateInstance,
  type DiscoveryMatch,
  type DiscoveryRejection,
  type DiscoveryRejectionReason,
  type DiscoveryResult,
} from "./discovery.ts";
