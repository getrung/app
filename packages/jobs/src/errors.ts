/**
 * Typed error codes for the Rung jobs/scheduler package.
 *
 * All errors thrown by this package carry a stable `code` so callers can
 * branch without string matching, matching the convention of packages/core
 * and packages/chain.
 */

/** Base error for the jobs package. */
export class JobsError extends Error {
  readonly code: JobsErrorCode;

  constructor(code: JobsErrorCode, message: string) {
    super(message);
    this.name = "JobsError";
    this.code = code;
  }
}

/** Discriminated union of every error code this package can emit. */
export type JobsErrorCode =
  /** Clock moved backwards, or a non-integer / negative time was used. */
  | "INVALID_TIME"
  /** Malformed job specification (id, schedule, handler, catch-up knobs). */
  | "INVALID_JOB"
  /** Malformed outbox event (kind, dedupe key or payload is not plain JSON). */
  | "INVALID_OUTBOX"
  /** Store misuse: illegal record transition or malformed record. */
  | "INVALID_STATE"
  /** A write arrived from a lease holder whose epoch is no longer current. */
  | "STALE_LEASE"
  /** A terminal write (completed/failed) was attempted from a deposed holder. */
  | "LOST_LEASE";

/**
 * Render a rejected value for an error message without ever throwing: the
 * rejected value is arbitrary (it is what failed validation), so String()
 * on it is not safe — a null-prototype object has no valueOf or
 * Symbol.toPrimitive and String() raises TypeError, masking the typed
 * validation error with an unrelated one. JSON.stringify covers most
 * shapes and has no such trap; anything it cannot serialize is labeled
 * rather than rendered.
 */
export function describeValue(value: unknown): string {
  try {
    const text = JSON.stringify(value);
    if (typeof text === "string") {
      return text;
    }
  } catch {
    // Fall through to the placeholder (e.g. a cyclic structure).
  }
  return "[unprintable value]";
}
