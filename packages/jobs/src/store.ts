/**
 * The jobs store port.
 *
 * {@link JobStore} is the ONLY thing the scheduler and the outbox dispatcher
 * know about persistence. It is a pure interface here: an embedder can back
 * it with any durable store without this package importing the future
 * packages/store implementation. {@link InMemoryJobStore} is the reference
 * implementation for tests and single-process use — it is deterministic
 * (counter-based ids, Map insertion order, no Date.now(), no randomness).
 *
 * Stored concepts:
 *  - job rows: registration + the `nextDueAt` cursor;
 *  - leases: at most one live holder per job, with a monotonic epoch that
 *    acts as a fencing token for writes;
 *  - execution records: one per (jobId, fireId), idempotency + audit;
 *  - outbox: events emitted by job handlers, drained exactly-once-ish by the
 *    dispatcher via the dedupe key + dispatched marker.
 */
import { JobsError } from "./errors.ts";
import { requireTick } from "./clock.ts";
import type { Schedule } from "./schedule.ts";

// ---------------------------------------------------------------------------
// Stored shapes
// ---------------------------------------------------------------------------

/** A registered job, as the store persists it. */
export interface JobRow {
  readonly jobId: string;
  readonly schedule: Schedule;
  readonly catchUp: string;
  readonly maxCatchUpRuns: number;
  readonly leaseTicks: number;
  /** Next scheduled fire; null once a one-shot has been consumed. */
  nextDueAt: number | null;
  /**
   * fireId of an in-flight fire whose `dueAt` differs from `nextDueAt`
   * (coalesced or overflow-retained fires), null otherwise. Recovery
   * consults this before catch-up selection so a stalled record is never
   * stranded behind a newer cursor.
   */
  inFlightFireId: string | null;
  /**
   * A cursor advance that FAILED after the fire's terminal record was
   * written: the fire is settled but the stored cursor never moved, so
   * this pending value (the intended next cursor) must be written before
   * fresh catch-up selection — otherwise a restart re-derives a window the
   * terminal fire already represented. Null when no numeric advance is
   * pending. Persisted on the row so the heal survives a restart; the
   * in-memory scheduler map is only a fast mirror.
   *
   * A one-shot's CONSUMPTION (cursor -> null) is a distinct pending state:
   * `pendingCursorAdvance` is null for BOTH "no pending advance" and
   * "pending consume to null", so {@link JobRow.pendingConsume} disambiguates
   * the consume case. Without it, a peer or a restarted scheduler cannot tell
   * a failed consume from an absent pending advance, and ordinary driving
   * would re-derive and retry a one-shot whose handler already failed.
   */
  pendingCursorAdvance: number | null;
  /**
   * True when a one-shot's cursor consumption (nextDueAt -> null) failed
   * after its terminal record was written and is pending a heal. Distinct
   * from {@link JobRow.pendingCursorAdvance} being null (which alone cannot
   * tell "no pending advance" from "pending consume to null"). False on a
   * normal row and after the consume heals.
   */
  pendingConsume: boolean;
}

/** Who holds the lock on a job, until when, and with which fencing epoch. */
export interface LeaseRecord {
  readonly jobId: string;
  readonly holderId: string;
  /** Monotonic per-job counter; increments on every (re)acquisition. */
  readonly epoch: number;
  readonly acquiredAtTick: number;
  /** Exclusive upper bound: the lease is live while `tick < expiresAtTick`. */
  expiresAtTick: number;
}

/** Outcome of one scheduled fire. */
export type ExecutionStatus = "running" | "completed" | "failed";

/** Idempotency + audit record for one fire. */
export interface ExecutionRecord {
  readonly jobId: string;
  /** Unique per fire: `${jobId}#${dueAt}` (overflow records use a marker). */
  readonly fireId: string;
  /** Scheduled fire time this record belongs to. */
  readonly dueAt: number;
  status: ExecutionStatus;
  /** Missed fires coalesced into this one by the catch-up policy (0 = exact). */
  readonly missedCount: number;
  /** Fires dropped before this one by the run-all overflow cap. */
  readonly droppedBefore: number;
  /** Lease epoch at write time; null when written outside a live lease. */
  readonly epoch: number | null;
  readonly startedAtTick: number;
  finishedAtTick?: number;
  /** Attempts so far; > 1 means a previously "running" record was resumed. */
  readonly attempts: number;
  /**
   * Shape of the schedule the fire was selected under ("interval" /
   * "at"). Recovery consults it so a schedule replacement never resumes an
   * obsolete fire under the new handler; absent on records written before
   * the field existed or by direct seeding, which recovery then treats as
   * unknown provenance and leaves to the reference path.
   */
  readonly scheduleKind?: "interval" | "at";
  /**
   * The schedule's own serialized identity (same JSON the row stores), so
   * recovery can prove the record belongs to the ACTIVE schedule, not just
   * to a schedule of the same kind. Absent on records written before the
   * field existed (recovery then falls back to the kind check).
   */
  readonly scheduleIdentity?: string;
  /** Handler-provided note (English, single line). */
  resultNote?: string;
  /** First-line error message when status is "failed". */
  error?: string;
}

