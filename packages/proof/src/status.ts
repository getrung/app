/**
 * Health/status data builders for a Rung ladder at a height.
 *
 * Everything is computed from values passed in — chain state snapshot
 * (terms + per-rung statuses), height, and the operator's readiness
 * booleans. Nothing is fetched: the proof package has no network access.
 * The API lane (apps/api) can serve this JSON from a GET /health-style
 * endpoint by wiring its own adapter data in.
 *
 * Pure functions only. No signing.
 */
import type { MicroNoid, RungTerm } from "../../core/src/ladder.ts";
import { ProofError } from "./errors.ts";

/** Status of one rung as observed from the chain snapshot. */
export type ObservedRungStatus = "funded" | "closed-by-owner" | "closed-by-heir";

/** Operator-provided readiness booleans; nothing here is discovered. */
export interface ReadinessInput {
  /** Has the organizer NOID allocation been received? */
  readonly allocationReceived: boolean;
  /** Has the owner approved the EXACT source/destination/asset/amount? */
  readonly approvalExact: boolean;
  /** Is a chain adapter connected and reachable (simulator counts)? */
  readonly adapterConnected: boolean;
}

/** One readiness checklist row. */
export interface ReadinessItem {
  readonly check: string;
  readonly passed: boolean;
  /** What is still missing, when failed. */
  readonly missing: string | null;
}

/** The proof readiness checklist verdict. */
export interface ReadinessChecklist {
  readonly ready: boolean;
  readonly items: readonly ReadinessItem[];
  /** Human-readable list of what still blocks a live proof run. */
  readonly blockers: readonly string[];
}

/** Status summary of a ladder at one height. */
export interface LadderStatusAtHeight {
  readonly height: number;
  readonly collectableCount: number;
  readonly collectableAmountMicroNoid: MicroNoid;
  readonly recoverableCount: number;
  readonly recoverableAmountMicroNoid: MicroNoid;
  readonly closedByOwnerCount: number;
  readonly closedByOwnerAmountMicroNoid: MicroNoid;
  readonly closedByHeirCount: number;
  readonly closedByHeirAmountMicroNoid: MicroNoid;
  /** Earliest expiry among FUNDED rungs strictly after this height; null if none. */
  readonly nextExpiryHeight: number | null;
  /** Index of that rung, or null. */
  readonly nextExpiryRungIndex: number | null;
  /** Funded rungs whose expiry is at or before this height (already lost to the owner). */
  readonly expiredFundedCount: number;
  /** Total number of rungs. */
  readonly rungCount: number;
}

/** Combined health/status payload for a ladder at a height. */
export interface ProofStatusData {
  readonly ladder: LadderStatusAtHeight;
  readonly readiness: ReadinessChecklist;
}

/**
 * Validate one observed status; throws INVALID_PROOF_STATUS on anything
 * that is not one of the three legal statuses.
 */
function requireStatus(value: unknown, index: number): ObservedRungStatus {
  if (
    value === "funded" ||
    value === "closed-by-owner" ||
    value === "closed-by-heir"
  ) {
    return value;
  }
  throw new ProofError(
    "INVALID_PROOF_STATUS",
    `rung ${index} status must be "funded", "closed-by-owner" or "closed-by-heir", got ${String(value)}`,
  );
}

/**
 * Build the status summary of a ladder (terms + observed statuses) at a
 * height. statuses may be a full array (one per rung, by index order), a
 * sparse array, or omitted (all rungs treated as funded). Height must be a
 * non-negative integer.
 */
