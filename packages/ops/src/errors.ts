/**
 * Typed error codes for the Rung ops package.
 *
 * Every error thrown here carries a stable `code` so callers (and later
 * lanes) can branch without string matching. Codes are grouped:
 *  - INVALID_OPS_*: bad arguments to a builder/loader (fail closed).
 *  - AUDIT_*: audit log integrity failures.
 *
 * Fail-closed rule: configuration validation and audit-chain verification
 * throw or report a typed failure; they never fall back to permissive
 * defaults.
 */

/** Base error for the Rung ops package. */
export class OpsError extends Error {
  readonly code: OpsErrorCode;

  constructor(code: OpsErrorCode, message: string) {
    super(message);
    this.name = "OpsError";
    this.code = code;
  }
}

/** Discriminated union of every error code this package can emit. */
export type OpsErrorCode =
  // config loader
  | "INVALID_OPS_CONFIG"
  | "CONFIG_MISSING_REQUIRED"
  | "CONFIG_BAD_VALUE"
  | "CONFIG_UNKNOWN_KEY"
  // audit log writer / verifier
  | "AUDIT_BAD_ENTRY"
  | "AUDIT_CHAIN_BROKEN"
  // metrics registry
  | "INVALID_METRIC"
  // health/readiness
  | "INVALID_HEALTH_INPUT"
  // header/CORS policy builders
  | "INVALID_POLICY_INPUT";
