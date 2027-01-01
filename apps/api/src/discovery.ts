/**
 * Discovery filter: screen candidate `refundable_payment` instances against
 * the expected ladder terms and reject dust / griefing instances.
 *
 * Anyone can fund an instance from the same opening, so discovery must never
 * accept blindly: amount, fee cap, parties, and expiry must match the
 * expected terms, and dust-sized instances are rejected outright.
 */

/** Smallest amount an accepted candidate may carry, in microNOID. */
export const MIN_CANDIDATE_AMOUNT_MICRONOID = 1_000;

/**
 * Smallest fee cap an accepted candidate may carry, in microNOID (mirrors
 * core's MIN_FEE_CAP_MICRONOID; duplicated here so this module stays
 * core-import-free — the adapter is the only core importer).
 */
const MIN_FEE_CAP_MICRONOID = 100;

/** Why a candidate was rejected. */
export type RejectionReason =
  | "dust-amount"
  | "amount-mismatch"
  | "fee-cap-mismatch"
  | "fee-cap-too-low"
  | "payer-mismatch"
  | "payee-mismatch"
  | "expiry-mismatch"
  | "missing-creation-marker"
  | "invalid-instance-id";

/** One rejected candidate with its reason(s). */
export interface RejectedCandidate {
  instanceId: string;
  reasons: RejectionReason[];
}

export interface DiscoveryCandidate {
  instanceId: string;
  amountMicroNoid: number;
  maxFeeMicroNoid: number;
  payer: string;
  payee: string;
  expiryHeight: number;
  creationMarker?: string;
}

export interface DiscoveryExpected {
  amountMicroNoid: number;
  maxFeeMicroNoid: number;
  payer?: string;
  payee?: string;
  /** Allowed absolute drift of expiryHeight in blocks (default 0 = exact). */
  expiryToleranceBlocks?: number;
  /** Accept only candidates expiring at one of these heights (when given). */
  expiryHeights?: number[];
  /** Require a non-empty creation marker (anti-griefing provenance). */
  requireCreationMarker?: boolean;
}

export interface DiscoveryResult {
  accepted: DiscoveryCandidate[];
  rejected: RejectedCandidate[];
  rejectedCount: number;
  acceptedCount: number;
}

/**
 * Filter candidates against the expected terms.
 *
 * A candidate is accepted only when it matches on every provided expected
 * field, is not dust, and (when required) carries a creation marker.
 * All reasons are reported per rejected candidate, not just the first.
 */
export function filterDiscovery(
  candidates: readonly DiscoveryCandidate[],
  expected: DiscoveryExpected,
): DiscoveryResult {
  const tolerance = expected.expiryToleranceBlocks ?? 0;
  const accepted: DiscoveryCandidate[] = [];
  const rejected: RejectedCandidate[] = [];

  for (const candidate of candidates) {
    const reasons: RejectionReason[] = [];

    if (candidate.instanceId === undefined || candidate.instanceId.trim().length === 0) {
      reasons.push("invalid-instance-id");
    }

    if (candidate.amountMicroNoid < MIN_CANDIDATE_AMOUNT_MICRONOID) {
      reasons.push("dust-amount");
    }
    if (candidate.amountMicroNoid !== expected.amountMicroNoid) {
      reasons.push("amount-mismatch");
    }

    if (candidate.maxFeeMicroNoid !== expected.maxFeeMicroNoid) {
      reasons.push("fee-cap-mismatch");
    }
    if (candidate.maxFeeMicroNoid < MIN_FEE_CAP_MICRONOID) {
      reasons.push("fee-cap-too-low");
    }

    if (expected.payer !== undefined && candidate.payer !== expected.payer) {
      reasons.push("payer-mismatch");
    }
    if (expected.payee !== undefined && candidate.payee !== expected.payee) {
      reasons.push("payee-mismatch");
    }

    // A supplied allowlist restricts candidates to its heights — including
    // an empty one, which matches nothing. Only an omitted list (undefined)
    // leaves expiry unrestricted.
    const expiryHeights = expected.expiryHeights;
    if (expiryHeights !== undefined) {
      const near = expiryHeights.some(
        (h) => Math.abs(h - candidate.expiryHeight) <= tolerance,
      );
      if (!near) {
        reasons.push("expiry-mismatch");
      }
    }

    if (expected.requireCreationMarker === true) {
      const marker = candidate.creationMarker;
      if (marker === undefined || marker.trim().length === 0) {
        reasons.push("missing-creation-marker");
      }
    }

    if (reasons.length === 0) {
      accepted.push(candidate);
    } else {
      rejected.push({ instanceId: candidate.instanceId, reasons });
    }
  }

  return {
    accepted,
    rejected,
    acceptedCount: accepted.length,
    rejectedCount: rejected.length,
  };
}
