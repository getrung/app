/**
 * Fee estimates for Rung ladder operations, integer microNOID throughout.
 *
 * Fee floor formula (from the 29 Dec kill-check, chain occupancy < 50%):
 *
 *   fee = 5,000 per tx + 100 per input + 700 per output
 *         + 2,500 per net new slot
 *
 * These are ESTIMATES for planning only, not quotes: real chain fees move
 * with occupancy and the final funding tx may differ. Never hard-claim a
 * collected/saved amount from these numbers.
 *
 * Shapes used here (kill-check numbers):
 *  - Funding N rungs in one tx: 1 input, N+1 outputs (N rung instances +
 *    1 change output), N net new slots (one refundable_payment instance per
 *    rung). Kill-check reference: 10 rungs = 37,800 microNOID.
 *  - Closing one rung: 1 input, 1 output, 0 net new slots (the instance slot
 *    is freed). Kill-check reference: 5,800 microNOID.
 */
import { RungError } from "./errors.ts";

/** Fee floor components, in microNOID. */
export const FEE_FLOOR = {
  /** Per transaction. */
  basePerTx: 5_000,
  /** Per input consumed. */
  perInput: 100,
  /** Per output created. */
  perOutput: 700,
  /** Per net new slot (one per newly created refundable_payment instance). */
  perNetNewSlot: 2_500,
} as const;

function requireNonNegativeInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new RungError(
      "INVALID_FEE_PARAMS",
      `${label} must be a non-negative integer, got ${String(value)}`,
    );
  }
  return value;
}

function floorFee(inputs: number, outputs: number, netNewSlots: number): number {
  return (
    FEE_FLOOR.basePerTx +
    inputs * FEE_FLOOR.perInput +
    outputs * FEE_FLOOR.perOutput +
    netNewSlots * FEE_FLOOR.perNetNewSlot
  );
}

/**
 * Estimate the fee for funding `rungCount` rungs in a single transaction:
 * 1 input by default (override for multi-input funding), rungCount + 1
 * outputs (rungs + change), net new slots = live outputs minus live inputs
 * (consumed inputs free their own slots), floored at 0.
 */
export function estimateFundingTxFee(rungCount: number, inputCount = 1): number {
  const rungs = requireNonNegativeInt(rungCount, "rungCount");
  const inputs = requireNonNegativeInt(inputCount, "inputCount");
  if (rungs < 1) {
    throw new RungError("INVALID_FEE_PARAMS", "rungCount must be at least 1");
  }
  if (inputs < 1) {
    throw new RungError("INVALID_FEE_PARAMS", "inputCount must be at least 1");
  }
  return floorFee(inputs, rungs + 1, Math.max(0, rungs + 1 - inputs));
}

/**
 * Estimate the fee to close (collect or recover) one rung:
 * 1 input, 1 output, 0 net new slots.
 */
export function estimateCloseFee(): number {
  return floorFee(1, 1, 0);
}

/**
 * Estimate the full check-in fee at one height: closing every still
 * collectable rung (one tx each) plus funding the fresh ladder in one tx.
 * Excludes lost rungs (they cost nothing to the owner; the heir pays to
 * recover them) and already-closed rungs.
 */
export function estimateCheckInFee(collectCount: number, freshRungCount: number): number {
  const collects = requireNonNegativeInt(collectCount, "collectCount");
  const fresh = requireNonNegativeInt(freshRungCount, "freshRungCount");
  let total = collects * estimateCloseFee();
  if (fresh > 0) {
    total += estimateFundingTxFee(fresh);
  }
  return total;
}
