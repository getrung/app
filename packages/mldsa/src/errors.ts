/**
 * Typed errors for the ML-DSA check-in authorization package.
 *
 * Distinct codes let the API layer map failures precisely:
 *  - MALFORMED: caller bug (bad key encoding, bad signature shape) — a
 *    client error, never a crypto result;
 *  - VERIFY_FAILED: well-formed but invalid signature (tampered payload,
 *    wrong key, forged/classical signature) — an authorization failure.
 */
export type MldsaErrorCode = "MALFORMED" | "VERIFY_FAILED";

export class MldsaError extends Error {
  readonly code: MldsaErrorCode;

  constructor(code: MldsaErrorCode, message: string) {
    super(message);
    this.name = "MldsaError";
    this.code = code;
  }
}
