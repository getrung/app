/**
 * Typed error codes for the Rung chain adapter.
 *
 * The adapter throws {@link ChainError} with a stable `code` so callers (and
 * later lanes) can branch on failures without string matching. The code set
 * is fixed by the lane brief: NOT_CONNECTED, WRONG_ACTOR, TOO_EARLY,
 * TOO_LATE, ALREADY_CLOSED, INACTIVE_WALLET, UNKNOWN_INSTANCE, VALIDATION.
 */

/** Every error code this package emits. */
export type ChainErrorCode =
  /** Real network adapter used before integration exists (fails closed). */
  | "NOT_CONNECTED"
  /** Caller is neither the payee (owner) nor the payer (heir) of the instance. */
  | "WRONG_ACTOR"
  /** Payer (heir) tried to recover strictly before the expiry height. */
  | "TOO_EARLY"
  /** Payee (owner) tried to collect at or after the expiry height. */
  | "TOO_LATE"
  /** The instance is already closed; closed is terminal. */
  | "ALREADY_CLOSED"
  /** The wallet that must receive (and therefore sign) the close is inactive. */
  | "INACTIVE_WALLET"
  /** No instance or object with the given id exists. */
  | "UNKNOWN_INSTANCE"
  /** Invalid arguments, malformed terms, insufficient balance, bad receipt. */
  | "VALIDATION";

/** Base error for the Rung chain adapter. */
export class ChainError extends Error {
  readonly code: ChainErrorCode;

  constructor(code: ChainErrorCode, message: string) {
    super(message);
    this.name = "ChainError";
    this.code = code;
  }
}

/** Helper: throw a ChainError with the given code. */
export function throwChainError(code: ChainErrorCode, message: string): never {
  throw new ChainError(code, message);
}
