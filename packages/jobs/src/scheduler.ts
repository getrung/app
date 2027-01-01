/**
 * Deterministic scheduler with an injected clock.
 *
 * Contract highlights:
 *  - Determinism: fire order is registration order for jobs and chronological
 *    order within a job; the only time source is the injected {@link Clock}.
 *    Due-fire accounting is closed-form: a huge clock jump costs the same as
 *    a small one and the missed-fire count is exact.
 *  - One-shot `runDue()` executes every fire whose scheduled time is due at
 *    the drain tick, applying each job's missed-run catch-up policy. The
 *    drain tick is captured once for SELECTION and CURSOR math; each fire
 *    reads a fresh execution tick for its lease and its handler context, so
 *    a handler that advances the clock cannot skew later fires' leases.
 *  - Lease: before a fire runs, the scheduler (re)acquires the job's lease.
 *    A live lease held by another scheduler instance means the fire is
 *    contended: it is left pending (the cursor does not advance) and retried
 *    on a later `runDue()`. The lease epoch travels with the execution record
 *    so a write from a deposed holder is fenced off by the store.
 *  - Execution guarantee: AT-LEAST-ONCE, not exactly-once. A fire has a
 *    stable `fireId` and a COMPLETED record is never re-executed, but a
 *    handler CAN run more than once for the same fire: if the completion
 *    write fails the record stays "running" and a later pass resumes it, and
 *    a lease takeover lets the resuming holder run the handler again.
 *    Handlers must therefore be replay-safe, or their external effects must
 *    deduplicate on the stable `fireId`/dedupe key. Lease fencing protects
 *    record ownership, not external side effects.
 *  - Failure: a handler that throws leaves a "failed" record; the cursor
 *    still advances, so the failed fire is not retried by ordinary driving.
 *    It is deliberately RETRIABLE when the cursor re-derives it (operator
 *    rollback or re-registration): a failed fire is an incident to resolve,
 *    not a permanent skip.
 *  - Catch-up cursor rules: an exact fire advances the cursor one interval
 *    (step); a coalesced fire jumps the cursor past the CAPTURED drain tick,
 *    since it already represents every missed fire up to that tick — fires
 *    that become due while a handler runs stay pending for the next drain.
 *  - Generations: the cursor advance only applies while the stored row still
 *    carries the schedule the fire was selected under; a mid-fire
 *    re-registration keeps its own cursor untouched. The cursor is re-read
 *    from the store before advancing so a peer scheduler's newer cursor is
 *    never moved backwards.
 *  - Shutdown: `stop()` / `shutdown()` are TERMINAL for this instance — no
 *    further fire starts, and later `runDue()` calls are inert. Recovery
 *    after a shutdown means constructing a fresh Scheduler over the same
 *    store: registration, cursor, leases and execution records all live
 *    there. `shutdown()` additionally waits for the in-flight handler to
 *    settle, so a drain never kills a half-done job.
 *
 * Reentrancy: calling `runDue()` while a fire is in flight throws — the
 * driver is expected to await each drain; the guard keeps a misbehaving
 * handler from forking the fire loop.
 */
import { JobsError } from "./errors.ts";
import { requireTick, type Clock } from "./clock.ts";
import {
  dueFireCount,
  firstFireOf,
  nextFireAfter,
  sameSchedule,
  scheduleIdentity,
  validateCatchUpPolicy,
  type CatchUpPolicy,
  type Schedule,
} from "./schedule.ts";
import type { ExecutionRecord, JobRow, JobStore, LeaseRecord } from "./store.ts";

/** What a handler may return: a short English note recorded for audit. */
export type JobRunNote = string | void;

/** Everything a handler needs for one fire. */
export interface JobContext {
  readonly jobId: string;
  readonly fireId: string;
  /** Scheduled fire time (equal to the fire's due tick). */
  readonly dueAt: number;
  /** Clock tick at execution start; for Rung jobs this is a block height. */
  readonly nowTick: number;
  /** Missed fires coalesced into this one by the catch-up policy. */
  readonly missedCount: number;
  /** Fires dropped ahead of this one by the run-all overflow cap. */
  readonly droppedBefore: number;
  /** Lease fencing token for this fire. */
  readonly epoch: number;
  readonly lease: LeaseRecord;
}

/** A job definition handed to {@link Scheduler.register}. */
export interface JobSpec {
  /** Stable identifier; also the store key for the job row and lease. */
  readonly jobId: string;
  readonly schedule: Schedule;
  /** Missed-run policy; default "coalesce". */
  readonly catchUp?: CatchUpPolicy;
  /** Cap on back-to-back catch-up fires for "run-all"; default 16. */
  readonly maxCatchUpRuns?: number;
  /** Lease time-to-live in ticks; default 60. */
  readonly leaseTicks?: number;
  readonly run: (context: JobContext) => Promise<JobRunNote> | JobRunNote;
  /**
   * Internal monotonic registration generation, set by {@link Scheduler.register}.
   * Callers pass specs WITHOUT it; the scheduler's stored copy carries it so
   * a mid-drain re-registration (even with an unchanged schedule) supersedes
   * any batch that was selected under an older registration.
   */
  readonly generation?: number;
}

/** Per-fire outcome lines inside a {@link RunDueResult}. */
export interface FiredJob {
  readonly jobId: string;
  readonly fireId: string;
  readonly dueAt: number;
  readonly missedCount: number;
  readonly note: string | undefined;
}

/** What one `runDue()` pass did, in aggregate and per fire. */
export interface RunDueResult {
  /** Fires whose handler completed successfully. */
  readonly executed: number;
  /** Fires skipped because their execution record was already completed. */
  readonly skippedAlreadyDone: number;
  /** Fires left pending because another holder owns the job lease. */
  readonly contended: number;
  /** Fires whose handler threw (recorded as failed). */
  readonly failed: number;
  /** Missed fires dropped by the run-all overflow cap. */
  readonly droppedMissed: number;
  /** Missed fires dropped by the "skip" policy (not executed, not recorded). */
  readonly skippedMissed: number;
  /** Terminal writes rejected by lease fencing (the resumed peer won). */
  readonly staleWrites: number;
  /**
   * Jobs deferred to the next drain because a mid-drain re-registration
   * changed their schedule (the snapshot row no longer matches the live
   * spec, so firing it would pair old selection with a new handler).
   */
  readonly superseded: number;
  /**
   * Fires whose terminal record was written but whose cursor advance
   * failed (a store error): the record is durable and idempotent, so the
   * next drain re-derives the same fire and skips it while healing the
   * cursor. Reported instead of aborting the whole drain.
   */
  readonly cursorDeferred: number;
  /**
   * Jobs whose processing threw a store error this pass (an error
   * boundary isolates them from the rest of the drain); each is retried
   * whole on the next drain.
   */
  readonly aborted: number;
  readonly fired: readonly FiredJob[];
}

/** Internal mutable accumulator for a {@link RunDueResult}. */
type MutableRunResult = {
  -readonly [K in keyof RunDueResult]: K extends "fired" ? FiredJob[] : RunDueResult[K];
};

function emptyResult(): MutableRunResult {
  return {
    executed: 0,
    skippedAlreadyDone: 0,
    contended: 0,
    failed: 0,
    droppedMissed: 0,
    skippedMissed: 0,
    staleWrites: 0,
    superseded: 0,
    cursorDeferred: 0,
    aborted: 0,
    fired: [],
  };
}

export interface SchedulerOptions {
  readonly clock: Clock;
  readonly store: JobStore;
  /** Lease holder id for this scheduler instance; default "scheduler". */
  readonly holderId?: string;
  /** Default lease TTL for specs that do not set one; default 60 ticks. */
  readonly defaultLeaseTicks?: number;
}

