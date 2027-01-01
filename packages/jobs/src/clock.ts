/**
 * Injected, deterministic clocks.
 *
 * The scheduler must never read wall-clock time: every "when does this fire"
 * decision derives from the injected clock, so a test that advances the clock
 * by hand reproduces any schedule exactly. No Date.now(), no timers, no
 * randomness anywhere in this package.
 *
 * The clock tick is deliberately abstract. For the Rung domain jobs in this
 * package the driver is expected to advance the clock in BLOCK HEIGHTS, so a
 * tick is a block; the scheduler itself only requires ticks to be
 * non-negative integers that never move backwards.
 */
import { JobsError, describeValue } from "./errors.ts";

/** Read-only time source used by the scheduler. */
export interface Clock {
  /** Current tick. */
  now(): number;
}

/** Validate a tick value: non-negative safe integer. */
export function requireTick(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new JobsError(
      "INVALID_TIME",
      `${label} must be a non-negative integer, got ${describeValue(value)}`,
    );
  }
  return value;
}

/**
 * Manual clock advanced explicitly by the driver. Fails closed on any
 * attempt to move time backwards or to a non-integer tick, since either
 * would make fire ordering ambiguous.
 */
export class ManualClock implements Clock {
  private current: number;

  constructor(initial = 0) {
    this.current = requireTick(initial, "initial tick");
  }

  now(): number {
    return this.current;
  }

  /** Move the clock to an exactly later (or equal) tick. */
  advanceTo(tick: number): void {
    const t = requireTick(tick, "tick");
    if (t < this.current) {
      throw new JobsError(
        "INVALID_TIME",
        `clock must be monotonic: cannot advance from ${this.current} back to ${t}`,
      );
    }
    this.current = t;
  }

  /** Move the clock forward by a non-negative number of ticks. */
  advanceBy(ticks: number): void {
    const n = requireTick(ticks, "ticks");
    this.advanceTo(this.current + n);
  }
}