/** JSON-safe scalar. */
export type JsonPrimitive = string | number | boolean | null;
/** Any value that survives JSON.stringify without information loss. */
export type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue };

/** An event a job handler emitted into the outbox. */
export interface OutboxEvent {
  /** Event type, e.g. "checkin-reminder". */
  readonly kind: string;
  /** Idempotent emission key: appending the same key returns the first row. */
  readonly dedupeKey: string;
  /** Plain JSON payload; no functions, no undefined, no NaN/Infinity. */
  readonly payload: { readonly [key: string]: JsonValue };
  readonly createdAtTick: number;
  /**
   * Optional owner tag (e.g. the ladder id). A dispatcher filtered to an
   * owner delivers only rows with that tag, so several producers sharing
   * one store never route events through each other's delivery hooks.
   */
  readonly owner?: string;
}

/** An outbox row as stored, with its id and dispatch marker. */
export interface OutboxRecord extends OutboxEvent {
  readonly outboxId: string;
  dispatchedAtTick?: number;
}

// ---------------------------------------------------------------------------
// Lease request / result
// ---------------------------------------------------------------------------

export interface LeaseRequest {
  readonly jobId: string;
  readonly holderId: string;
  readonly nowTick: number;
  readonly ttlTicks: number;
}

export interface RenewRequest {
  readonly jobId: string;
  readonly holderId: string;
  readonly epoch: number;
  readonly nowTick: number;
  /** New expiry is `max(current, nowTick + ttlTicks)`. */
  readonly ttlTicks: number;
}

export interface ReleaseRequest {
  readonly jobId: string;
  readonly holderId: string;
  readonly epoch: number;
}

export type LeaseGrant = { readonly granted: true; readonly lease: LeaseRecord };

export type LeaseDenial = {
  readonly granted: false;
  /** The lease that blocked the request (still held by someone else). */
  readonly heldBy: LeaseRecord;
};

export type LeaseResult = LeaseGrant | LeaseDenial;

// ---------------------------------------------------------------------------
// Port
// ---------------------------------------------------------------------------

/** The persistence port for jobs, leases, execution records and the outbox. */
export interface JobStore {
  // jobs
  putJob(job: JobRow): void;
  getJob(jobId: string): JobRow | undefined;
  /** Jobs in registration order — the scheduler's deterministic run order. */
  listJobs(): JobRow[];

  // leases
  acquireLease(request: LeaseRequest): LeaseResult;
  renewLease(request: RenewRequest): LeaseResult;
  /**
   * Releases only when holder id AND epoch match; otherwise a no-op (false).
   * Must not throw for structurally valid input: the scheduler calls this in
   * its drain finally-block, including while a shutdown drain is settling.
   */
  releaseLease(request: ReleaseRequest): boolean;
  getLease(jobId: string): LeaseRecord | undefined;

  // execution records
  getExecution(jobId: string, fireId: string): ExecutionRecord | undefined;
  /**
   * Insert or update. Rules the port guarantees:
   *  - a terminal record (completed/failed) is never overwritten;
   *  - a write is rejected with STALE_LEASE when a DIFFERENT live lease epoch
   *    currently exists for the job (fencing).
   */
  putExecution(record: ExecutionRecord): void;
  listExecutions(jobId?: string): ExecutionRecord[];

