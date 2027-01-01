/**
 * Typed error codes for the Rung auth package.
 *
 * Every failure throws {@link AuthError} with a stable `code` so the API
 * layer (and later lanes) can map failures to HTTP statuses without string
 * matching. Nothing in an error message may ever include a plaintext secret.
 */

/** Every error code this package emits. */
export type AuthErrorCode =
  /** Malformed arguments, wrong shapes, bad TTLs, unknown fields. */
  | "VALIDATION"
  /** The key id, session id, or challenge id does not exist. */
  | "NOT_FOUND"
  /** The credential was revoked by an operator. */
  | "REVOKED"
  /** The credential existed but is past its expiry time. */
  | "EXPIRED"
  /** The credential is not usable yet, or replayed / already consumed. */
  | "ALREADY_USED"
  /** A verification value did not match (key, signature, session token). */
  | "AUTH_FAILED"
  /** Scope or role does not permit the attempted operation. */
  | "FORBIDDEN"
  /** Token-bucket quota exhausted for this key or IP. */
  | "RATE_LIMITED";

/** Base error for the Rung auth package. */
export class AuthError extends Error {
  readonly code: AuthErrorCode;

  constructor(code: AuthErrorCode, message: string) {
    super(message);
    this.name = "AuthError";
    this.code = code;
  }
}

/** Helper: throw an AuthError with the given code. */
export function throwAuthError(code: AuthErrorCode, message: string): never {
  throw new AuthError(code, message);
}
