/**
 * Typed error codes for the Rung proof package.
 *
 * Every error thrown here carries a stable `code` so callers (and later
 * lanes) can branch without string matching. Codes are grouped:
 *  - GUARD_*: the spend guard refused a live run (dry-run is the default).
 *  - RECEIPT_*: the receipt verifier rejected a receipt.
 *  - INVALID_PROOF_*: bad arguments to the plan/status builders.
 *
 * There is NO code path in this package that signs, sends, or broadcasts
 * anything. Guard refusals are the safety net, not the only line: the
 * package simply has no transport and no signer at all.
 */

/** Base error for the Rung proof package. */
export class ProofError extends Error {
  readonly code: ProofErrorCode;

  constructor(code: ProofErrorCode, message: string) {
    super(message);
    this.name = "ProofError";
    this.code = code;
  }
}

/** Discriminated union of every error code this package can emit. */
export type ProofErrorCode =
  // spend guard refusals
  | "GUARD_LIVE_FLAG_MISSING"
  | "GUARD_LIVE_FLAG_INVALID"
  | "GUARD_AMOUNT_MISMATCH"
  | "GUARD_ADDRESS_MISMATCH"
  | "INVALID_GUARD_INPUT"
  // receipt verification
  | "RECEIPT_BAD_ENVELOPE"
  | "RECEIPT_INTEGRITY_FAILED"
  | "RECEIPT_UNKNOWN_KIND"
  | "RECEIPT_MALFORMED"
  | "RECEIPT_FEE_MISMATCH"
  | "RECEIPT_ROLE_ACTION_MISMATCH"
  | "RECEIPT_ACTOR_MISMATCH"
  | "RECEIPT_HEIGHT_ILLEGAL"
  | "RECEIPT_STATUS_MISMATCH"
  | "RECEIPT_AMOUNT_MISMATCH"
  | "RECEIPT_CONTEXT_MISMATCH"
  | "INVALID_RECEIPT_CONTEXT"
  // plan / status builder arguments
  | "INVALID_PROOF_PARAMS"
  | "INVALID_PROOF_STATUS"
  | "INVALID_READINESS";
