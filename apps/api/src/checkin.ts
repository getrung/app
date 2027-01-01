/**
 * Check-in planning: at a given height, decide the ordered per-rung action
 * for every rung of a ladder, honoring already-completed indexes so a
 * partially-executed check-in is resumable.
 *
 * One "I'm alive" check-in = collect every unexpired funded rung (N separate
 * calls, NOT atomic) then fund a fresh ladder. An already-expired rung cannot
 * be stopped: it is reported as lost. A rung closed in a previous partial
 * pass is reported as already-closed and needs no further work.
 */
import { ValidationError } from "./validate.ts";

/** Ordered per-rung action kinds. */
export type CheckinActionKind =
  /** Owner collects this rung now (strictly before expiry). */
  | "collect"
  /** Rung expired uncollected; the heir may recover it, the owner has lost it. */
  | "already-expired-lost"
  /** Rung was already closed in a previous partial pass (terminal state). */
  | "already-closed";

/** One per-rung action in the check-in plan. */
export interface CheckinAction {
  index: number;
  kind: CheckinActionKind;
  expiryHeight: number;
  amountMicroNoid: number;
}

/** Roll-up counts for a check-in plan. */
export interface CheckinSummary {
  collectCount: number;
  collectAmountMicroNoid: number;
  alreadyExpiredLostCount: number;
  alreadyExpiredLostAmountMicroNoid: number;
  alreadyClosedCount: number;
  alreadyClosedAmountMicroNoid: number;
}

interface RawTerm {
  index: number;
  payer: string;
  payee: string;
  expiryHeight: number;
  maxFeeMicroNoid: number;
  amountMicroNoid: number;
}

/**
 * Build the ordered check-in plan.
 *
 * `terms` must already be shape-validated by the caller (the server does
 * strict JSON validation before calling). Actions are ordered by rung index.
 * `completedIndexes` are rungs closed in an earlier partial run: they are
 * reported as "already-closed" so the caller can reconcile its own ledger,
 * and the remaining plan (collect / already-expired-lost) is exactly the
 * outstanding work — which is what makes a partial check-in resumable.
 */
export function planCheckin(
  terms: readonly unknown[],
  currentHeight: number,
  completedIndexes: readonly number[],
): CheckinAction[] {
  const completed = new Set<number>(completedIndexes);
  const seen = new Set<number>();
  const actions: CheckinAction[] = [];

  for (const raw of terms) {
    const term = raw as RawTerm;
    if (seen.has(term.index)) {
      throw new ValidationError(
        "VALIDATION",
        `terms contain duplicate rung index ${term.index}`,
      );
    }
    seen.add(term.index);

    if (completed.has(term.index)) {
      actions.push({
        index: term.index,
        kind: "already-closed",
        expiryHeight: term.expiryHeight,
        amountMicroNoid: term.amountMicroNoid,
      });
      continue;
    }

    if (term.expiryHeight <= currentHeight) {
      actions.push({
        index: term.index,
        kind: "already-expired-lost",
        expiryHeight: term.expiryHeight,
        amountMicroNoid: term.amountMicroNoid,
      });
      continue;
    }

    actions.push({
      index: term.index,
      kind: "collect",
      expiryHeight: term.expiryHeight,
      amountMicroNoid: term.amountMicroNoid,
    });
  }

  return actions;
}

/** Roll up a plan into counts and amounts for the response summary. */
export function summarizeCheckin(
  actions: readonly CheckinAction[],
): CheckinSummary {
  const summary: CheckinSummary = {
    collectCount: 0,
    collectAmountMicroNoid: 0,
    alreadyExpiredLostCount: 0,
    alreadyExpiredLostAmountMicroNoid: 0,
    alreadyClosedCount: 0,
    alreadyClosedAmountMicroNoid: 0,
  };
  for (const action of actions) {
    if (action.kind === "collect") {
      summary.collectCount += 1;
      summary.collectAmountMicroNoid += action.amountMicroNoid;
    } else if (action.kind === "already-expired-lost") {
      summary.alreadyExpiredLostCount += 1;
      summary.alreadyExpiredLostAmountMicroNoid += action.amountMicroNoid;
    } else {
      summary.alreadyClosedCount += 1;
      summary.alreadyClosedAmountMicroNoid += action.amountMicroNoid;
    }
    // Amounts sum here: reject any total that has drifted out of the exact
    // representable integer range instead of returning a silently wrong sum.
    const accumulated =
      action.kind === "collect"
        ? summary.collectAmountMicroNoid
        : action.kind === "already-expired-lost"
        ? summary.alreadyExpiredLostAmountMicroNoid
        : summary.alreadyClosedAmountMicroNoid;
    if (!Number.isSafeInteger(accumulated)) {
      throw new ValidationError(
        "VALIDATION",
        `summed ${action.kind} amounts exceed the safe integer range`,
      );
    }
  }
  return summary;
}

/** Rung indexes listed as completed but not present in the terms at all. */
export function unknownCompletedIndexes(
  terms: readonly { index: number }[],
  completedIndexes: readonly number[],
): number[] {
  const indexes = new Set(terms.map((t) => t.index));
  return completedIndexes.filter((i) => !indexes.has(i));
}
