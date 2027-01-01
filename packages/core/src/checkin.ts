/**
 * Check-in planning for a funded ladder.
 *
 * An "I'm alive" check-in at height H means: collect every rung that is still
 * unexpired at H, then fund a fresh ladder. Collecting is one chain call per
 * rung (N calls, NOT atomic), so a partial failure must be resumable: given
 * the rung indexes already completed, the planner returns only the remaining
 * actions.
 *
 * A funded rung whose expiry is at or before H is already lost to the owner:
 * it cannot be stopped (an already-expired rung cannot be closed by the owner,
 * and at the expiry boundary the first closing call wins the race). The plan
 * still reports it as `already-expired-lost` so the caller can account for it.
 *
 * Pure functions only. No chain calls in this package.
 */
import { RungError } from "./errors.ts";
import type { MicroNoid } from "./ladder.ts";
import { validateLadderParams, type LadderParams } from "./ladder.ts";
import type { Ladder } from "./state.ts";

/** What the owner should (or could) do with one rung at the plan height. */
export type CheckInActionKind =
  /** Funded and still unexpired: collect it now. */
  | "collect"
  /** Funded but already expired at this height: unrecoverable for the owner. */
  | "already-expired-lost"
  /** Already closed earlier (by either party): nothing to do. */
  | "already-closed";

/** One per-rung action in a check-in plan. */
export interface CheckInAction {
  /** 0-based rung index within the ladder. */
  readonly index: number;
  readonly action: CheckInActionKind;
  /** The rung's expiry height, for caller-side accounting. */
  readonly expiryHeight: number;
  /** Amount locked in this rung, in microNOID. */
  readonly amountMicroNoid: MicroNoid;
}

/** A full check-in plan at one height, ordered by rung index. */
export interface CheckInPlan {
  /** Height the plan was computed at. */
  readonly height: number;
  /** One action per rung, ordered by rung index. */
  readonly actions: readonly CheckInAction[];
  /** Convenience counts. */
  readonly collectCount: number;
  readonly lostCount: number;
  readonly closedCount: number;
  /** Sum of amounts still collectable at this height, in microNOID. */
  readonly collectableAmount: MicroNoid;
  /** Sum of amounts already lost to expiry, in microNOID. */
  readonly lostAmount: MicroNoid;
}

/**
 * Plan the owner's check-in at `height`: collect every unexpired funded rung,
 * flag expired ones as lost, skip already-closed ones. Ordered by rung index
 * so a resumable run processes rungs in a stable order.
 */
export function planCheckIn(ladder: Ladder, height: number): CheckInPlan {
  if (typeof height !== "number" || !Number.isSafeInteger(height) || height < 0) {
    throw new RungError(
      "INVALID_HEIGHT",
      `height must be a non-negative integer, got ${String(height)}`,
    );
  }
  const actions: CheckInAction[] = [];
  let collectCount = 0;
  let lostCount = 0;
  let closedCount = 0;
  let collectableAmount = 0;
  let lostAmount = 0;

  for (const rung of ladder.allRungs()) {
    let kind: CheckInActionKind;
    if (rung.status !== "funded") {
      kind = "already-closed";
    } else if (height < rung.term.expiryHeight) {
      kind = "collect";
    } else {
      kind = "already-expired-lost";
    }
    actions.push({
      index: rung.term.index,
      action: kind,
      expiryHeight: rung.term.expiryHeight,
      amountMicroNoid: rung.term.amountMicroNoid,
    });
    if (kind === "collect") {
      collectCount++;
      collectableAmount += rung.term.amountMicroNoid;
    } else if (kind === "already-expired-lost") {
      lostCount++;
      lostAmount += rung.term.amountMicroNoid;
    } else {
      closedCount++;
    }
  }

  return {
    height,
    actions,
    collectCount,
    lostCount,
    closedCount,
    collectableAmount,
    lostAmount,
  };
}

/**
 * Resumable check-in: filter a plan down to the actions whose rung indexes are
 * NOT in `completedIndexes`. Completed indexes must exist in the plan and must
 * not repeat; violations throw typed errors so a buggy resume cannot silently
 * skip rungs.
 */
export function remainingCheckInActions(
  plan: CheckInPlan,
  completedIndexes: readonly number[],
): CheckInAction[] {
  const completed = new Set<number>();
  for (const index of completedIndexes) {
    if (typeof index !== "number" || !Number.isSafeInteger(index)) {
      throw new RungError(
        "INVALID_COMPLETED_INDEX",
        `completed rung index must be an integer, got ${String(index)}`,
      );
    }
    if (completed.has(index)) {
      throw new RungError(
        "DUPLICATE_COMPLETED_INDEX",
        `completed rung index ${index} listed twice`,
      );
    }
    if (!plan.actions.some((a) => a.index === index)) {
      throw new RungError(
        "INVALID_COMPLETED_INDEX",
        `completed rung index ${index} is not part of this plan`,
      );
    }
    completed.add(index);
  }
  return plan.actions.filter((a) => !completed.has(a.index));
}

/**
 * Build the parameters for the fresh ladder funded as part of a check-in:
 * same owner, heir, rung count, silence/period shape and amounts as the
 * previous ladder, but anchored at a new start height.
 *
 * `newStartHeight` must be a non-negative safe integer at or after the
 * previous ladder's start height (no re-anchoring into the past).
 */
export function freshLadderParams(
  previous: LadderParams,
  newStartHeight: number,
): LadderParams {
  if (
    typeof newStartHeight !== "number" ||
    !Number.isSafeInteger(newStartHeight) ||
    newStartHeight < 0
  ) {
    throw new RungError(
      "INVALID_HEIGHT",
      `newStartHeight must be a non-negative integer, got ${String(newStartHeight)}`,
    );
  }
  if (newStartHeight < previous.startHeight) {
    throw new RungError(
      "INVALID_HEIGHT",
      `newStartHeight ${newStartHeight} is before the previous ladder's start ${previous.startHeight}`,
    );
  }
  const next: LadderParams = {
    owner: previous.owner,
    heir: previous.heir,
    startHeight: newStartHeight,
    rungCount: previous.rungCount,
    silenceBlocks: previous.silenceBlocks,
    periodBlocks: previous.periodBlocks,
    totalAmountMicroNoid: previous.totalAmountMicroNoid,
    maxFeeMicroNoid: previous.maxFeeMicroNoid,
  };
  // Fail closed: a fresh ladder must be valid on its own terms.
  validateLadderParams(next);
  return next;
}
