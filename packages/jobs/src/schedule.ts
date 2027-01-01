/**
 * Schedule shapes and the missed-run catch-up policy.
 *
 * A schedule names a deterministic set of fire times on the tick axis. The
 * scheduler derives due fire times from the job's `nextDueAt` cursor with
 * closed-form arithmetic (never a loop over the missed window), so a huge
 * clock jump costs the same as a small one and the exact due count is always
 * known — overflow is accounted, not silently truncated.
 */
import { JobsError, describeValue } from "./errors.ts";
import { requireTick } from "./clock.ts";

/** Every tick this job fires on: `startAtTick + k * intervalTicks`, k >= 0. */
export interface IntervalSchedule {
  readonly kind: "interval";
  readonly intervalTicks: number;
  /** The k = 0 fire time. */
  readonly startAtTick: number;
}

/** A single fire at exactly `atTick`. */
export interface AtSchedule {
  readonly kind: "at";
  readonly atTick: number;
}

export type Schedule = IntervalSchedule | AtSchedule;

/** Build an interval schedule whose first fire is `firstFireTick`. */
export function intervalSchedule(intervalTicks: number, firstFireTick: number): IntervalSchedule {
  const interval = requireTick(intervalTicks, "intervalTicks");
  if (interval < 1) {
    throw new JobsError("INVALID_JOB", "intervalTicks must be at least 1");
  }
  return {
    kind: "interval",
    intervalTicks: interval,
    startAtTick: requireTick(firstFireTick, "firstFireTick"),
  };
}

/** Build a one-shot schedule for `atTick`. */
export function atSchedule(atTick: number): AtSchedule {
  return { kind: "at", atTick: requireTick(atTick, "atTick") };
}

/**
 * Validate a schedule and return its first fire time, given the tick the job
 * is being registered at. For an interval schedule the first fire is exactly
 * `startAtTick`; if the caller did not move it forward, the scheduler treats
 * it as "start one interval from now" so a freshly registered job never
 * fires retroactively.
 */
export function firstFireOf(schedule: Schedule, registeredAtTick: number): number {
  if (schedule.kind === "at") {
    return requireTick(schedule.atTick, "atTick");
  }
  const interval = requireTick(schedule.intervalTicks, "intervalTicks");
  if (interval < 1) {
    throw new JobsError("INVALID_JOB", "intervalTicks must be at least 1");
  }
  const start = requireTick(schedule.startAtTick, "startAtTick");
  if (start > registeredAtTick) {
    return start;
  }
  const first = registeredAtTick + interval;
  if (!Number.isSafeInteger(first)) {
    throw new JobsError(
      "INVALID_TIME",
      `the first fire after tick ${registeredAtTick} exceeds the safe integer range`,
    );
  }
  return first;
}

/**
 * What to do with fires that became due while nobody ran the scheduler
 * (clock jumped, process was down, or the driver stalled):
 *
 * - `"run-all"`: execute every missed fire in chronological order, up to
 *   `maxCatchUpRuns`; older fires beyond the cap are dropped and recorded as
 *   an auditable overflow record.
 * - `"coalesce"`: execute one fire representing all missed fires (the newest
 *   due time), with the collapsed count recorded on the run.
 * - `"skip"`: drop every missed fire and wait for the next future one; a
 *   reminder that missed three rounds is still one reminder too late, not
 *   three.
 */
export type CatchUpPolicy = "run-all" | "coalesce" | "skip";

/** Validate a stored catch-up policy string. */
export function validateCatchUpPolicy(value: string): CatchUpPolicy {
  if (value !== "run-all" && value !== "coalesce" && value !== "skip") {
    throw new JobsError("INVALID_JOB", `unknown catch-up policy ${describeValue(value)}`);
  }
  return value;
}

/**
 * How many fires are due at `nowTick` for a job whose cursor is
 * `nextDueAt`: 0 when nothing is due, 1 for a due one-shot, and otherwise
 * the exact count of interval fires in `[nextDueAt, nowTick]` — computed in
 * closed form so a million-tick gap costs no more than a one-tick gap.
 * Throws when the count (or a derived fire time) leaves the safe integer
 * range instead of returning an approximate number.
 */
export function dueFireCount(
  schedule: Schedule,
  nextDueAt: number | null,
  nowTick: number,
): number {
  if (nextDueAt === null || nextDueAt > nowTick) {
    return 0;
  }
  if (schedule.kind === "at") {
    return 1;
  }
  const interval = requireTick(schedule.intervalTicks, "intervalTicks");
  // The count is what must stay a safe integer, not the raw elapsed span: a
  // sparse interval (interval 2+) over a maximal span still yields a safe
  // count and safe fire times, so the window is executable and must not be
  // rejected. The overflow cap downstream bounds how many of them RUN; the
  // count itself is only an exact number.
  const count = Math.floor((nowTick - nextDueAt) / interval) + 1;
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new JobsError(
      "INVALID_TIME",
      `missed-fire count for interval ${interval} from ${nextDueAt} to ${nowTick} exceeds the safe integer range`,
    );
  }
  return count;
}

/** The k-th fire time (0-based) of an interval schedule. */
export function fireAtTick(schedule: IntervalSchedule, k: number): number {
  const next = schedule.startAtTick + k * schedule.intervalTicks;
  if (!Number.isSafeInteger(next)) {
    throw new JobsError(
      "INVALID_TIME",
      `fire ${k} of the schedule exceeds the safe integer range`,
    );
  }
  return next;
}

/**
 * The first fire time strictly after `nowTick` for a cursor at `fromTick`,
 * or null for a one-shot (which has no next fire). Closed form. A cursor
 * already in the future is returned as-is: its own fire is the first one
 * strictly after `nowTick`.
 */
export function nextFireAfter(
  schedule: Schedule,
  fromTick: number,
  nowTick: number,
): number | null {
  if (schedule.kind === "at") {
    return null;
  }
  const interval = requireTick(schedule.intervalTicks, "intervalTicks");
  if (fromTick > nowTick) {
    return fromTick;
  }
  const k = Math.floor((nowTick - fromTick) / interval) + 1;
  const next = fromTick + k * interval;
  if (!Number.isSafeInteger(next)) {
    throw new JobsError(
      "INVALID_TIME",
      `the next fire after tick ${nowTick} exceeds the safe integer range`,
    );
  }
  return next;
}

/** Structural equality of two schedule values (kind + every field). */
/** Stable JSON identity of a schedule, used as durable record provenance. */
export function scheduleIdentity(schedule: Schedule): string {
  if (schedule.kind === "at") {
    return `at:${schedule.atTick}`;
  }
  return `interval:${schedule.intervalTicks}:${schedule.startAtTick}`;
}

export function sameSchedule(a: Schedule, b: Schedule): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  if (a.kind === "at" && b.kind === "at") {
    return a.atTick === b.atTick;
  }
  if (a.kind === "interval" && b.kind === "interval") {
    return a.intervalTicks === b.intervalTicks && a.startAtTick === b.startAtTick;
  }
  return false;
}
