/**
 * Spend guard for the mainnet proof run.
 *
 * A proof run REFUSES to proceed to live mode unless ALL of:
 *   - env RUNG_PROOF_LIVE is exactly "1";
 *   - env RUNG_PROOF_APPROVED_MICRONOID exactly equals the plan's required
 *     balance (ladder total + every planned fee, in microNOID);
 *   - env RUNG_PROOF_APPROVED_ADDRESSES exactly equals "owner,heir" for the
 *     plan's owner and heir addresses (no spaces, comma-separated).
 *
 * The default is dry-run: with no env at all the guard reports a refusal
 * for live mode and the run stays a dry-run that only prints steps.
 *
 * There is NO code path in this package — guard included — that signs or
 * sends anything. Live mode, once allowed, still only PRINTS the ordered
 * steps a human-approved external signer would execute, plus the receipt
 * checks to run afterwards. The signing wallet is a human decision, outside
 * this package, every time.
 *
 * Mainnet proof is BLOCKED until the organizer NOID allocation exists and
 * the owner approves the exact source, destination, asset and amount.
 */
import type { ProofPlan } from "./plan.ts";
import { ProofError } from "./errors.ts";

/** The env vars the guard reads (passed in as plain values; nothing fetched). */
export interface GuardEnvInput {
  /** Raw value of RUNG_PROOF_LIVE (undefined = unset). */
  readonly rungProofLive?: string;
  /** Raw value of RUNG_PROOF_APPROVED_MICRONOID (undefined = unset). */
  readonly approvedMicroNoid?: string;
  /** Raw value of RUNG_PROOF_APPROVED_ADDRESSES (undefined = unset). */
  readonly approvedAddresses?: string;
  /**
   * Whether a live run was requested at all. The CLI sets this only for the
   * explicit live subcommand; the default dry-run command passes false.
   */
  readonly liveRequested: boolean;
}

/** One guard condition and how the provided env fared. */
export interface GuardCheck {
  readonly check: "live-flag" | "approved-amount" | "approved-addresses";
  readonly envVar: string;
  readonly passed: boolean;
  /** What the condition requires, verbatim. */
  readonly expected: string;
  /** What was provided, verbatim ("<unset>" when absent). */
  readonly actual: string;
  /** Typed refusal code when failed; null when passed. */
  readonly failureCode:
    | "GUARD_LIVE_FLAG_MISSING"
    | "GUARD_LIVE_FLAG_INVALID"
    | "GUARD_AMOUNT_MISMATCH"
    | "GUARD_ADDRESS_MISMATCH"
    | null;
}

/** The guard's verdict for one run. */
export interface GuardVerdict {
  /** Whether a live run was requested (live subcommand or RUNG_PROOF_LIVE=1). */
  readonly liveRequested: boolean;
  /** "live" only when live was requested AND every check passed. */
  readonly mode: "dry-run" | "live";
  /** True only in live mode. Dry-run is always "allowed" to print steps. */
  readonly liveAllowed: boolean;
  /** Every condition with its outcome, in fixed order. */
  readonly checks: readonly GuardCheck[];
  /** Failed checks in fixed order (empty when everything passed). */
  readonly failedChecks: readonly GuardCheck[];
  /**
   * What live mode output would be. There is no signer and no transport in
   * this package: even an approved live run only prints steps.
   */
  readonly liveOutputKind: "steps-for-human-approved-external-signer" | null;
  /** Summary sentence for the report. */
  readonly summary: string;
}

const UNSET = "<unset>";

function checkOf(
  check: GuardCheck["check"],
  envVar: string,
  passed: boolean,
  expected: string,
  actual: string,
  failureCode: GuardCheck["failureCode"],
): GuardCheck {
  return { check, envVar, passed, expected, actual, failureCode };
}

/**
 * Evaluate the guard for a plan against the provided env values.
 * Throws only on malformed input (a non-plan); every env mismatch is a
 * reported check failure, never an exception.
 */