const DEFAULT_CATCH_UP: CatchUpPolicy = "coalesce";
const DEFAULT_MAX_CATCH_UP_RUNS = 16;
const DEFAULT_LEASE_TICKS = 60;
/** Hard ceiling on catch-up fires executed per pass, regardless of spec. */
const ABSOLUTE_MAX_CATCH_UP_RUNS = 1_000;

export class Scheduler {
  private readonly clock: Clock;
  private readonly store: JobStore;
  private readonly holderId: string;
  private readonly defaultLeaseTicks: number;
  private readonly specs = new Map<string, JobSpec>();
  private stopping = false;
  private inFlight = 0;
  /** fireIds whose handler is executing in THIS instance right now. */
  private readonly inFlightFires = new Set<string>();
  /**
   * (jobId, dueAt) pairs whose cursor advance FAILED after a terminal
   * record was written, mapped to the INTENDED next cursor value the
   * failed advance was about to write. Replaying the stored value (rather
   * than recomputing from the current clock) preserves the original
   * catch-up decision exactly — a coalesced fire that represented fires up
   * to tick T must heal the cursor past T, never recompute a larger window
   * from a later drain tick. Ordinary driving must not re-run those fires
   * (the failure was ours, not an operator decision), so the skip path
   * consults this map; the entry clears when the advance finally succeeds.
   * A null value means "write cursor null" (a consumed one-shot); a number
   * is the intended next cursor. Outer key = full jobId (job ids may
   * contain '#', so the dueAt is never parsed out of a concatenated key).
   */
  private readonly deferredAdvances = new Map<string, Map<string, number | null>>();
  private draining = false;
  private idleWaiters: Array<() => void> = [];

  constructor(options: SchedulerOptions) {
    if (options === null || typeof options !== "object") {
      throw new JobsError("INVALID_JOB", "scheduler options must be an object");
    }
    if (options.clock === undefined) {
      throw new JobsError("INVALID_JOB", "scheduler options.clock is required");
    }
    if (options.store === undefined) {
      throw new JobsError("INVALID_JOB", "scheduler options.store is required");
    }
    this.clock = options.clock;
    this.store = options.store;
    this.holderId = options.holderId ?? "scheduler";
    this.defaultLeaseTicks =
      options.defaultLeaseTicks === undefined
        ? DEFAULT_LEASE_TICKS
        : validateLeaseTicks(options.defaultLeaseTicks);
  }

  // ---------------------------------------------------------------- registry

  /**
   * Register (or re-register) a job. Re-registration updates the spec.
   *  - Same schedule: the existing due cursor is preserved (never moved
   *    backwards).
   *  - Changed schedule: the cursor is re-derived from the replacement —
   *    an old interval cursor must not be read as a one-shot's fire time
   *    (and vice versa).
   * A consumed one-shot cursor (null) is re-armed from the schedule — safe,
   * because the old fire's completed execution record makes a re-derived
   * fire an idempotent skip.
   */
  register(spec: JobSpec): void {
    validateSpec(spec);
    // Monotonic generation per jobId: a mid-drain re-registration must be
    // detectable by in-flight batches even when the schedule is unchanged
    // (a replacement handler must not receive fires selected for the old one).
    const previous = this.specs.get(spec.jobId);
    const nextGeneration = (previous?.generation ?? 0) + 1;
    const nowTick = this.clock.now();
    const existing = this.store.getJob(spec.jobId);
    const keepCursor =
      existing !== undefined &&
      existing.nextDueAt !== null &&
      sameSchedule(existing.schedule, spec.schedule);
    // The fresh cursor is only needed when the stored one cannot be kept:
    // computing it unconditionally would reject a perfectly valid
    // re-registration whose first fire arithmetic overflows even though the
    // RETAINED cursor and its next fire stay inside the safe range.
    const freshCursor = keepCursor ? null : firstFireOf(spec.schedule, nowTick);
    const row: JobRow = {
      jobId: spec.jobId,
      schedule: spec.schedule,
      catchUp: spec.catchUp ?? DEFAULT_CATCH_UP,
      maxCatchUpRuns: spec.maxCatchUpRuns ?? DEFAULT_MAX_CATCH_UP_RUNS,
      leaseTicks: spec.leaseTicks ?? this.defaultLeaseTicks,
      nextDueAt: keepCursor ? existing!.nextDueAt : freshCursor,
      // Keep a same-schedule in-flight reference across re-registration; a
      // changed schedule invalidates the old selection entirely. A pending
      // cursor advance survives only a same-schedule re-registration (a
      // changed schedule owns its own timeline).
      inFlightFireId: keepCursor ? (existing!.inFlightFireId ?? null) : null,
      pendingCursorAdvance: keepCursor ? (existing!.pendingCursorAdvance ?? null) : null,
      // A pending one-shot consume survives only a same-schedule
      // re-registration; a changed schedule clears it (it owns its own
      // timeline, and a one-shot replacement has its own consume path).
      pendingConsume: keepCursor ? (existing!.pendingConsume ?? false) : false,
    };
    // All persistence work (row replacement + execution invalidation) runs
    // BEFORE anything is published, and is ROLLED BACK on failure: the
    // store port has no transaction primitive, so the registration writes
    // the replacement row, invalidates the old records, and — if any step
    // throws — restores the previous row and the untouched records before
    // rethrowing. A rejected replacement therefore leaves the previous
    // registration fully live: the old spec in memory, the old row and
    // records in the store.
    const invalidation: ExecutionRecord[] = [];
    if (!keepCursor && existing !== undefined) {
      for (const record of this.store.listExecutions(spec.jobId)) {
        if (record.status === "running") {
          // A handler that is executing in THIS instance right now is not
          // invalidated: its fire was selected under the old schedule, but
          // the handler's effects are already in motion and its terminal
          // write must be allowed to land — invalidating it here would
          // fence the live attempt into a terminal "failed" overwrite
          // failure. The in-memory generation guard already stops any
          // REMAINING batch fires from running under a replacement, so the
          // in-flight one completing is the correct at-least-once outcome.
          if (this.inFlightFires.has(record.fireId)) {
            continue;
          }
          // A CHANGED schedule invalidates every other in-flight record of
          // the job: they were selected under the old timeline and must
          // never run under the replacement's handler. Each record carries
          // the serialized schedule it was selected under; recovery
          // compares provenance against the ACTIVE schedule, so an obsolete
          // record is failed here (visible, auditable) instead of being
          // executed.
          invalidation.push(record);
        }
      }
    }
    try {
      this.store.putJob(row);
      for (const record of invalidation) {
        this.store.putExecution({
          ...record,
          status: "failed",
          finishedAtTick: nowTick,
          error: `job re-registered with a changed schedule; fire ${record.fireId} was selected under the previous schedule and will not run`,
        });
      }
    } catch (err) {
      // Restore the previous visible state: the old row AND every record
      // the failure path already invalidated. A "failed" record is a
      // terminal state, so a rollback that skipped it would leave a
      // half-replaced registration whose interrupted fires were silently
      // cancelled. The rewrite is a strict attempt-continuation (attempts
      // + 1 of the failed record's own count): the store's terminal-record
      // rule allows exactly that supersession, and the restored record is
      // byte-for-byte the pre-registration record with its attempt count
      // advanced to match.
      if (existing !== undefined) {
        this.store.putJob(existing);
      }
      for (const record of invalidation) {
        this.store.putExecution({
          ...record,
          status: "running",
          attempts: record.attempts + 1,
        });
      }
      throw err;
    }
    this.specs.set(spec.jobId, { ...spec, generation: nextGeneration });
    // A changed schedule invalidates any deferred cursor advance too: the
    // stored target was computed for the OLD timeline, and healing it into
    // the replacement's cursor would move the new schedule off its own
    // fire times (e.g. a deferred 40 applied to a one-shot at 35). Same-
    // schedule re-registrations keep their deferred targets.
    if (!keepCursor) {
      this.deferredAdvances.delete(spec.jobId);
    }
  }

