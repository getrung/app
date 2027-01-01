/**
 * Typed error codes for the Rung ladder engine.
 *
 * All errors thrown by this package carry a stable `code` so later lanes
 * (API server, chain adapter) can surface them without string matching.
 */

/** Base error for the Rung core engine. */
export class RungError extends Error {
  readonly code: RungErrorCode;

  constructor(code: RungErrorCode, message: string) {
    super(message);
    this.name = "RungError";
    this.code = code;
  }
}

/** Discriminated union of every error code this package can emit. */
export type RungErrorCode =
  // validation (ladder parameters / terms)
  | "INVALID_LADDER"
  | "INVALID_ADDRESSES"
  | "INVALID_HEIGHT"
  | "INVALID_COUNT"
  | "INVALID_AMOUNT"
  | "INVALID_PERIOD"
  // per-rung state machine
  | "NOT_FOUND"
  | "NOT_FUNDED"
  | "ALREADY_CLOSED"
  | "WRONG_ACTOR"
  | "OWNER_TOO_EARLY"
  | "HEIR_TOO_EARLY"
  | "INVALID_HEIGHT_STATE"
  // check-in planning
  | "INVALID_COMPLETED_INDEX"
  | "DUPLICATE_COMPLETED_INDEX"
  // fee estimation
  | "INVALID_FEE_PARAMS"
  // instance discovery
  | "INVALID_CANDIDATE";
