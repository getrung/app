/**
 * Rung job wiring: the concrete job specs the scheduler runs for one ladder.
 *
 * Four jobs, each a thin adapter from a scheduler fire to a pure evaluator
 * plus an outbox write:
 *
 *  - `checkin-reminder:<ladder>`: reminds the owner when the earliest still-
 *    funded expiry is within the lead window (or already passed). Dedupe key
 *    is per earliest-expiry, so the reminder re-arms automatically after a
 *    check-in funds a fresh ladder.
 *  - `expiry-watcher:<ladder>`: emits one event per rung that has expired
 *    while funded, deduped per (expiry, rung).
 *  - `recoverable-rungs:<ladder>`: the heir's level-triggered report — what
 *    is recoverable now and what comes due within the horizon.
 *  - `outbox-dispatch`: drains the outbox through the injected deliver hook
 *    (only created when `deliver` is provided).
 *
 * The clock ticks are BLOCK HEIGHTS for these jobs: `context.nowTick` is the
 * height the evaluators reason about. All state comes from the injected
 * ports; nothing here touches a real chain or a wall clock.
 */
import { JobsError } from "./errors.ts";
import type { JobSpec } from "./scheduler.ts";
import type { JobStore, OutboxRecord } from "./store.ts";
import { dispatchOutbox, type OutboxDeliver } from "./outbox.ts";
import {
  detectRecoverableRungs,
  evaluateCheckInReminder,
  expiryDedupeKey,
  validateRungViews,
  watchExpiries,
  type RungView,
} from "./domain.ts";

/** Ports the Rung jobs read state from. */
export interface RungJobPorts {
  /** Current rung snapshot for the ladder (plain data; see RungView). */
  readonly loadRungs: () => readonly RungView[];
  /** The store the jobs write outbox events into (and dispatch from). */
  readonly store: JobStore;
}

/** Configuration for {@link createRungJobs}. */
export interface RungJobsOptions {
  /** Stable ladder identifier, used in job ids and dedupe keys. */
  readonly ladderId: string;
  /** Reminder lead window in blocks; default 1440 (half a nominal day). */
  readonly leadBlocks?: number;
  /** Recoverable detector lookahead in blocks; default 2880 (nominal day). */
  readonly recoverableHorizonBlocks?: number;
  /** Fire intervals in ticks (blocks); defaults documented per job. */
  readonly intervals?: {
    /** check-in reminder; default 288 blocks (~1/10 nominal day). */
    readonly reminder?: number;
    /** expiry watcher; default 288 blocks. */
    readonly watcher?: number;
    /** recoverable-rung detector; default 2880 blocks (nominal day). */
    readonly recoverable?: number;
    /** outbox dispatcher; default 144 blocks. */
    readonly outbox?: number;
  };
  /**
   * Delivery hook for the outbox dispatcher. When omitted, no dispatcher job
   * is created and events stay in the outbox for an external drainer.
   */
  readonly deliver?: OutboxDeliver;
  /** Max outbox events per dispatch pass; default 64. */
  readonly outboxMaxBatch?: number;
  /** First-fire tick override; default: interval after registration. */
  readonly startAtTick?: number;
}

/** Default fire intervals, in blocks. */
export const DEFAULT_JOB_INTERVALS = {
  reminder: 288,
  watcher: 288,
  recoverable: 2880,
  outbox: 144,
} as const;

export const DEFAULT_LEAD_BLOCKS = 1440;
export const DEFAULT_RECOVERABLE_HORIZON_BLOCKS = 2880;

/**
 * Build the job specs for one ladder. Deterministic: the same inputs produce
 * the same specs, and each job's first fire is one interval after
 * registration (unless `startAtTick` is given).
 */
