/**
 * Typed error codes for the Rung chain adapter.
 *
 * The adapter throws {@link ChainError} with a stable `code` so callers (and
 * later lanes) can branch on failures without string matching. The code set
 * is fixed by the lane brief: NOT_CONNECTED, WRONG_ACTOR, TOO_EARLY,
 * TOO_LATE, ALREADY_CLOSED, INACTIVE_WALLET, UNKNOWN_INSTANCE, VALIDATION —
 * extended by the RPC lane with SPEND_DISABLED, RPC_ERROR, RPC_TIMEOUT,
 * RPC_MALFORMED and NOT_ALLOWED (loopback policy).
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
  | "VALIDATION"
  /**
   * A signing/spending action was attempted without the explicit
   * spend-enable flag and per-action amount confirmation, or the
   * confirmation amount did not match. Spending fails closed.
   */
  | "SPEND_DISABLED"
  /** The node returned a JSON-RPC error object. */
  | "RPC_ERROR"
  /** The RPC request timed out or the connection failed before a response. */
  | "RPC_TIMEOUT"
  /** The node's response was not a valid JSON-RPC 2.0 result envelope. */
  | "RPC_MALFORMED"
  /** The requested RPC endpoint is not permitted by the network policy. */
  | "NOT_ALLOWED";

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