  // outbox
  /** Appends unless the dedupe key already exists (then returns that row). */
  appendOutbox(event: OutboxEvent): OutboxRecord;
  getOutboxRecord(dedupeKey: string): OutboxRecord | undefined;
  /** Undispatched rows in insertion order; `owner` filters to that tag. */
  listUndispatchedOutbox(limit?: number, owner?: string): OutboxRecord[];
  /**
   * Number of undispatched rows WITHOUT enumerating or copying the backlog,
   * so a bounded dispatch pass can report `remaining` in O(1). An `owner`
   * filters the count to that tag, matching the dispatcher's scoping.
   */
  countUndispatchedOutbox(owner?: string): number;
  markDispatched(outboxId: string, dispatchedAtTick: number): void;
  listOutbox(): OutboxRecord[];
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

/** Validate a plain JSON value: no undefined, functions, symbols, NaN/Infinity. */
export function isPlainJson(value: unknown): value is JsonValue {
  switch (typeof value) {
    case "string":
      return true;
    case "number":
      return Number.isFinite(value);
    case "boolean":
      return true;
    case "object": {
      if (value === null) {
        return true;
      }
      if (Array.isArray(value)) {
        return value.every(isPlainJson);
      }
      const proto = Object.getPrototypeOf(value) as unknown;
      if (proto !== Object.prototype && proto !== null) {
        return false;
      }
      return Object.values(value as Record<string, unknown>).every(isPlainJson);
    }
    default:
      // undefined, function, symbol, bigint: none survive a JSON round trip.
      return false;
  }
}

function requireNonEmpty(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new JobsError("INVALID_STATE", `${label} must be a non-empty string`);
  }
  return value;
}

function requireEpoch(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new JobsError("INVALID_STATE", `${label} must be a positive integer epoch`);
  }
  return value;
}

/** True when the lease is live at the given tick (expiry is exclusive). */
export function leaseIsLive(lease: LeaseRecord, nowTick: number): boolean {
  return nowTick < lease.expiresAtTick;
}

// ---------------------------------------------------------------------------
// In-memory implementation
// ---------------------------------------------------------------------------

function pad6(n: number): string {
  return String(n).padStart(6, "0");
}

/**
 * Reference in-memory JobStore. Deterministic ids (`outbox-000001`, …),
 * Map insertion order for listing, and the fencing rules described on
 * {@link JobStore.putExecution}. Single-process only.
 */
export class InMemoryJobStore implements JobStore {
  private readonly jobs = new Map<string, JobRow>();
  private readonly leases = new Map<string, LeaseRecord>();
  private readonly executions = new Map<string, ExecutionRecord>();
  private readonly outbox = new Map<string, OutboxRecord>();
  private outboxCounter = 0;

  // jobs

  putJob(job: JobRow): void {
    requireNonEmpty(job?.jobId, "jobId");
    this.jobs.set(job.jobId, job);
  }

  getJob(jobId: string): JobRow | undefined {
    return this.jobs.get(jobId);
  }

  listJobs(): JobRow[] {
    return [...this.jobs.values()];
  }

  // leases

  acquireLease(request: LeaseRequest): LeaseResult {
    const jobId = requireNonEmpty(request?.jobId, "jobId");
    const holderId = requireNonEmpty(request.holderId, "holderId");
    const nowTick = requireTick(request.nowTick, "nowTick");
    const ttl = requireTick(request.ttlTicks, "ttlTicks");
    if (ttl < 1) {
      throw new JobsError("INVALID_STATE", "ttlTicks must be at least 1");
    }
    const existing = this.leases.get(jobId);
    if (existing !== undefined && leaseIsLive(existing, nowTick)) {
      return { granted: false, heldBy: existing };
    }
    const lease: LeaseRecord = {
      jobId,
      holderId,
      epoch: (existing?.epoch ?? 0) + 1,
      acquiredAtTick: nowTick,
      expiresAtTick: nowTick + ttl,
    };
    this.leases.set(jobId, lease);
    return { granted: true, lease };
  }

  renewLease(request: RenewRequest): LeaseResult {
    const jobId = requireNonEmpty(request?.jobId, "jobId");
    const holderId = requireNonEmpty(request.holderId, "holderId");
    const epoch = requireEpoch(request.epoch, "epoch");
    const nowTick = requireTick(request.nowTick, "nowTick");
    const ttl = requireTick(request.ttlTicks, "ttlTicks");
    if (ttl < 1) {
      throw new JobsError("INVALID_STATE", "ttlTicks must be at least 1");
    }
    const existing = this.leases.get(jobId);
    if (
      existing === undefined ||
      existing.holderId !== holderId ||
      existing.epoch !== epoch ||
      !leaseIsLive(existing, nowTick)
    ) {
      // Denied: report the lease currently in the table (a placeholder when
      // there is none at all) so the caller can see what got in the way.
      return { granted: false, heldBy: existing ?? placeholderLease(jobId) };
    }
    existing.expiresAtTick = Math.max(existing.expiresAtTick, nowTick + ttl);
    return { granted: true, lease: existing };
  }

