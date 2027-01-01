/**
 * Pure domain evaluators for the Rung jobs.
 *
 * These are the edge/level detectors the scheduler runs on a timer: given a
 * plain snapshot of rung states and the current block height, they decide
 * what events the jobs should emit. They are pure functions — no store, no
 * clock, no chain — and they take rungs as plain structural data
 * ({@link RungView}) so callers can hand them core/chain snapshots without
 * this package importing either.
 *
 * Semantics note (mirrors packages/core): a rung is collectable by the owner
 * strictly BEFORE its expiry height; at/after expiry the heir may recover
 * it, and for the owner it is lost. So "recoverable" here means funded AND
 * expiryHeight <= now.
 */
import { JobsError, describeValue, type JobsErrorCode } from "./errors.ts";

/** Structural view of one rung; compatible with core's RungState snapshot. */
export interface RungView {
  /** 0-based rung index within its ladder. */
  readonly index: number;
  /** Block height at which the rung expires. */
  readonly expiryHeight: number;
  /** Amount locked in this rung, in microNOID. */
  readonly amountMicroNoid: number;
  readonly status: "funded" | "closed-by-owner" | "closed-by-heir";
}

/** One rung reference inside an event or report. */
export interface RungRef {
  readonly index: number;
  readonly expiryHeight: number;
  readonly amountMicroNoid: number;
}

/** Validate the rung snapshot handed to an evaluator; throws on bad shapes. */
export function validateRungViews(
  rungs: readonly unknown[],
  label = "rungs",
): readonly RungView[] {
  if (!Array.isArray(rungs)) {
    throw new JobsError("INVALID_STATE", `${label} must be an array`);
  }
  const seen = new Set<number>();
  const out: RungView[] = [];
  for (const raw of rungs) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new JobsError("INVALID_STATE", `each ${label} entry must be an object`);
    }
    const r = raw as Record<string, unknown>;
    const index = requireNonNegativeInt(r.index, "index");
    const expiryHeight = requireNonNegativeInt(r.expiryHeight, "expiryHeight");
    const amount = requireNonNegativeInt(r.amountMicroNoid, "amountMicroNoid");
    if (
      r.status !== "funded" &&
      r.status !== "closed-by-owner" &&
      r.status !== "closed-by-heir"
    ) {
      throw new JobsError(
        "INVALID_STATE",
        `rung ${index}: status must be funded, closed-by-owner or closed-by-heir`,
      );
    }
    if (seen.has(index)) {
      throw new JobsError("INVALID_STATE", `${label} contain duplicate rung index ${index}`);
    }
    seen.add(index);
    out.push({ index, expiryHeight, amountMicroNoid: amount, status: r.status });
  }
  return out;
}

/** Safe-integer check (signed): used for computed gaps like blocksUntilExpiry. */
function requireInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new JobsError("INVALID_STATE", `${label} must be an integer, got ${describeValue(value)}`);
  }
  return value;
}

/** Non-negative safe integer: used for indexes, heights, amounts, windows. */
function requireNonNegativeInt(value: unknown, label: string): number {
  const n = requireInt(value, label);
  if (n < 0) {
    throw new JobsError("INVALID_STATE", `${label} must be >= 0, got ${describeValue(value)}`);
  }
  return n;
}

// ---------------------------------------------------------------------------
// Check-in reminder
// ---------------------------------------------------------------------------

/** Input for the check-in reminder evaluator. */
export interface ReminderConfig {
  /** Stable ladder identifier, used in the dedupe key. */
  readonly ladderId: string;
  /** Remind when the earliest funded expiry is within this many blocks. */
  readonly leadBlocks: number;
}

/** Decision of {@link evaluateCheckInReminder}. */
export interface ReminderDecision {
  readonly action: "remind" | "silent";
  readonly reason:
    /** Earliest funded expiry is at or before now: rungs are being lost. */
    | "expired-rungs-present"
    /** Earliest funded expiry is within the lead window. */
    | "within-lead-window"
    /** Nothing funded: nothing to check in. */
    | "no-funded-rungs"
    /** Earliest expiry is further out than the lead window. */
    | "outside-lead-window";
  readonly ladderId: string;
  /** Earliest expiry among FUNDED rungs; null when none are funded. */
  readonly earliestFundedExpiry: number | null;
  /** earliestFundedExpiry - nowHeight; null when none are funded. */
  readonly blocksUntilExpiry: number | null;
  /** Outbox dedupe key when reminding; null when silent. */
  readonly dedupeKey: string | null;
}

/**
 * Should the owner be reminded to check in now?
 *
 * The reminder is keyed on the ladder's earliest still-funded expiry, so the
 * dedupe key changes (re-arms) after a check-in replaces the funded rungs.
 * A negative gap (expiry already passed) still reminds, urgently: the owner
 * must check in for the remaining rungs even though the expired ones are
 * unrecoverable for them.
 */