  // ---------------------------------------------------------------- draining

  /** Run every fire due at the current tick. */
  async runDue(): Promise<RunDueResult> {
    // The reentrancy guard must cover the ENTIRE drain, not just handler
    // execution: a synchronous handler can advance the clock to a later
    // fire's due tick and return, dropping `inFlight` to zero while the
    // drain is still between jobs — an overlapping drain there would run
    // handlers concurrently.
    if (this.draining) {
      throw new JobsError(
        "INVALID_STATE",
        "runDue called while another drain is in progress; await the first drain",
      );
    }
    if (this.inFlight > 0) {
      throw new JobsError(
        "INVALID_STATE",
        "runDue called while another fire is in flight; await the first drain",
      );
    }
    this.draining = true;
    try {
      return await this.drainDue();
    } finally {
      this.draining = false;
    }
  }

  private async drainDue(): Promise<RunDueResult> {
    const result = emptyResult();
    if (this.stopping) {
      return result;
    }
    const drainTick = this.clock.now();
    for (const listedJob of this.store.listJobs()) {
      if (this.stopping) {
        break;
      }
      // Per-job error boundary: a store failure while processing ONE job
      // must not prevent UNRELATED jobs from running — the failing job's
      // error is recorded on the result and the drain moves on. No store
      // read happens here (a failing read would escape the boundary); the
      // job is retried whole on the next drain, and the count above is the
      // visible record of the failure.
      try {
        await this.processJob(listedJob, result, drainTick);
      } catch {
        result.aborted += 1;
      }
    }
    if (this.stopping && this.inFlight === 0) {
      this.releaseIdleWaiters();
    }
    return result;
  }