  releaseLease(request: ReleaseRequest): boolean {
    const jobId = requireNonEmpty(request?.jobId, "jobId");
    const holderId = requireNonEmpty(request.holderId, "holderId");
    const epoch = requireEpoch(request.epoch, "epoch");
    const existing = this.leases.get(jobId);
    if (existing === undefined || existing.holderId !== holderId || existing.epoch !== epoch) {
      // A stale holder must not clobber a newer holder's lease: no-op.
      return false;
    }
    this.leases.delete(jobId);
    return true;
  }

  getLease(jobId: string): LeaseRecord | undefined {
    return this.leases.get(requireNonEmpty(jobId, "jobId"));
  }

  // execution records

  getExecution(jobId: string, fireId: string): ExecutionRecord | undefined {
    requireNonEmpty(jobId, "jobId");
    requireNonEmpty(fireId, "fireId");
    return this.executions.get(executionKey(jobId, fireId));
  }

  putExecution(record: ExecutionRecord): void {
    requireNonEmpty(record?.jobId, "jobId");
    requireNonEmpty(record.fireId, "fireId");
    const key = executionKey(record.jobId, record.fireId);
    if (record.epoch !== null && record.epoch !== undefined) {
      requireEpoch(record.epoch, "epoch");
    }
    const existing = this.executions.get(key);
    // Record-level fencing: an epoch older than the one that last wrote this
    // record is deposed, whether or not a lease is currently live. This is
    // what keeps a stalled holder from resurrecting its result after the
    // winner has already completed (and released) the fire. A deposed
    // holder's "running" write gets STALE_LEASE; a terminal write gets
    // LOST_LEASE (the fire was taken over).
    if (
      existing !== undefined &&
      record.epoch !== null &&
      record.epoch !== undefined &&
      existing.epoch !== null &&
      existing.epoch !== undefined &&
      record.epoch < existing.epoch
    ) {
      if (record.status === "running") {
        throw new JobsError(
          "STALE_LEASE",
          `execution write for ${record.jobId}/${record.fireId} carries epoch ${String(record.epoch)} ` +
            `but the record was last written by epoch ${String(existing.epoch)}`,
        );
      }
      throw new JobsError(
        "LOST_LEASE",
        `execution write for ${record.jobId}/${record.fireId} carries epoch ${String(record.epoch)} ` +
          `but the record was last written by epoch ${String(existing.epoch)}: this holder lost the fire`,
      );
    }
    if (existing !== undefined && existing.status !== "running") {
      // "completed" is immutable: idempotency depends on it. "failed" may be
      // superseded by a strictly later attempt ("running"): the cursor never
      // re-derives a failed fire on its own, so a re-derived failed fire is
      // deliberate operator intent (cursor rollback / re-registration) and
      // MUST be allowed to retry instead of being skipped forever.
      const retryOfFailed =
        existing.status === "failed" &&
        record.status === "running" &&
        record.attempts > existing.attempts;
      if (!retryOfFailed) {
        throw new JobsError(
          "INVALID_STATE",
          `execution ${record.jobId}/${record.fireId} is terminal (${existing.status}) and cannot be overwritten`,
        );
      }
    }
    // Lease-row fencing: the newest lease epoch owns the job. Any lease row
    // with a strictly newer epoch than the writer's — live or already
    // expired — means this writer was deposed. (Liveness is deliberately
    // NOT consulted: an expired-but-newer row still proves a takeover
    // happened, while an expired older row must not block the resume
    // holder.) "running" gets STALE_LEASE; a terminal write gets LOST_LEASE.
    const leaseRow = this.leases.get(record.jobId);
    if (
      leaseRow !== undefined &&
      record.epoch !== null &&
      record.epoch !== undefined &&
      record.epoch < leaseRow.epoch
    ) {
      if (record.status === "running") {
        throw new JobsError(
          "STALE_LEASE",
          `execution write for ${record.jobId}/${record.fireId} carries epoch ${String(record.epoch)} ` +
            `but job lease epoch ${String(leaseRow.epoch)} exists (holder deposed)`,
        );
      }
      throw new JobsError(
        "LOST_LEASE",
        `execution write for ${record.jobId}/${record.fireId} carries epoch ${String(record.epoch)} ` +
          `but job lease epoch ${String(leaseRow.epoch)} exists (holder deposed)`,
      );
    }
    this.executions.set(key, record);
  }

