/**
 * Heir recoverable status: pure read-side math over stored rungs.
 *
 * A funded rung becomes recoverable by the heir exactly at its expiry height
 * (height >= expiryHeight, matching core's `allowedClose` boundary where the
 * owner needs height < expiry). Closed rungs are terminal and reported as
 * already closed, split by who closed them.
 */
import type { StoredRung } from "./ports.ts";
import { ValidationError } from "./validate.ts";

/** Per-ladder roll-up at one height over stored rungs. */
export interface LadderStatusView {
  height: number;
  collectableCount: number;
  collectableAmountMicroNoid: number;
  recoverableCount: number;
  recoverableAmountMicroNoid: number;
  closedByOwnerCount: number;
  closedByOwnerAmountMicroNoid: number;
  closedByHeirCount: number;
  closedByHeirAmountMicroNoid: number;
}

/** Roll up stored rungs at a height (mirrors core's Ladder.statusAt). */
export function ladderStatusAt(rungs: readonly StoredRung[], height: number): LadderStatusView {
  if (!Number.isSafeInteger(height) || height < 0) {
    throw new ValidationError("VALIDATION", "height must be a non-negative integer");
  }
  const buckets = {
    collectable: { count: 0, amount: 0 },
    recoverable: { count: 0, amount: 0 },
    closedByOwner: { count: 0, amount: 0 },
    closedByHeir: { count: 0, amount: 0 },
  };
  for (const rung of rungs) {
    const key =
      rung.status === "funded"
        ? height < rung.term.expiryHeight
          ? "collectable"
          : "recoverable"
        : rung.status === "closed-by-owner"
        ? "closedByOwner"
        : "closedByHeir";
    const bucket = buckets[key];
    bucket.count += 1;
    bucket.amount += rung.term.amountMicroNoid;
    if (!Number.isSafeInteger(bucket.amount)) {
      throw new ValidationError(
        "VALIDATION",
        "summed rung amounts exceed the safe integer range",
      );
    }
  }
  return {
    height,
    collectableCount: buckets.collectable.count,
    collectableAmountMicroNoid: buckets.collectable.amount,
    recoverableCount: buckets.recoverable.count,
    recoverableAmountMicroNoid: buckets.recoverable.amount,
    closedByOwnerCount: buckets.closedByOwner.count,
    closedByOwnerAmountMicroNoid: buckets.closedByOwner.amount,
    closedByHeirCount: buckets.closedByHeir.count,
    closedByHeirAmountMicroNoid: buckets.closedByHeir.amount,
  };
}

/** One recoverable rung as reported to the heir. */
export interface RecoverableRung {
  index: number;
  expiryHeight: number;
  amountMicroNoid: number;
}

export interface HeirStatus {
  height: number;
  heir: string;
  owner: string;
  recoverable: RecoverableRung[];
  recoverableCount: number;
  recoverableAmountMicroNoid: number;
  /** Funded rungs not yet at expiry (owner still controls them). */
  notYetRecoverableCount: number;
  /** Closed rungs, by who closed them. */
  closedByOwnerCount: number;
  closedByHeirCount: number;
}

/** Validate a query-provided height (non-negative safe integer). */
export function requireHeightParam(height: unknown, label: string): number {
  if (typeof height !== "number" || !Number.isSafeInteger(height) || height < 0) {
    throw new ValidationError("VALIDATION", `${label} must be a non-negative integer`);
  }
  return height;
}

/** Compute the heir's recoverable-status view at `height`. */
export function heirRecoverableStatus(
  ladder: { heir: string; owner: string; rungs: readonly StoredRung[] },
  height: number,
): HeirStatus {
  if (!Number.isSafeInteger(height) || height < 0) {
    throw new ValidationError("VALIDATION", "height must be a non-negative integer");
  }
  const recoverable: RecoverableRung[] = [];
  let recoverableAmount = 0;
  let notYet = 0;
  let closedByOwner = 0;
  let closedByHeir = 0;

  for (const rung of ladder.rungs) {
    if (rung.status === "funded") {
      if (height >= rung.term.expiryHeight) {
        recoverable.push({
          index: rung.index,
          expiryHeight: rung.term.expiryHeight,
          amountMicroNoid: rung.term.amountMicroNoid,
        });
        recoverableAmount += rung.term.amountMicroNoid;
        if (!Number.isSafeInteger(recoverableAmount)) {
          throw new ValidationError(
            "VALIDATION",
            "summed recoverable amounts exceed the safe integer range",
          );
        }
      } else {
        notYet += 1;
      }
    } else if (rung.status === "closed-by-owner") {
      closedByOwner += 1;
    } else {
      closedByHeir += 1;
    }
  }

  return {
    height,
    heir: ladder.heir,
    owner: ladder.owner,
    recoverable,
    recoverableCount: recoverable.length,
    recoverableAmountMicroNoid: recoverableAmount,
    notYetRecoverableCount: notYet,
    closedByOwnerCount: closedByOwner,
    closedByHeirCount: closedByHeir,
  };
}