  /**
   * Process ONE job for this drain (selection, recovery, catch-up
   * decisions, fires). Extracted from drainDue so a per-job error boundary
   * can isolate a failing job from the rest of the drain.
   */
  private async processJob(
    listedJob: JobRow,
    result: MutableRunResult,
    drainTick: number,
  ): Promise<void> {
    const spec = this.specs.get(listedJob.jobId);
    if (spec === undefined) {
      // A row without a live spec is inert (e.g. registered by a previous
      // process and not re-registered here).
      return;
    }
      const selectedGeneration = spec.generation ?? 0;
      // An earlier fire's handler may have re-registered ANY job (including
      // one later in this loop). Re-read the row so schedule, policy and
      // cursor reflect the CURRENT registration; a mismatch with the live
      // spec means the selection below would pair a snapshot row with a
      // replacement handler, so the job is deferred to the next drain.
      const job = this.store.getJob(listedJob.jobId);
      if (job === undefined) {
        return;
      }
      if (!sameSchedule(job.schedule, spec.schedule)) {
        result.superseded += 1;
        return;
      }
      const catchUp = validateCatchUpPolicy(job.catchUp);
      const schedule = job.schedule;

      // Recovery first: an interrupted fire can have a dueAt that differs
      // from the cursor (coalesced or overflow-retained fires), so its
      // identity is persisted on the job row and consulted BEFORE any
      // catch-up selection. Resume it under its own identity — catch-up
      // would otherwise pick a NEW fireId and strand the stalled record.
      // Fallback: the reference write itself can fail (durable store error
      // right after the running-record write), leaving a "running" record
      // with NO reference — a crash there would strand the fire, because
      // catch-up selection re-derives a different fireId. When no reference
      // names a fire, a "running" record whose lease epoch is not live is
      // resumable evidence of exactly such an interrupted fire: its holder
      // can no longer commit (the terminal write would be fenced), so the
      // record can only be cleared by resuming it.
      if (job.inFlightFireId !== null) {
        const hashAt = job.inFlightFireId.lastIndexOf("#");
        const stalledDueAt =
          hashAt === -1 ? NaN : Number(job.inFlightFireId.slice(hashAt + 1));
        if (
          Number.isSafeInteger(stalledDueAt) &&
          stalledDueAt >= 0 &&
          this.store.getExecution(job.jobId, job.inFlightFireId)?.status === "running"
        ) {
          const resumed = await this.runFire(
            spec,
            job,
            stalledDueAt,
            0,
            0,
            result,
            drainTick,
            "step",
            true,
          );
          if (!resumed) {
            // Contended or fenced: the peer that owns the lease also owns
            // this fire's terminal write and the cursor. Keep the durable
            // reference, leave the cursor untouched, and RETRY recovery on a
            // later drain — falling through to selection here could double
            // the same tick (the cursor still points at the stalled fire)
            // or, once the peer advances it, strand the "running" record
            // behind a cursor that never revisits it.
            return;
          }
          // Resumed (or idempotently skipped): the cursor moved off the
          // stalled fire, so the reference is cleared by runFire's cleanup
          // and normal selection takes over from here.
          return;
        }
        // The record is terminal or gone (a peer finished it): drop the
        // stale reference and fall through to normal selection.
        job.inFlightFireId = null;
        this.store.putJob(job);
      }
      // Reference-less recovery scan (see the fallback comment above): at
      // most one record of a job can be resumed per pass — the OLDEST
      // running one whose lease epoch is not live. A live epoch means the
      // holder may still be mid-handler (its lease is its claim), so it is
      // left alone; anything else is an interrupted attempt. The candidate
      // must also belong to the ACTIVE schedule: a schedule replacement
      // clears the in-flight reference and re-derives the cursor, so an old
      // schedule's stalled record is NOT part of the replacement's timeline
      // — resuming it would run an obsolete fire under the new handler and
      // consume the new cursor (e.g. a stalled interval-10 fire consuming
      // an interval-20 replacement's first fire). Schedule provenance comes
      // from the record's own fields: `scheduleIdentity` is the exact
      // serialized schedule the fire was selected under (two schedules of
      // the same kind differ, so the kind alone proves nothing); a record
      // without the identity but with a matching KIND predates the identity
      // field and can only have been written by a build without this scan —
      // treating it as belonging to the active schedule keeps its fire
      // recoverable instead of stranding it behind an unresumable record.
      const activeIdentity = scheduleIdentity(schedule);
      const interrupted = this.store
        .listExecutions(job.jobId)
        .filter(
          (e) =>
            e.status === "running" &&
            (e.scheduleIdentity === undefined
              ? e.scheduleKind === undefined || e.scheduleKind === schedule.kind
              : e.scheduleIdentity === activeIdentity) &&
            (e.epoch === null ||
              e.epoch === undefined ||
              (() => {
                const lease = this.store.getLease(job.jobId);
                // Liveness is judged at the CURRENT tick, not the stale
                // drain tick: an earlier job's handler can advance the
                // clock, and a record whose lease is live at the drain tick
                // may be dead at "now". The drain tick stays for due-fire
                // SELECTION (the cursor math that decides what is due);
                // lease liveness is a fresh-time question.
                return !(
                  lease !== undefined &&
                  lease.epoch === e.epoch &&
                  lease.expiresAtTick > this.clock.now()
                );
              })()),
        )
        .sort((a, b) => a.dueAt - b.dueAt)[0];
      if (interrupted !== undefined) {
        const resumed = await this.runFire(
          spec,
          job,
          interrupted.dueAt,
          0,
          0,
          result,
          drainTick,
          "step",
          true,
        );
        // The same stand-down logic as the reference path: on contention the
        // cursor is untouched, so the stalled record is retried next drain.
        return;
      }

      // Heal a deferred cursor advance BEFORE any new catch-up selection:
      // a terminal fire's cursor write failed last drain, so the stored
      // cursor still sits at that fire. Selecting a new catch-up window
      // from the stale cursor would re-represent fires the completed
      // execution already covered (e.g. a coalesced fire with
      // missedCount=3 re-collapsed with a fresh, larger count). The heal
      // replays the INTENDED cursor value captured at defer time. A heal
      // that fails again is NON-FATAL to the drain: this job is skipped
      // for the rest of the pass (its cursor may not select a window) and
      // the marker stays for the next drain — unrelated jobs still run.
      if (
        this.jobDeferredAdvance(job.jobId) ||
        job.pendingCursorAdvance !== null ||
        job.pendingConsume
      ) {
        const healed = this.healDeferredAdvances(job, result);
        if (!healed) {
          return;
        }
      }

      const count = dueFireCount(schedule, job.nextDueAt, drainTick);
      if (count === 0 || job.nextDueAt === null) {
        return;
      }

      if (catchUp === "skip") {
        // Skip MISSED fires only. A fire due exactly at the drain tick is on
        // time and must still run, otherwise a job drained exactly at each
        // deadline would never execute at all.
        const lastDueAt =
          schedule.kind === "at"
            ? job.nextDueAt
            : job.nextDueAt === null
            ? null
            : job.nextDueAt + (count - 1) * schedule.intervalTicks;
        if (lastDueAt !== null && lastDueAt === drainTick) {
          let skippedHere = 0;
          if (schedule.kind === "at") {
            const ran = await this.runFire(spec, job, lastDueAt, 0, 0, result, drainTick, "step");
            if (ran) {
              skippedHere = count - 1;
            }
          } else {
            // The on-time fire carries the collapsed missed count; the
            // cursor jumps past the drain tick ("coalesce" mode). The skip
            // count applies only when the fire actually ran: a contended
            // attempt leaves all four fires pending and reports no skip.
            const ran = await this.runFire(
              spec,
              job,
              lastDueAt,
              count - 1,
              0,
              result,
              drainTick,
              "coalesce",
            );
            if (ran) {
              skippedHere = count - 1;
            }
          }
          result.skippedMissed += skippedHere;
          return;
        }
        // Everything due was missed: drop it all, wait for the first
        // strictly future fire. The cursor write is an OWNERSHIP decision —
        // it discards fires another holder may still be deciding about — so
        // it is made under the lease like every other cursor advance. The
        // skipped count is only applied when the write actually happened: a
        // contended drain leaves every missed fire pending and reports no
        // skip.
        const leaseAttempt = this.store.acquireLease({
          jobId: job.jobId,
          holderId: this.holderId,
          nowTick: this.clock.now(),
          ttlTicks: job.leaseTicks,
        });
        if (leaseAttempt.granted) {
          try {
            const current = this.store.getJob(job.jobId);
            if (current !== undefined && sameSchedule(current.schedule, schedule)) {
              // The skip target is derived from the CURRENT row's cursor
              // (re-read under the lease), not from the pre-lease
              // selection snapshot: a peer that advanced the cursor between
              // our selection and our lease acquisition owns that decision,
              // and the skipped count describes only what THIS write skips.
              const skippedNow = dueFireCount(schedule, current.nextDueAt, drainTick);
              if (skippedNow > 0 && current.nextDueAt !== null) {
                current.nextDueAt = nextFireAfter(schedule, current.nextDueAt, drainTick);
                this.store.putJob(current);
                result.skippedMissed += skippedNow;
              }
            }
          } finally {
            this.store.releaseLease({
              jobId: job.jobId,
              holderId: this.holderId,
              epoch: leaseAttempt.lease.epoch,
            });
          }
        } else {
          result.contended += 1;
        }
        return;
      }
      if (catchUp === "coalesce" && count > 1) {
        // count > 1 implies an interval schedule (a one-shot counts at most
        // one fire); fail closed instead of casting if a stored row ever
        // disagrees with that invariant.
        if (schedule.kind !== "interval") {
          throw new JobsError(
            "INVALID_STATE",
            `job ${job.jobId}: coalesced catch-up requires an interval schedule`,
          );
        }
        const missed = count - 1;
        const cursor = job.nextDueAt;
        const dueAt = cursor + (count - 1) * schedule.intervalTicks;
        if (!Number.isSafeInteger(dueAt)) {
          throw new JobsError(
            "INVALID_TIME",
            `coalesced fire of job ${job.jobId} exceeds the safe integer range`,
          );
        }
        await this.runFire(spec, job, dueAt, missed, 0, result, drainTick, "coalesce");
        return;
      }
      // "run-all" (and the single-fire case of every policy): execute each
      // due fire in chronological order, up to the overflow cap. The kept
      // list is bounded by the cap, so memory stays bounded even for a
      // million-fire window; the dropped rest is counted, never truncated
      // silently.
      const cap = Math.min(
        Math.max(1, requireTick(job.maxCatchUpRuns, "maxCatchUpRuns")),
        ABSOLUTE_MAX_CATCH_UP_RUNS,
      );
      const dropped = Math.max(0, count - cap);
      let firstKeptIndex = 0;
      // The cursor anchors the fire sequence once the job has advanced past
      // startAtTick: fire k (relative to the cursor) is cursor + k*interval.
      // A one-shot has a single fire, exactly at its cursor (count is 1, so
      // only fireAt(0) is reachable for it).
      const cursor = job.nextDueAt;
      const interval = schedule.kind === "interval" ? schedule.intervalTicks : 0;
      const fireAt = (k: number): number => {
        const dueAt = schedule.kind === "at" ? cursor : cursor + k * interval;
        if (!Number.isSafeInteger(dueAt)) {
          throw new JobsError(
            "INVALID_TIME",
            `fire ${k} of job ${job.jobId} exceeds the safe integer range`,
          );
        }
        return dueAt;
      };
      if (dropped > 0) {
        firstKeptIndex = dropped;
        // `droppedMissed` is applied only when the batch provably owns the
        // cursor (first successful fire below): a contended pass leaves the
        // cursor — and every supposedly dropped fire — fully executable.
      }
      // The overflow AUDIT is deferred until the batch provably owns the
      // cursor: the first successful fire advances it past the dropped
      // range. Writing it earlier would record fires as dropped that a
      // contended pass leaves perfectly executable (the cursor stays
      // unchanged when the lease is denied, so a later pass — possibly with
      // a larger cap — can still run every one of them).
      let overflowWritten = false;
      let dropCounted = false;
      const writeOverflowAudit = (): void => {
        if (overflowWritten || dropped <= 0) {
          return;
        }
        overflowWritten = true;
        const firstKept = fireAt(dropped);
        const overflowFireId = `overflow#${job.jobId}#${firstKept}`;
        if (this.store.getExecution(job.jobId, overflowFireId) === undefined) {
          // Write once: a second contended pass at the same cursor must not
          // crash trying to overwrite the first audit record.
          this.store.putExecution({
            jobId: job.jobId,
            fireId: overflowFireId,
            dueAt: firstKept,
            status: "completed",
            missedCount: 0,
            droppedBefore: dropped,
            epoch: null,
            startedAtTick: drainTick,
            finishedAtTick: drainTick,
            attempts: 1,
            resultNote: `catch-up overflow: dropped ${dropped} missed fire(s) older than tick ${firstKept}`,
          });
        }
      };
      for (let k = firstKeptIndex; k < count; k++) {
        if (this.stopping) {
          break;
        }
        // A handler can re-register ANY job mid-drain, and a PEER can advance
        // the cursor between our fires (its catch-up decision may have
        // dropped fires we still hold). Re-check the live row before each
        // remaining fire: a changed schedule defers the batch, a re-registered
        // handler (same schedule or not) must not receive fires selected for
        // the old one — the generation caught at selection is the tiebreaker —
        // and a fire whose dueAt is already behind the live cursor is no
        // longer pending.
        const current = this.store.getJob(job.jobId);
        const liveGeneration = this.specs.get(job.jobId)?.generation ?? 0;
        if (
          current === undefined ||
          !sameSchedule(current.schedule, schedule) ||
          liveGeneration !== selectedGeneration
        ) {
          result.superseded += 1;
          break;
        }
        const dueAt = fireAt(k);
        if (current.nextDueAt === null || dueAt < current.nextDueAt) {
          result.superseded += 1;
          break;
        }
        // The first kept fire carries the overflow count in its context and
        // record; later kept fires were selected normally (0).
        const droppedBefore = k === firstKeptIndex && dropped > 0 ? dropped : 0;
        const ran = await this.runFire(
          spec,
          job,
          dueAt,
          0,
          droppedBefore,
          result,
          drainTick,
          "step",
        );
        if (!ran) {
          // Lease contention or lost fencing: leave this (and later) fires
          // pending for the next pass rather than continuing a batch whose
          // ownership or selection is no longer ours. The overflow audit is
          // NOT written: without an owned, advanced cursor the dropped
          // fires are still executable and must not be described as gone.
          break;
        }
        writeOverflowAudit();
        if (!dropCounted) {
          dropCounted = true;
          result.droppedMissed += dropped;
        }
      }
  }