  listExecutions(jobId?: string): ExecutionRecord[] {
    const all = [...this.executions.values()];
    if (jobId === undefined) {
      return all;
    }
    return all.filter((e) => e.jobId === jobId);
  }

  // outbox

  appendOutbox(event: OutboxEvent): OutboxRecord {
    const kind = requireNonEmpty(event?.kind, "kind");
    const dedupeKey = requireNonEmpty(event.dedupeKey, "dedupeKey");
    if (
      event.payload === null ||
      typeof event.payload !== "object" ||
      Array.isArray(event.payload)
    ) {
      throw new JobsError("INVALID_OUTBOX", "payload must be a plain JSON object");
    }
    if (!isPlainJson(event.payload)) {
      throw new JobsError(
        "INVALID_OUTBOX",
        "payload must be plain JSON (no functions, undefined, NaN or Infinity)",
      );
    }
    requireTick(event.createdAtTick, "createdAtTick");
    let owner: string | undefined;
    if (event.owner !== undefined) {
      owner = requireNonEmpty(event.owner, "owner");
    }
    const existing = this.outbox.get(dedupeKey);
    if (existing !== undefined) {
      // Idempotent emission: the first row wins, duplicates are no-ops.
      return existing;
    }
    this.outboxCounter += 1;
    const record: OutboxRecord = {
      outboxId: `outbox-${pad6(this.outboxCounter)}`,
      kind,
      dedupeKey,
      payload: event.payload,
      createdAtTick: event.createdAtTick,
      ...(owner !== undefined ? { owner } : {}),
    };
    this.outbox.set(dedupeKey, record);
    return record;
  }

  getOutboxRecord(dedupeKey: string): OutboxRecord | undefined {
    return this.outbox.get(requireNonEmpty(dedupeKey, "dedupeKey"));
  }

  listUndispatchedOutbox(limit?: number, owner?: string): OutboxRecord[] {
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
      throw new JobsError("INVALID_STATE", "limit must be a non-negative integer");
    }
    if (owner !== undefined && (typeof owner !== "string" || owner.length === 0)) {
      throw new JobsError("INVALID_STATE", "owner must be a non-empty string");
    }
    const rows: OutboxRecord[] = [];
    let cap = limit === undefined ? Number.POSITIVE_INFINITY : limit;
    for (const record of this.outbox.values()) {
      if (cap <= 0) {
        break;
      }
      if (record.dispatchedAtTick === undefined) {
        if (owner !== undefined && record.owner !== owner) {
          continue;
        }
        rows.push(record);
        cap -= 1;
      }
    }
    return rows;
  }

  markDispatched(outboxId: string, dispatchedAtTick: number): void {
    requireNonEmpty(outboxId, "outboxId");
    const tick = requireTick(dispatchedAtTick, "dispatchedAtTick");
    for (const record of this.outbox.values()) {
      if (record.outboxId === outboxId) {
        record.dispatchedAtTick = tick;
        return;
      }
    }
    throw new JobsError("INVALID_STATE", `no outbox record with id ${outboxId}`);
  }

  countUndispatchedOutbox(owner?: string): number {
    if (owner !== undefined && (typeof owner !== "string" || owner.length === 0)) {
      throw new JobsError("INVALID_STATE", "owner must be a non-empty string");
    }
    let count = 0;
    for (const record of this.outbox.values()) {
      if (record.dispatchedAtTick === undefined) {
        if (owner !== undefined && record.owner !== owner) {
          continue;
        }
        count += 1;
      }
    }
    return count;
  }

  listOutbox(): OutboxRecord[] {
    return [...this.outbox.values()];
  }
}

function executionKey(jobId: string, fireId: string): string {
  // The separator keeps distinct (jobId, fireId) pairs from concatenating
  // into the same key (jobIds are arbitrary strings).
  return `${jobId} ${fireId}`;
}

function placeholderLease(jobId: string): LeaseRecord {
  return {
    jobId,
    holderId: "",
    epoch: 0,
    acquiredAtTick: 0,
    expiresAtTick: 0,
  };
}
