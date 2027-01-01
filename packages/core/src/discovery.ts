/**
 * Instance discovery filtering.
 *
 * Anyone can fund a `refundable_payment` instance from the same opening, so
 * a discovery scan returns both the ladder's own rungs and dust/griefing
 * instances planted by third parties. This module filters candidate instances
 * down to the ones matching the ladder's expected terms: payer, payee,
 * amount, fee cap and expiry height must each match exactly one still-unfilled
 * rung slot; each slot matches at most once, so duplicate copies of the same
 * instance are rejected as griefing.
 *
 * Pure functions only. No chain calls in this package.
 */
import { RungError } from "./errors.ts";
import type { Address, MicroNoid, RungTerm } from "./ladder.ts";
import { MIN_RUNG_AMOUNT_MICRONOID } from "./ladder.ts";

/** A candidate `refundable_payment` instance as seen on chain. */
export interface CandidateInstance {
  /** Opaque on-chain instance identifier. */
  id: string;
  /** Payer role of the payment (the heir for a genuine rung). */
  payer: Address;
  /** Payee role of the payment (the owner for a genuine rung). */
  payee: Address;
  /** Amount locked into the instance, in microNOID. */
  amountMicroNoid: MicroNoid;
  /** Fee cap of the instance, in microNOID. */
  maxFeeMicroNoid: MicroNoid;
  /** Expiry block height of the instance. */
  expiryHeight: number;
}

/** Why a candidate was rejected. */
export type DiscoveryRejectionReason =
  | "DUST_AMOUNT"
  | "PARTY_MISMATCH"
  | "AMOUNT_MISMATCH"
  | "FEE_CAP_MISMATCH"
  | "EXPIRY_MISMATCH"
  | "DUPLICATE_SLOT";

/** One rejected candidate, with the reason it did not fit the ladder. */
export interface DiscoveryRejection {
  readonly id: string;
  readonly reason: DiscoveryRejectionReason;
  /** Human-readable detail; English, for the lane report and API errors. */
  readonly detail: string;
}

/** One accepted candidate, bound to the rung slot it fills. */
export interface DiscoveryMatch {
  readonly id: string;
  /** Index of the ladder term (rung) this candidate matches. */
  readonly termIndex: number;
}

/** Result of filtering a discovery scan against a ladder's terms. */
export interface DiscoveryResult {
  readonly matches: readonly DiscoveryMatch[];
  readonly rejections: readonly DiscoveryRejection[];
  readonly acceptedCount: number;
  readonly rejectedCount: number;
}

function requireCandidate(candidate: unknown, position: number): CandidateInstance {
  if (candidate === null || typeof candidate !== "object") {
    throw new RungError(
      "INVALID_CANDIDATE",
      `candidate at position ${position} must be an object`,
    );
  }
  const c = candidate as Record<string, unknown>;
  if (typeof c.id !== "string" || c.id.length === 0) {
    throw new RungError(
      "INVALID_CANDIDATE",
      `candidate at position ${position} must have a non-empty string id`,
    );
  }
  for (const field of ["payer", "payee"] as const) {
    if (typeof c[field] !== "string" || (c[field] as string).length === 0) {
      throw new RungError(
        "INVALID_CANDIDATE",
        `candidate ${c.id} must have a non-empty string ${field}`,
      );
    }
  }
  for (const field of ["amountMicroNoid", "maxFeeMicroNoid", "expiryHeight"] as const) {
    if (typeof c[field] !== "number" || !Number.isSafeInteger(c[field])) {
      throw new RungError(
        "INVALID_CANDIDATE",
        `candidate ${c.id} field ${field} must be an integer, got ${String(c[field])}`,
      );
    }
  }
  return candidate as CandidateInstance;
}

/**
 * Filter candidate instances down to the ladder's own rungs.
 *
 * Match rules, per candidate:
 *  - amount below MIN_RUNG_AMOUNT_MICRONOID is dust -> DUST_AMOUNT;
 *  - payer/payee must equal the term's heir/owner -> else PARTY_MISMATCH;
 *  - amount, fee cap and expiry must each equal a term's value -> else
 *    AMOUNT_MISMATCH / FEE_CAP_MISMATCH / EXPIRY_MISMATCH;
 *  - a matching slot that is already taken by an earlier candidate ->
 *    DUPLICATE_SLOT (someone re-funded the same opening).
 *
 * Malformed candidates throw INVALID_CANDIDATE (caller bug, not griefing).
 */
export function discoverInstances(
  candidates: readonly unknown[],
  terms: readonly RungTerm[],
): DiscoveryResult {
  if (terms.length === 0) {
    throw new RungError("INVALID_LADDER", "a ladder needs at least one rung");
  }
  const filled = new Set<number>();
  const matches: DiscoveryMatch[] = [];
  const rejections: DiscoveryRejection[] = [];

  candidates.forEach((raw, position) => {
    const c = requireCandidate(raw, position);

    if (c.amountMicroNoid < MIN_RUNG_AMOUNT_MICRONOID) {
      rejections.push({
        id: c.id,
        reason: "DUST_AMOUNT",
        detail: `amount ${c.amountMicroNoid} is below the dust floor ${MIN_RUNG_AMOUNT_MICRONOID}`,
      });
      return;
    }

    const exact = terms.find(
      (t) =>
        t.payer === c.payer &&
        t.payee === c.payee &&
        t.amountMicroNoid === c.amountMicroNoid &&
        t.maxFeeMicroNoid === c.maxFeeMicroNoid &&
        t.expiryHeight === c.expiryHeight,
    );
    if (exact !== undefined) {
      if (filled.has(exact.index)) {
        rejections.push({
          id: c.id,
          reason: "DUPLICATE_SLOT",
          detail: `rung ${exact.index} already matched by an earlier candidate`,
        });
      } else {
        filled.add(exact.index);
        matches.push({ id: c.id, termIndex: exact.index });
      }
      return;
    }

    const party = terms.some((t) => t.payer === c.payer && t.payee === c.payee);
    if (!party) {
      rejections.push({
        id: c.id,
        reason: "PARTY_MISMATCH",
        detail: `payer ${c.payer} / payee ${c.payee} do not match any rung's heir/owner`,
      });
      return;
    }
    if (!terms.some((t) => t.amountMicroNoid === c.amountMicroNoid)) {
      rejections.push({
        id: c.id,
        reason: "AMOUNT_MISMATCH",
        detail: `amount ${c.amountMicroNoid} does not match any rung's expected amount`,
      });
      return;
    }
    if (!terms.some((t) => t.maxFeeMicroNoid === c.maxFeeMicroNoid)) {
      rejections.push({
        id: c.id,
        reason: "FEE_CAP_MISMATCH",
        detail: `fee cap ${c.maxFeeMicroNoid} does not match any rung's expected fee cap`,
      });
      return;
    }
    rejections.push({
      id: c.id,
      reason: "EXPIRY_MISMATCH",
      detail: `expiry ${c.expiryHeight} does not match any rung's expected expiry`,
    });
  });

  return {
    matches,
    rejections,
    acceptedCount: matches.length,
    rejectedCount: rejections.length,
  };
}