export function evaluateGuard(
  env: GuardEnvInput,
  plan: ProofPlan,
): GuardVerdict {
  if (env === null || typeof env !== "object") {
    throw new ProofError("INVALID_GUARD_INPUT", "guard env input must be an object");
  }
  if (plan === null || typeof plan !== "object" || plan.totals === undefined) {
    throw new ProofError("INVALID_GUARD_INPUT", "guard needs a proof plan");
  }
  const contract = (plan as ProofPlan).guardContract;
  if (
    contract === undefined ||
    contract === null ||
    typeof contract !== "object" ||
    typeof contract.expectedApprovedMicroNoid !== "string" ||
    typeof contract.expectedApprovedAddresses !== "string" ||
    typeof contract.liveFlagVar !== "string" ||
    typeof contract.approvedAmountVar !== "string" ||
    typeof contract.approvedAddressesVar !== "string"
  ) {
    throw new ProofError(
      "INVALID_GUARD_INPUT",
      "guard needs a proof plan with a complete guardContract (expectedApprovedMicroNoid, expectedApprovedAddresses and the env var names)",
    );
  }

  const expectedAmount = contract.expectedApprovedMicroNoid;
  const expectedAddresses = contract.expectedApprovedAddresses;
  const liveRaw = env.rungProofLive;
  const amountRaw = env.approvedMicroNoid;
  const addressesRaw = env.approvedAddresses;

  const liveFlagSet = liveRaw !== undefined && liveRaw !== "";
  const checks: GuardCheck[] = [];

  // Condition 1: RUNG_PROOF_LIVE exactly "1". A live run request without
  // the flag fails; a flag set to anything other than "1" also fails
  // (louder and safer than silently falling back to a dry-run).
  if (liveRaw !== "1") {
    checks.push(
      checkOf(
        "live-flag",
        contract.liveFlagVar,
        false,
        'exactly "1" for a live run (default is dry-run)',
        liveFlagSet ? (liveRaw as string) : UNSET,
        liveFlagSet ? "GUARD_LIVE_FLAG_INVALID" : "GUARD_LIVE_FLAG_MISSING",
      ),
    );
  } else {
    checks.push(
      checkOf(
        "live-flag",
        contract.liveFlagVar,
        true,
        'exactly "1" for a live run (default is dry-run)',
        liveRaw as string,
        null,
      ),
    );
  }

  // Condition 2: approved amount exactly equals the plan total.
  const amountPassed = amountRaw !== undefined && amountRaw === expectedAmount;
  checks.push(
    checkOf(
      "approved-amount",
      contract.approvedAmountVar,
      amountPassed,
      expectedAmount,
      amountRaw === undefined ? UNSET : amountRaw,
      amountPassed ? null : "GUARD_AMOUNT_MISMATCH",
    ),
  );

  // Condition 3: approved addresses exactly equal "owner,heir".
  const addressesPassed = addressesRaw !== undefined && addressesRaw === expectedAddresses;
  checks.push(
    checkOf(
      "approved-addresses",
      contract.approvedAddressesVar,
      addressesPassed,
      expectedAddresses,
      addressesRaw === undefined ? UNSET : addressesRaw,
      addressesPassed ? null : "GUARD_ADDRESS_MISMATCH",
    ),
  );

  const failedChecks = checks.filter((c) => !c.passed);
  const liveAllowed = env.liveRequested && failedChecks.length === 0;
  const mode: GuardVerdict["mode"] = liveAllowed ? "live" : "dry-run";

  const summary = liveAllowed
    ? "live run approved by guard: printing the steps a human-approved external signer would execute; this package still signs and sends nothing"
    : env.liveRequested
      ? `live run REFUSED by guard: ${failedChecks.length} condition(s) failed (${failedChecks
          .map((c) => c.failureCode)
          .join(", ")}); default is dry-run`
      : `dry-run (default): live mode not requested; ${failedChecks.length} guard condition(s) unmet for any future live run`;

  return {
    liveRequested: env.liveRequested,
    mode,
    liveAllowed,
    checks,
    failedChecks,
    liveOutputKind: liveAllowed ? "steps-for-human-approved-external-signer" : null,
    summary,
  };
}
