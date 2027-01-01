/**
 * Rung jobs/scheduler package: public exports.
 *
 * A deterministic, zero-dependency job scheduler for Rung ladders: injected
 * clock (ticks are block heights for the Rung jobs), job leases with epoch
 * fencing, idempotent execution records, missed-run catch-up policies and
 * graceful shutdown. Persistence goes through the {@link JobStore} port;
 * {@link InMemoryJobStore} is the reference implementation. No dependency on
 * packages/core, packages/chain or packages/store.
 */
export { JobsError, type JobsErrorCode } from "./errors.ts";
export { ManualClock, requireTick, type Clock } from "./clock.ts";
export {
  atSchedule,
  dueFireCount,
  fireAtTick,
  firstFireOf,
  intervalSchedule,
  nextFireAfter,
  sameSchedule,
  validateCatchUpPolicy,
  type AtSchedule,
  type CatchUpPolicy,
  type IntervalSchedule,
  type Schedule,
} from "./schedule.ts";
export {
  InMemoryJobStore,
  isPlainJson,
  leaseIsLive,
  type ExecutionRecord,
  type ExecutionStatus,
  type JobRow,
  type JobStore,
  type JsonPrimitive,
  type JsonValue,
  type LeaseDenial,
  type LeaseGrant,
  type LeaseRecord,
  type LeaseRequest,
  type LeaseResult,
  type OutboxEvent,
  type OutboxRecord,
  type ReleaseRequest,
  type RenewRequest,
} from "./store.ts";
export {
  Scheduler,
  type FiredJob,
  type JobContext,
  type JobRunNote,
  type JobSpec,
  type RunDueResult,
  type SchedulerOptions,
} from "./scheduler.ts";
export {
  detectRecoverableRungs,
  evaluateCheckInReminder,
  expiryDedupeKey,
  validateRungViews,
  watchExpiries,
  type ExpiryWatchResult,
  type RecoverableConfig,
  type RecoverableReport,
  type ReminderConfig,
  type ReminderDecision,
  type RungRef,
  type RungView,
} from "./domain.ts";
export { dispatchOutbox, type DispatchOptions, type OutboxDeliver, type OutboxDispatchResult } from "./outbox.ts";
export {
  DEFAULT_JOB_INTERVALS,
  DEFAULT_LEAD_BLOCKS,
  DEFAULT_RECOVERABLE_HORIZON_BLOCKS,
  createRungJobs,
  outboxRecord,
  type RungJobPorts,
  type RungJobsOptions,
} from "./jobs.ts";