export function evaluateCheckInReminder(
  rungs: readonly unknown[],
  nowHeight: number,
  config: ReminderConfig,
): ReminderDecision {
  const now = requireNonNegativeInt(nowHeight, "nowHeight");
  if (typeof config?.ladderId !== "string" || config.ladderId.length === 0) {
    throw new JobsError("INVALID_STATE", "ladderId must be a non-empty string");
  }
  const lead = requireNonNegativeInt(config.leadBlocks, "leadBlocks");
  const views = validateRungViews(rungs);
  const funded = views.filter((r) => r.status === "funded");
  if (funded.length === 0) {
    return {
      action: "silent",
      reason: "no-funded-rungs",
      ladderId: config.ladderId,
      earliestFundedExpiry: null,
      blocksUntilExpiry: null,
      dedupeKey: null,
    };
  }
  const earliest = funded.reduce((min, r) => Math.min(min, r.expiryHeight), Number.POSITIVE_INFINITY);
  const gap = earliest - now;
  if (gap <= 0) {
    return {
      action: "remind",
      reason: "expired-rungs-present",
      ladderId: config.ladderId,
      earliestFundedExpiry: earliest,
      blocksUntilExpiry: gap,
      dedupeKey: `checkin-reminder:${config.ladderId}:${earliest}`,
    };
  }
  if (gap <= lead) {
    return {
      action: "remind",
      reason: "within-lead-window",
      ladderId: config.ladderId,
      earliestFundedExpiry: earliest,
      blocksUntilExpiry: gap,
      dedupeKey: `checkin-reminder:${config.ladderId}:${earliest}`,
    };
  }
  return {
    action: "silent",
    reason: "outside-lead-window",
    ladderId: config.ladderId,
    earliestFundedExpiry: earliest,
    blocksUntilExpiry: gap,
    dedupeKey: null,
  };
}

// ---------------------------------------------------------------------------
// Expiry watcher (edge-triggered)
// ---------------------------------------------------------------------------

/** Output of {@link watchExpiries}. */
export interface ExpiryWatchResult {
  readonly nowHeight: number;
  /** Funded rungs whose expiry is at or before now, ordered by expiry then index. */
  readonly expired: readonly RungRef[];
}

/**
 * Which rungs are expired RIGHT NOW (funded, expiry <= now). Edge-triggering
 * happens at emission time via the per-rung dedupe key, so this evaluator
 * can be re-run at the same height without double-emitting.
 */
export function watchExpiries(
  rungs: readonly unknown[],
  nowHeight: number,
): ExpiryWatchResult {
  const now = requireNonNegativeInt(nowHeight, "nowHeight");
  const views = validateRungViews(rungs);
  const expired = views
    .filter((r) => r.status === "funded" && r.expiryHeight <= now)
    .sort(byExpiryThenIndex)
    .map(toRef);
  return { nowHeight: now, expired };
}

/** Stable per-rung dedupe key for an expiry event. */
export function expiryDedupeKey(ladderId: string, rung: RungRef): string {
  if (typeof ladderId !== "string" || ladderId.length === 0) {
    throw new JobsError("INVALID_STATE", "ladderId must be a non-empty string");
  }
  return `rung-expired:${ladderId}:${rung.expiryHeight}:${rung.index}`;
}

// ---------------------------------------------------------------------------
// Recoverable-rung detector (level-triggered report)
// ---------------------------------------------------------------------------

/** Input for {@link detectRecoverableRungs}. */
export interface RecoverableConfig {
  /** Look this many blocks past now for rungs about to become recoverable. */
  readonly horizonBlocks: number;
}

/** Output of {@link detectRecoverableRungs}. */
export interface RecoverableReport {
  readonly nowHeight: number;
  readonly horizonHeight: number;
  /** Funded rungs the HEIR can recover right now (expiry <= now). */
  readonly recoverableNow: readonly RungRef[];
  /** Funded rungs that become recoverable within the horizon (now < expiry <= horizon). */
  readonly recoverableWithinHorizon: readonly RungRef[];
  readonly recoverableNowAmount: number;
  readonly recoverableWithinHorizonAmount: number;
}

/**
 * The heir's view: which rungs can be recovered now, and which are coming up
 * within the horizon. Ordered by expiry then index so the earliest-expiring
 * rung is always reported first.
 */
export function detectRecoverableRungs(
  rungs: readonly unknown[],
  nowHeight: number,
  config: RecoverableConfig,
): RecoverableReport {
  const now = requireNonNegativeInt(nowHeight, "nowHeight");
  const horizon = requireInt(config?.horizonBlocks, "horizonBlocks");
  if (horizon < 0) {
    throw new JobsError("INVALID_STATE", "horizonBlocks must be >= 0");
  }
  const views = validateRungViews(rungs);
  const horizonHeight = now + horizon;
  if (!Number.isSafeInteger(horizonHeight)) {
    throw new JobsError(
      "INVALID_STATE",
      `horizonHeight ${now} + ${horizon} exceeds the safe integer range`,
    );
  }
  const recoverableNow: RungRef[] = [];
  const withinHorizon: RungRef[] = [];
  for (const r of views) {
    if (r.status !== "funded") {
      continue;
    }
    if (r.expiryHeight <= now) {
      recoverableNow.push(toRef(r));
    } else if (r.expiryHeight <= horizonHeight) {
      withinHorizon.push(toRef(r));
    }
  }
  recoverableNow.sort(byExpiryThenIndex);
  withinHorizon.sort(byExpiryThenIndex);
  return {
    nowHeight: now,
    horizonHeight,
    recoverableNow,
    recoverableWithinHorizon: withinHorizon,
    recoverableNowAmount: sumAmounts(recoverableNow),
    recoverableWithinHorizonAmount: sumAmounts(withinHorizon),
  };
}

// ---------------------------------------------------------------------------

function byExpiryThenIndex(a: RungRef, b: RungRef): number {
  if (a.expiryHeight !== b.expiryHeight) {
    return a.expiryHeight - b.expiryHeight;
  }
  return a.index - b.index;
}

function toRef(r: RungView): RungRef {
  return { index: r.index, expiryHeight: r.expiryHeight, amountMicroNoid: r.amountMicroNoid };
}

function sumAmounts(rungs: readonly RungRef[]): number {
  let total = 0;
  for (const r of rungs) {
    total += r.amountMicroNoid;
    if (!Number.isSafeInteger(total)) {
      throw new JobsError(
        "INVALID_STATE",
        "summed recoverable amounts exceed the safe integer range",
      );
    }
  }
  return total;
}