export function createRungJobs(
  ports: RungJobPorts,
  options: RungJobsOptions,
): JobSpec[] {
  if (typeof options?.ladderId !== "string" || options.ladderId.length === 0) {
    throw new JobsError("INVALID_JOB", "ladderId must be a non-empty string");
  }
  if (typeof ports?.loadRungs !== "function") {
    throw new JobsError("INVALID_JOB", "ports.loadRungs must be a function");
  }
  const ladder = options.ladderId;
  // Per-key defaults: a spread of a PARTIAL override object replaces the
  // defaults with `undefined` for the keys the caller left unset, so every
  // optional field is re-defaulted explicitly (`?? `) instead of trusting
  // the spread.
  const override = options.intervals ?? {};
  const intervals = {
    reminder: override.reminder ?? DEFAULT_JOB_INTERVALS.reminder,
    watcher: override.watcher ?? DEFAULT_JOB_INTERVALS.watcher,
    recoverable: override.recoverable ?? DEFAULT_JOB_INTERVALS.recoverable,
    outbox: override.outbox ?? DEFAULT_JOB_INTERVALS.outbox,
  };
  const startAt = options.startAtTick;
  const specs: JobSpec[] = [];

  // ---- check-in reminder ---------------------------------------------------
  const leadBlocks = options.leadBlocks ?? DEFAULT_LEAD_BLOCKS;
  specs.push({
    jobId: `checkin-reminder:${ladder}`,
    schedule: intervalWithStart(intervals.reminder, startAt),
    run: (ctx) => {
      const rungs = loadRungViews(ports, ladder);
      const decision = evaluateCheckInReminder(rungs, ctx.nowTick, { ladderId: ladder, leadBlocks });
      if (decision.action === "silent" || decision.dedupeKey === null) {
        return `silent:${decision.reason}`;
      }
      ports.store.appendOutbox({
        kind: "checkin-reminder",
        dedupeKey: decision.dedupeKey,
        payload: {
          ladderId: ladder,
          earliestFundedExpiry: decision.earliestFundedExpiry,
          blocksUntilExpiry: decision.blocksUntilExpiry,
          reason: decision.reason,
          nowHeight: ctx.nowTick,
        },
        createdAtTick: ctx.nowTick,
        owner: ladder,
      });
      return `reminded:${decision.reason}:earliest=${String(decision.earliestFundedExpiry)}`;
    },
  });

  // ---- expiry watcher ------------------------------------------------------
  specs.push({
    jobId: `expiry-watcher:${ladder}`,
    schedule: intervalWithStart(intervals.watcher, startAt),
    run: (ctx) => {
      const rungs = loadRungViews(ports, ladder);
      const watch = watchExpiries(rungs, ctx.nowTick);
      if (watch.expired.length === 0) {
        return "no-expired-rungs";
      }
      let emitted = 0;
      for (const rung of watch.expired) {
        ports.store.appendOutbox({
          kind: "rung-expired",
          dedupeKey: expiryDedupeKey(ladder, rung),
          payload: {
            ladderId: ladder,
            rungIndex: rung.index,
            expiryHeight: rung.expiryHeight,
            amountMicroNoid: rung.amountMicroNoid,
            nowHeight: ctx.nowTick,
          },
          createdAtTick: ctx.nowTick,
          owner: ladder,
        });
        emitted += 1;
      }
      return `emitted:${emitted}`;
    },
  });

  // ---- recoverable-rung detector --------------------------------------------
  const horizonBlocks = options.recoverableHorizonBlocks ?? DEFAULT_RECOVERABLE_HORIZON_BLOCKS;
  specs.push({
    jobId: `recoverable-rungs:${ladder}`,
    schedule: intervalWithStart(intervals.recoverable, startAt),
    run: (ctx) => {
      const rungs = loadRungViews(ports, ladder);
      const report = detectRecoverableRungs(rungs, ctx.nowTick, { horizonBlocks });
      ports.store.appendOutbox({
        kind: "recoverable-rungs",
        dedupeKey: `recoverable:${ladder}:${ctx.nowTick}`,
        payload: {
          ladderId: ladder,
          nowHeight: report.nowHeight,
          horizonHeight: report.horizonHeight,
          recoverableNowIndexes: report.recoverableNow.map((r) => r.index),
          recoverableNowAmount: report.recoverableNowAmount,
          recoverableWithinHorizonIndexes: report.recoverableWithinHorizon.map((r) => r.index),
          recoverableWithinHorizonAmount: report.recoverableWithinHorizonAmount,
        },
        createdAtTick: ctx.nowTick,
        owner: ladder,
      });
      return `now=${report.recoverableNow.length}:horizon=${report.recoverableWithinHorizon.length}`;
    },
  });

  // ---- outbox dispatcher (only with an injected deliver hook) ---------------
  // Ladder-scoped id AND owner filter: two ladders wired into one scheduler
  // (or one store) must neither overwrite each other's registration nor
  // route each other's events through the wrong delivery hook.
  if (options.deliver !== undefined) {
    const deliver = options.deliver;
    const maxBatch = options.outboxMaxBatch;
    specs.push({
      jobId: `outbox-dispatch:${ladder}`,
      schedule: intervalWithStart(intervals.outbox, startAt),
      run: async (ctx) => {
        const result = await dispatchOutbox(ports.store, deliver, {
          maxBatch,
          nowTick: ctx.nowTick,
          owner: ladder,
        });
        if (result.failed > 0) {
          return `dispatched:${result.dispatched}:failed:${result.failed}:remaining:${result.remaining}`;
        }
        return `dispatched:${result.dispatched}:remaining:${result.remaining}`;
      },
    });
  }

  return specs;
}

function intervalWithStart(interval: number, startAt: number | undefined): JobSpec["schedule"] {
  if (startAt === undefined) {
    // startAtTick 0 is deliberately in the past: firstFireOf rebases it to
    // "registration tick + interval" on every register, so a default-wired
    // job's first fire is exactly one interval after registration no matter
    // when the scheduler was constructed.
    return { kind: "interval", intervalTicks: interval, startAtTick: 0 };
  }
  return { kind: "interval", intervalTicks: interval, startAtTick: startAt };
}

function loadRungViews(ports: RungJobPorts, ladderId: string): readonly RungView[] {
  // Fail closed on malformed snapshots: a half-shaped rung must stop the job
  // (recorded as a failed fire) rather than silently skip events.
  return validateRungViews(ports.loadRungs(), `ladder ${ladderId} rungs`);
}

/** Read an outbox record by dedupe key (test/ops convenience). */
export function outboxRecord(
  store: JobStore,
  dedupeKey: string,
): OutboxRecord | undefined {
  return store.getOutboxRecord(dedupeKey);
}