export function buildLadderStatus(
  terms: readonly RungTerm[],
  height: number,
  statuses?: ReadonlyArray<ObservedRungStatus | undefined>,
): LadderStatusAtHeight {
  if (!Array.isArray(terms) || terms.length === 0) {
    throw new ProofError("INVALID_PROOF_PARAMS", "terms must be a non-empty array");
  }
  if (typeof height !== "number" || !Number.isSafeInteger(height) || height < 0) {
    throw new ProofError(
      "INVALID_PROOF_STATUS",
      `height must be a non-negative integer, got ${String(height)}`,
    );
  }
  if (statuses !== undefined && statuses.length > terms.length) {
    throw new ProofError(
      "INVALID_PROOF_STATUS",
      `statuses array (${statuses.length}) is longer than the ladder (${terms.length} rungs)`,
    );
  }

  let collectableCount = 0;
  let collectableAmount: MicroNoid = 0;
  let recoverableCount = 0;
  let recoverableAmount: MicroNoid = 0;
  let closedByOwnerCount = 0;
  let closedByOwnerAmount: MicroNoid = 0;
  let closedByHeirCount = 0;
  let closedByHeirAmount: MicroNoid = 0;
  let expiredFundedCount = 0;
  let nextExpiryHeight: number | null = null;
  let nextExpiryRungIndex: number | null = null;

  // Terms are ordered by index; scan forward so the first funded rung with
  // expiry > height is the next expiry.
  for (let i = 0; i < terms.length; i++) {
    const term = terms[i]!;
    const status = statuses === undefined || statuses[i] === undefined
      ? "funded"
      : requireStatus(statuses[i], term.index);
    if (status === "closed-by-owner") {
      closedByOwnerCount += 1;
      closedByOwnerAmount += term.amountMicroNoid;
      continue;
    }
    if (status === "closed-by-heir") {
      closedByHeirCount += 1;
      closedByHeirAmount += term.amountMicroNoid;
      continue;
    }
    // funded
    if (height < term.expiryHeight) {
      collectableCount += 1;
      collectableAmount += term.amountMicroNoid;
      if (nextExpiryHeight === null || term.expiryHeight < nextExpiryHeight) {
        nextExpiryHeight = term.expiryHeight;
        nextExpiryRungIndex = term.index;
      }
    } else {
      recoverableCount += 1;
      recoverableAmount += term.amountMicroNoid;
      expiredFundedCount += 1;
    }
  }

  return {
    height,
    collectableCount,
    collectableAmountMicroNoid: collectableAmount,
    recoverableCount,
    recoverableAmountMicroNoid: recoverableAmount,
    closedByOwnerCount,
    closedByOwnerAmountMicroNoid: closedByOwnerAmount,
    closedByHeirCount,
    closedByHeirAmountMicroNoid: closedByHeirAmount,
    nextExpiryHeight,
    nextExpiryRungIndex,
    expiredFundedCount,
    rungCount: terms.length,
  };
}

/** Build the proof readiness checklist from operator-provided booleans. */
export function buildReadiness(input: ReadinessInput): ReadinessChecklist {
  if (input === null || typeof input !== "object") {
    throw new ProofError("INVALID_READINESS", "readiness input must be an object");
  }
  const items: ReadinessItem[] = [
    {
      check: "organizer NOID allocation received",
      passed: input.allocationReceived === true,
      missing: input.allocationReceived === true ? null : "no NOID allocation yet",
    },
    {
      check: "owner approval is exact (source, destination, asset, amount)",
      passed: input.approvalExact === true,
      missing: input.approvalExact === true
        ? null
        : "no explicit owner approval of the exact source/destination/asset/amount",
    },
    {
      check: "chain adapter connected",
      passed: input.adapterConnected === true,
      missing: input.adapterConnected === true ? null : "no connected chain adapter",
    },
  ];
  return {
    ready: items.every((i) => i.passed),
    items,
    blockers: items.filter((i) => !i.passed).map((i) => i.missing as string),
  };
}

/** Convenience: ladder status + readiness checklist in one payload. */
export function buildStatusData(
  terms: readonly RungTerm[],
  height: number,
  statuses: ReadonlyArray<ObservedRungStatus | undefined> | undefined,
  readiness: ReadinessInput,
): ProofStatusData {
  return {
    ladder: buildLadderStatus(terms, height, statuses),
    readiness: buildReadiness(readiness),
  };
}