  // ---------------------------------------------------------------- shutdown

  /**
   * Forbid starting any further fire. In-flight work keeps running until it
   * settles. Terminal: this scheduler instance stays stopped.
   */
  stop(): void {
    this.stopping = true;
    if (this.inFlight === 0) {
      this.releaseIdleWaiters();
    }
  }

  /** Stop this instance and wait until no handler is still running. */
  async shutdown(): Promise<void> {
    this.stop();
    if (this.inFlight === 0) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  /** True between a stop request and full idle. */
  get isShuttingDown(): boolean {
    return this.stopping && this.inFlight > 0;
  }

  /** True once a stop has been requested (terminal for this instance). */
  get isStopped(): boolean {
    return this.stopping;
  }

  // ---------------------------------------------------------------- internals

  /**
   * Execute one fire. Returns false when the lease was contended (nothing
   * ran, cursor untouched). The cursor advances only after the fire has
   * settled, so a crash mid-handler is retried on the next pass by cursor
   * re-derivation, guarded by the execution record.
   *
   * `cursorMode`:
   *  - "step": next cursor = dueAt + interval (exact fires);
   *  - "coalesce": on success the cursor jumps past the CAPTURED drain tick
   *    (this fire represented every missed one up to it); on contention
   *    nothing advances;
   *  - "none": the caller already set the final cursor (overflow path).
   */
  private async runFire(
    spec: JobSpec,
    rowAtSelection: JobRow,
    dueAt: number,
    missedCount: number,
    droppedBefore: number,
    result: MutableRunResult,
    drainTick: number,
    cursorMode: "step" | "none" | "coalesce",
    resume = false,
  ): Promise<boolean> {
    // Fresh execution tick: earlier fires in this drain may have advanced
    // the clock, and lease liveness must be judged at "now", not at the
    // stale drain tick.
    const executionTick = this.clock.now();
    // Peek at the CURRENT lease row BEFORE acquiring: an acquisition that
    // takes over an expired row REPLACES it, and the displaced epoch's
    // liveness is exactly the evidence the running-record guard below needs
    // (a clock that jumped past a live holder's TTL leaves its lease
    // expired-but-unreplaced — or replaced by THIS acquisition, which would
    // otherwise erase the evidence that the holder may still be live).
    const leaseBefore = this.store.getLease(rowAtSelection.jobId);
    const leaseResult = this.store.acquireLease({
      jobId: rowAtSelection.jobId,
      holderId: this.holderId,
      nowTick: executionTick,
      ttlTicks: rowAtSelection.leaseTicks,
    });
    if (!leaseResult.granted) {
      result.contended += 1;
      return false;
    }
    const lease = leaseResult.lease;
    const fireId = `${rowAtSelection.jobId}#${dueAt}`;
    // All post-acquisition reads (getExecution/getLease) happen inside a
    // guarded block: a thrown store error must release the lease we just
    // acquired before propagating to the per-job error boundary, otherwise the
    // job stays locked behind our held-but-orphaned lease until its TTL
    // expires and no peer can retry it. Branches that fall through to the
    // running-record write (the `resuming` path and the deliberate retry) keep
    // the lease — the finally here only releases on a throw, never on the
    // fall-through paths, so it never double-releases with the cleanup at the
    // handler's finally block.
    const existing = (() => {
      try {
        return this.store.getExecution(rowAtSelection.jobId, fireId);
      } catch (err) {
        this.store.releaseLease({
          jobId: rowAtSelection.jobId,
          holderId: this.holderId,
          epoch: lease.epoch,
        });
        throw err;
      }
    })();
    if (existing !== undefined && existing.status === "running") {
      // Another execution of this same fire is recorded as in flight. It is
      // ours to resume ONLY when the CALLER selected it for recovery: the
      // durable in-flight reference on the job row names this fireId AND
      // this pass reached the fire through the recovery branch (`resume`),
      // or the running record is OUR OWN attempt continuing after a failed
      // terminal write (its epoch is ours). Every other path to a "running"
      // record — a peer whose lease lapsed mid-handler, a clock that jumped
      // past its TTL while its handler was still awaiting, a plain race
      // between two schedulers, or a shared per-job reference naming a fire
      // a peer selected — has NO durable proof that the first attempt is
      // finished: its handler may be mid-flight right now, and running it
      // again would double-execute its effects. Stand down instead: leave
      // the record, the cursor, and the reference untouched, and let a
      // later drain retry — the recovery branch resumes the stalled fire,
      // or the live holder finishes and the fire idempotently skips.
      // The discriminator between "a peer is executing this fire right now"
      // and "the recorded attempt is dead": whether the record's lease
      // epoch is still LIVE at this execution tick. A LIVE epoch means the
      // holder may still be mid-handler — the lease is the only durable
      // claim it has, so a resume must wait it out. An epoch whose lease is
      // expired (or gone, or superseded) is a holder that can never commit
      // (its terminal write would be fenced with LOST_LEASE), so its fire's
      // only way forward is a resume. Liveness — not supersession — is the
      // right test: a takeover that REPLACED the lease row without
      // executing the fire must not permanently block the recovery resume
      // (the record is still the only witness that the fire ever ran).
      const recordLease = (() => {
        try {
          return this.store.getLease(rowAtSelection.jobId);
        } catch (err) {
          this.store.releaseLease({
            jobId: rowAtSelection.jobId,
            holderId: this.holderId,
            epoch: lease.epoch,
          });
          throw err;
        }
      })();
      // The record's epoch lease is "live" when the row we just displaced
      // (or found) carries that epoch and had liveness left at this tick —
      // that holder may still be mid-handler despite the lapsed TTL.
      const effectiveLease = leaseBefore ?? recordLease;
      const recordEpochLive =
        existing.epoch !== null &&
        existing.epoch !== undefined &&
        effectiveLease !== undefined &&
        effectiveLease.epoch === existing.epoch &&
        effectiveLease.expiresAtTick > executionTick;
      const ownEpoch = existing.epoch !== null && existing.epoch === lease.epoch;
      // A `resume` call is an explicit recovery selection: the caller has
      // already established that the record is an interrupted attempt
      // (either the durable reference named it, or the reference-less scan
      // found a running record whose epoch lease is dead — that scan runs
      // only when no reference exists, which is exactly the state a failed
      // reference write leaves behind). Requiring the reference again here
      // would deadlock the scan's recovery: the reference's absence is why
      // this path exists.
      const resuming =
        (resume && !recordEpochLive) || ownEpoch;
      if (!resuming) {
        this.store.releaseLease({
          jobId: rowAtSelection.jobId,
          holderId: this.holderId,
          epoch: lease.epoch,
        });
        result.contended += 1;
        return false;
      }
    }
    if (existing !== undefined && existing.status === "completed") {
      // Already executed (possibly by a peer or a previous process):
      // idempotent skip, handler not invoked.
      this.store.releaseLease({
        jobId: rowAtSelection.jobId,
        holderId: this.holderId,
        epoch: lease.epoch,
      });
      this.advanceCursorDeferring(rowAtSelection, dueAt, cursorMode, drainTick, result);
      result.skippedAlreadyDone += 1;
      return true;
    }
    if (existing !== undefined && existing.status === "failed") {
      // A failed fire is re-derivable ONLY by deliberate intent (cursor
      // rollback or re-registration). But a cursor write that failed after
      // the failed record was written leaves the cursor pointing at the
      // fire — ordinary driving would then re-run a handler whose first
      // attempt threw, with no operator in the loop. A deferred advance we
      // recorded for THIS fire marks that exact case: skip WITHOUT
      // re-running and retry the advance (healing the cursor). Any other
      // re-derivation of a failed fire is deliberate operator intent and
      // still retries, exactly as documented.
      if (this.mapFor(rowAtSelection.jobId).has(String(dueAt))) {
        // Deferred-skip path only: the cursor advance heals and the fire is
        // NOT re-run here, so release the lease this acquisition holds. A
        // DELIBERATE retry (the fall-through below) keeps the lease — its
        // fenced running-record write and handler run need ownership, and the
        // handler's own finally block releases the lease at the end.
        // Releasing before the retry would let a peer take the lease and
        // double-run the fire, or let the store fence every retry write.
        this.store.releaseLease({
          jobId: rowAtSelection.jobId,
          holderId: this.holderId,
          epoch: lease.epoch,
        });
        this.advanceCursorDeferring(rowAtSelection, dueAt, cursorMode, drainTick, result);
        result.skippedAlreadyDone += 1;
        return true;
      }
      // Deliberate re-derivation: fall through to the retry path (the
      // failed record is superseded by a strictly later attempt). The lease
      // stays held through the running-record write and handler; the
      // handler's finally block releases it.
    }
    const record: ExecutionRecord = {
      jobId: rowAtSelection.jobId,
      fireId,
      dueAt,
      status: "running",
      // A resumed running record keeps its ORIGINAL catch-up metadata: the
      // resume call may not know the collapsed counts (recovery path). The
      // schedule's full identity travels with the record so recovery can
      // prove the record belongs to the ACTIVE schedule — a same-kind
      // replacement has a different identity and must not resume it.
      scheduleKind: existing?.status === "running" ? existing.scheduleKind : rowAtSelection.schedule.kind,
      scheduleIdentity:
        existing?.status === "running"
          ? existing.scheduleIdentity
          : scheduleIdentity(rowAtSelection.schedule),
      missedCount: existing?.status === "running" ? existing.missedCount : missedCount,
      droppedBefore: existing?.status === "running" ? existing.droppedBefore : droppedBefore,
      epoch: lease.epoch,
      startedAtTick: executionTick,
      attempts: (existing?.attempts ?? 0) + 1,
    };
    try {
      this.store.putExecution(record);
    } catch (err) {
      this.store.releaseLease({
        jobId: rowAtSelection.jobId,
        holderId: this.holderId,
        epoch: lease.epoch,
      });
      if (isStaleLease(err)) {
        // A newer lease epoch exists (e.g. a peer took over after our last
        // fire's lease expired mid-write window). Stand down cleanly.
        result.staleWrites += 1;
        return false;
      }
      throw err;
    }

    // Persist the in-flight reference BEFORE the handler starts, so recovery
    // can find this fire even when its dueAt differs from the cursor
    // (coalesced / overflow-retained fires). A failure here must not strand
    // the fire: the record is already "running" and the lease is still ours,
    // so release the lease and re-throw — a record without a reference and
    // without a live lease would be invisible to recovery (it only resumes
    // fires the durable reference names) and a one-shot would be blocked
    // forever after the failed reference write.
    try {
      this.markInFlight(rowAtSelection.jobId, fireId, true);
    } catch (err) {
      try {
        this.store.releaseLease({
          jobId: rowAtSelection.jobId,
          holderId: this.holderId,
          epoch: lease.epoch,
        });
      } catch {
        // The lease TTL expires on its own; the rethrow below still reports
        // the reference failure that aborted the fire.
      }
      throw err;
    }

    this.inFlight += 1;
    this.inFlightFires.add(fireId);
    // Handler outcome is captured, NOT handled, inside the try: a store
    // error on a TERMINAL write must propagate without being misrecorded as
    // a handler failure (a "failed" record is retriable and would double-run
    // a handler whose effects already happened). A separate flag records
    // failure — `throw undefined` / `Promise.reject()` leave `handlerError`
    // undefined but MUST still count as failures.
    let handlerError: unknown;
    let handlerFailed = false;
    let note: string | undefined;
    try {
      const returned = await spec.run({
        jobId: rowAtSelection.jobId,
        fireId,
        dueAt,
        nowTick: executionTick,
        missedCount: record.missedCount,
        droppedBefore: record.droppedBefore,
        epoch: lease.epoch,
        lease,
      });
      if (typeof returned === "string") {
        note = returned;
      }
    } catch (err) {
      handlerError = err;
      handlerFailed = true;
    }
    try {
      if (!handlerFailed) {
        const finished: ExecutionRecord = {
          ...record,
          status: "completed",
          finishedAtTick: this.clock.now(),
          resultNote: note ?? record.resultNote,
        };
        try {
          this.store.putExecution(finished);
        } catch (err) {
          if (isStaleLease(err) || isLostLease(err)) {
            // A peer with a newer lease epoch took over this fire and owns
            // the terminal record; our write would resurrect stale state.
            // The peer also owns the cursor — and may have dropped the REST
            // of this batch — so stop using the old selection entirely.
            result.staleWrites += 1;
            result.fired.push({ jobId: rowAtSelection.jobId, fireId, dueAt, missedCount: record.missedCount, note: undefined });
            return false;
          }
          // Not a fencing error: propagate WITHOUT a failed record. The
          // record stays "running" and a later pass resumes the fire.
          throw err;
        }
        result.executed += 1;
        result.fired.push({
          jobId: rowAtSelection.jobId,
          fireId,
          dueAt,
          missedCount: record.missedCount,
          note: finished.resultNote,
        });
        this.advanceCursorDeferring(rowAtSelection, dueAt, cursorMode, drainTick, result);
      } else {
        const failure: ExecutionRecord = {
          ...record,
          status: "failed",
          finishedAtTick: this.clock.now(),
          error: firstLine(handlerError),
        };
        try {
          this.store.putExecution(failure);
        } catch (writeErr) {
          if (isStaleLease(writeErr) || isLostLease(writeErr)) {
            // As above: a peer owns this fire and the cursor; stop the batch.
            result.staleWrites += 1;
            return false;
          }
          throw writeErr;
        }
        result.failed += 1;
        result.fired.push({
          jobId: rowAtSelection.jobId,
          fireId,
          dueAt,
          missedCount: record.missedCount,
          note: undefined,
        });
        this.advanceCursorDeferring(rowAtSelection, dueAt, cursorMode, drainTick, result);
      }
    } finally {
      this.inFlight -= 1;
      this.inFlightFires.delete(fireId);
      // Nested cleanup: an error clearing the durable reference must never
      // skip the lease release, and a lease-release error must never skip
      // notifying shutdown waiters (a pending shutdown() would never settle).
      try {
        this.markInFlight(rowAtSelection.jobId, fireId, false);
      } catch {
        // The in-flight reference is advisory (recovery also probes the
        // record at the cursor); cleanup continues regardless.
      }
      try {
        this.store.releaseLease({
          jobId: rowAtSelection.jobId,
          holderId: this.holderId,
          epoch: lease.epoch,
        });
      } catch {
        // The lease TTL expires on its own; cleanup continues.
      } finally {
        if (this.stopping && this.inFlight === 0) {
          this.releaseIdleWaiters();
        }
      }
    }
    return true;
  }

  /**
   * Persist or clear the job's durable in-flight fire reference. Recovery
   * consults this before catch-up selection, so an interrupted fire whose
   * dueAt differs from the cursor (coalesced / overflow-retained) is never
   * stranded. Setting overwrites a peer's stale reference (the lease
   * guarantees one live holder per job); clearing only removes OUR id.
   */
  private markInFlight(jobId: string, fireId: string, set: boolean): void {
    const current = this.store.getJob(jobId);
    if (current === undefined) {
      return;
    }
    if (set) {
      if (current.inFlightFireId !== fireId) {
        current.inFlightFireId = fireId;
        this.store.putJob(current);
      }
      return;
    }
    // Clear only when the record is no longer "running": a failed terminal
    // write leaves it running, and that is exactly the state recovery must
    // be able to find via this reference.
    if (current.inFlightFireId === fireId) {
      const record = this.store.getExecution(jobId, fireId);
      if (record === undefined || record.status !== "running") {
        current.inFlightFireId = null;
        this.store.putJob(current);
      }
    }
  }

  /**
   * Move the due cursor past `dueAt`, re-reading the CURRENT row from the
   * store first:
   *  - a re-registration that changed the schedule owns its own cursor —
   *    this fire (selected under the old schedule) must not touch it;
   *  - a peer scheduler's newer cursor is never moved backwards (max wins);
   *  - "step": one interval past the fire; "coalesce": past the captured
   *    drain tick (NOT the post-handler clock); "none": caller-managed.
   * A one-shot schedule has no next fire: the cursor becomes null.
   */
  /**
   * advanceCursor with a degrade-not-abort contract: a cursor-write
   * failure after a terminal record must not abort the drain (the fire
   * itself is durably settled — completed is immutable, failed is
   * recorded — and the next drain re-derives the same fire from the
   * un-advanced cursor and idempotently skips it, healing the cursor).
   * Count the deferral so operators can see the stall instead of
   * experiencing a silent drain abort.
   */
  private advanceCursorDeferring(
    rowAtSelection: JobRow,
    dueAt: number,
    cursorMode: "step" | "none" | "coalesce",
    drainTick: number,
    result: MutableRunResult,
  ): void {
    const jobAdvances = this.mapFor(rowAtSelection.jobId);
    const intended = this.intendedCursor(rowAtSelection, dueAt, cursorMode, drainTick);
    try {
      this.advanceCursor(rowAtSelection, dueAt, cursorMode, drainTick);
      jobAdvances.delete(String(dueAt));
    } catch {
      // The record is terminal and durable; the failed advance is retried
      // by the next drain (which re-derives the same fire from the
      // un-advanced cursor and skips it via the deferred-advance guard),
      // replaying the INTENDED cursor value captured above. Every cursor
      // mode except "none" has a cursor value to defer (a one-shot's
      // intended value is null = "consume"); "none" does nothing. The
      // pending value is persisted on the job row so the heal survives a
      // restart; a write failure here is swallowed (the in-memory marker
      // still drives the heal; a durable row write that fails is the same
      // store being down).
      if (cursorMode !== "none") {
        jobAdvances.set(String(dueAt), intended);
        // The durable copy is best-effort: a failure here (the same store
        // being down) must NOT escape this method and turn a settled fire's
        // deferred advance into a drain-wide abort — the in-memory marker
        // above already drives the heal on the next drain. Counting the
        // deferral BEFORE the (best-effort) persistence keeps the
        // degrade-not-abort contract honest regardless of whether the row
        // write lands.
        result.cursorDeferred += 1;
        // A one-shot's consume (intended === null) is persisted via the
        // pendingConsume tag: pendingCursorAdvance alone is null for BOTH
        // "no pending advance" and "pending consume to null", so a peer or a
        // restarted scheduler could not tell them apart and would re-derive
        // (and retry) a one-shot whose handler already failed. The tag makes
        // the deferred consume durable and unambiguous.
        const isConsume = intended === null;
        try {
          const row = this.store.getJob(rowAtSelection.jobId);
          if (
            row !== undefined &&
            (row.pendingCursorAdvance !== intended ||
              row.pendingConsume !== isConsume)
          ) {
            row.pendingCursorAdvance = intended;
            row.pendingConsume = isConsume;
            this.store.putJob(row);
          }
        } catch {
          // The in-memory marker still heals the cursor next drain; the
          // durable copy is only a restart-safety mirror of it.
        }
      } else {
        result.cursorDeferred += 1;
      }
    }
  }

  /** This job's deferred-advance sub-map, keyed by the exact jobId. */
  private mapFor(jobId: string): Map<string, number | null> {
    let m = this.deferredAdvances.get(jobId);
    if (m === undefined) {
      m = new Map();
      this.deferredAdvances.set(jobId, m);
    }
    return m;
  }

  /**
   * The cursor value an advance WOULD write, computed before the write so
   * a failed advance can be replayed exactly. Null = no cursor work (a
   * one-shot's consumed cursor is written by the advance itself and needs
   * no replay: the record is terminal and the row's null cursor is already
   * the correct healed state once the write succeeds).
   */
  private intendedCursor(
    rowAtSelection: JobRow,
    dueAt: number,
    mode: "step" | "none" | "coalesce",
    drainTick: number,
  ): number | null {
    if (mode === "none") {
      return null;
    }
    const schedule = rowAtSelection.schedule;
    if (schedule.kind === "at") {
      // A consumed one-shot's cursor write is part of the advance: the
      // replay must write cursor null (represented as null here, never a
      // non-integer sentinel that could leak into a store row).
      return null;
    }
    if (mode === "coalesce") {
      return nextFireAfter(schedule, dueAt, drainTick);
    }
    const next = dueAt + schedule.intervalTicks;
    return Number.isSafeInteger(next) ? next : null;
  }

  /**
   * Drop deferred-advance markers for a job that a later successful cursor
   * advance has already moved PAST: once the cursor is beyond the marked
   * fire, the ordinary selection can never re-derive it, so a stale marker
   * would only be able to suppress a future DELIBERATE retry (operator
   * cursor rollback) of that failed fire.
   */
  /** True when the job has at least one deferred cursor advance. */
  private jobDeferredAdvance(jobId: string): boolean {
    const m = this.deferredAdvances.get(jobId);
    return m !== undefined && m.size > 0;
  }

  /**
   * Retry every deferred cursor advance of a job before fresh selection.
   * The replay writes the INTENDED cursor value captured at defer time, so
   * a healed cursor never re-represents fires a terminal record already
   * accounted for (a coalesced fire heals past its own window, never to a
   * larger window recomputed from the current tick). A still-failing heal
   * is NON-FATAL to the drain: the marker is retained for the next drain
   * and this job is skipped for the rest of this pass (its stale cursor
   * could re-represent the healed window), while UNRELATED jobs still run.
   */
  private healDeferredAdvances(
    job: JobRow,
    result: MutableRunResult,
  ): boolean {
    const jobId = job.jobId;
    // A durable pending value (e.g. after a restart, where the in-memory
    // map is empty) is folded into the map so the same heal path covers
    // it. The key is the pending VALUE, not a fire's dueAt: this entry is
    // heal-only (the heal runs before any selection and always moves the
    // cursor past the deferred fire, so no skip guard ever consults it).
    // A pending one-shot consume is tagged separately (pendingConsume),
    // because pendingCursorAdvance is null for both "no pending advance"
    // and "pending consume to null" — the tag makes the consume durable.
    const durable = job.pendingCursorAdvance;
    const durableConsume = job.pendingConsume;
    if (durable !== null) {
      this.mapFor(jobId).set(String(durable), durable);
    } else if (durableConsume) {
      this.mapFor(jobId).set("consume", null);
    }
    const m = this.deferredAdvances.get(jobId);
    if (m === undefined || (m.size === 0 && durable === null && !durableConsume)) {
      return true;
    }
    for (const [dueKey, intended] of [...m.entries()]) {
      const current = this.store.getJob(jobId);
      if (current === undefined) {
        m.delete(dueKey);
        continue;
      }
      // Monotonic heal: never move the cursor backwards, and a null target
      // consumes a one-shot regardless of the current cursor. When the
      // cursor has already advanced past a deferred target (a later fire
      // succeeded after the deferral), the durable marker is stale: clear it
      // off the row so it is not re-imported on every later drain, and so an
      // operator rollback to retry the failed fire is not blocked by a
      // marker whose target the cursor already satisfied. A failure to
      // persist the clear is non-fatal (the in-memory entry is deleted; the
      // durable marker is re-imported and re-cleared next drain).
      if (current.nextDueAt !== null && intended !== null && intended <= current.nextDueAt) {
        if (
          current.pendingCursorAdvance !== null ||
          current.pendingConsume
        ) {
          current.pendingCursorAdvance = null;
          current.pendingConsume = false;
          try {
            this.store.putJob(current);
          } catch {
            // Best-effort: the in-memory delete below still stops this pass
            // from re-applying a satisfied target; the durable clear retries
            // on the next drain when the marker is re-imported.
          }
        }
        m.delete(dueKey);
        continue;
      }
      current.nextDueAt = intended;
      current.pendingCursorAdvance = null;
      current.pendingConsume = false;
      try {
        this.store.putJob(current);
        m.delete(dueKey);
      } catch {
        m.set(dueKey, intended);
        current.pendingCursorAdvance = intended;
        current.pendingConsume = intended === null;
        result.cursorDeferred += 1;
        // Heal failed: leave the marker (and its durable copy) and signal
        // "skip this job this pass" so an unrelated job's cursor decision
        // does not run from this job's stale cursor.
        return false;
      }
    }
    return true;
  }

  private pruneDeferredAdvances(jobId: string, newCursor: number | null): void {
    const m = this.deferredAdvances.get(jobId);
    if (m === undefined) {
      return;
    }
    if (newCursor === null) {
      m.clear();
      return;
    }
    for (const [dueKey, intended] of [...m.entries()]) {
      // A later successful advance moved the cursor past this deferred
      // fire: ordinary selection can no longer re-derive it, and keeping
      // the marker would only suppress a future deliberate retry.
      if (intended === null) {
        continue;
      }
      if (Number.isSafeInteger(intended) && intended <= newCursor) {
        m.delete(dueKey);
      }
    }
  }

  private advanceCursor(
    rowAtSelection: JobRow,
    dueAt: number,
    mode: "step" | "none" | "coalesce",
    drainTick: number,
  ): void {
    if (mode === "none") {
      return;
    }
    const schedule = rowAtSelection.schedule;
    const current = this.store.getJob(rowAtSelection.jobId);
    if (current === undefined || !sameSchedule(current.schedule, schedule)) {
      return;
    }
    let next: number | null;
    if (schedule.kind === "at") {
      next = null; // consumed
    } else if (mode === "coalesce") {
      next = nextFireAfter(schedule, dueAt, drainTick);
    } else {
      next = dueAt + schedule.intervalTicks;
      if (!Number.isSafeInteger(next)) {
        throw new JobsError(
          "INVALID_TIME",
          `the next fire after tick ${dueAt} exceeds the safe integer range`,
        );
      }
    }
    if (next === null) {
      current.nextDueAt = null;
    } else if (current.nextDueAt === null || next > current.nextDueAt) {
      current.nextDueAt = next;
    }
    this.store.putJob(current);
    this.pruneDeferredAdvances(rowAtSelection.jobId, current.nextDueAt);
  }

  private releaseIdleWaiters(): void {
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) {
      resolve();
    }
  }
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

function validateSpec(spec: JobSpec): void {
  if (spec === null || typeof spec !== "object") {
    throw new JobsError("INVALID_JOB", "job spec must be an object");
  }
  if (typeof spec.jobId !== "string" || spec.jobId.length === 0) {
    throw new JobsError("INVALID_JOB", "jobId must be a non-empty string");
  }
  if (typeof spec.run !== "function") {
    throw new JobsError("INVALID_JOB", `job ${spec.jobId}: run must be a function`);
  }
  if (spec.schedule === undefined || spec.schedule === null) {
    throw new JobsError("INVALID_JOB", `job ${spec.jobId}: schedule is required`);
  }
  if (spec.schedule.kind === "interval") {
    requireTick(spec.schedule.intervalTicks, "intervalTicks");
    if (spec.schedule.intervalTicks < 1) {
      throw new JobsError("INVALID_JOB", "intervalTicks must be at least 1");
    }
    requireTick(spec.schedule.startAtTick, "startAtTick");
  } else if (spec.schedule.kind === "at") {
    requireTick(spec.schedule.atTick, "atTick");
  } else {
    throw new JobsError("INVALID_JOB", `job ${spec.jobId}: unknown schedule kind`);
  }
  if (spec.catchUp !== undefined) {
    validateCatchUpPolicy(spec.catchUp);
  }
  if (spec.maxCatchUpRuns !== undefined) {
    const n = requireTick(spec.maxCatchUpRuns, "maxCatchUpRuns");
    if (n < 1) {
      throw new JobsError("INVALID_JOB", "maxCatchUpRuns must be at least 1");
    }
  }
  if (spec.leaseTicks !== undefined) {
    validateLeaseTicks(spec.leaseTicks);
  }
}

function validateLeaseTicks(value: number): number {
  const n = requireTick(value, "leaseTicks");
  if (n < 1) {
    throw new JobsError("INVALID_JOB", "leaseTicks must be at least 1");
  }
  return n;
}

/**
 * First line of an unknown error, for the execution record's `error` field.
 * Conversion itself must never throw: a thrown null-prototype object has no
 * valueOf/Symbol.toPrimitive (String() raises TypeError), and Error.message
 * can be a non-string, so BOTH conversions happen inside the guarded block.
 */
function firstLine(err: unknown): string {
  let text: string;
  try {
    text = String(err instanceof Error ? err.message : err);
  } catch {
    text = "handler threw an unprintable value";
  }
  const newline = text.indexOf("\n");
  return newline === -1 ? text : text.slice(0, newline);
}

function isStaleLease(err: unknown): boolean {
  return err instanceof JobsError && err.code === "STALE_LEASE";
}

function isLostLease(err: unknown): boolean {
  return err instanceof JobsError && err.code === "LOST_LEASE";
}
