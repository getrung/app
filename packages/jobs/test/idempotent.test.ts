import test from "node:test";
import assert from "node:assert/strict";

import { ManualClock } from "../src/clock.ts";
import { Scheduler, type JobSpec } from "../src/scheduler.ts";
import { InMemoryJobStore, type JobStore } from "../src/store.ts";
import { intervalSchedule } from "../src/schedule.ts";
import { JobsError } from "../src/errors.ts";

function intervalSpec(jobId: string, calls: string[], extra: Partial<JobSpec> = {}): JobSpec {
  return {
    jobId,
    schedule: intervalSchedule(10, 10),
    run: async (ctx) => {
      calls.push(ctx.fireId);
      return `ran:${ctx.fireId}`;
    },
    ...extra,
  };
}

test("runDue twice at the same tick: the second pass skips, handler runs once", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  const calls: string[] = [];
  scheduler.register(intervalSpec("j", calls));

  clock.advanceTo(10);
  const first = await scheduler.runDue();
  assert.equal(first.executed, 1);
  const second = await scheduler.runDue();
  assert.deepEqual(
    [second.executed, second.skippedAlreadyDone],
    [0, 0],
  );
  assert.deepEqual(calls, ["j#10"]);
});

test("a completed fire is not re-executed when the cursor re-derives it", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  const calls: string[] = [];
  scheduler.register(intervalSpec("j", calls));
  clock.advanceTo(10);
  await scheduler.runDue(); // fire j#10 completed, cursor at 20

  // Force the cursor back to the completed fire (simulates a rollback or a
  // bug in a peer): the completed record must make the re-derived fire an
  // idempotent skip, NOT a second handler invocation.
  const row = store.getJob("j");
  assert.ok(row);
  store.putJob({ ...row, nextDueAt: 10 });
  const result = await scheduler.runDue();
  assert.equal(result.executed, 0);
  assert.equal(result.skippedAlreadyDone, 1);
  assert.deepEqual(calls, ["j#10"]);
});

test("idempotency survives a scheduler restart over a shared store", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const first = new Scheduler({ clock, store, holderId: "proc-1" });
  const calls1: string[] = [];
  first.register(intervalSpec("j", calls1));
  clock.advanceTo(10);
  await first.runDue();

  // "Restart": a brand-new scheduler instance over the same store and clock.
  const second = new Scheduler({ clock, store, holderId: "proc-2" });
  const calls2: string[] = [];
  second.register(intervalSpec("j", calls2));
  const result = await second.runDue();
  // The cursor already moved to 20, so nothing is due at tick 10 — and the
  // completed record would catch it even if the cursor were rewound.
  assert.equal(result.executed, 0);
  clock.advanceTo(20);
  const next = await second.runDue();
  assert.equal(next.executed, 1);
  assert.deepEqual(calls1, ["j#10"]);
  assert.deepEqual(calls2, ["j#20"]);
});

test("a failed fire is recorded, skipped by ordinary driving, retriable by re-derivation", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  let boom = true;
  scheduler.register({
    jobId: "j",
    schedule: intervalSchedule(10, 10),
    catchUp: "run-all",
    run: async () => {
      if (boom) {
        throw new Error("handler exploded\n  at deeper frame");
      }
      return "ok-now";
    },
  });

  // Drain at 20: both fires fail while the handler is broken.
  clock.advanceTo(20);
  const failed = await scheduler.runDue();
  assert.equal(failed.failed, 2);
  const record = store.getExecution("j", "j#20");
  assert.equal(record?.status, "failed");
  assert.equal(record?.error, "handler exploded", "only the first error line is stored");
  assert.equal(store.getJob("j")?.nextDueAt, 30, "cursor advances past the failed fires");

  // Ordinary driving: fire 30 runs; the failed fire is not retried.
  boom = false;
  clock.advanceTo(30);
  const recovered = await scheduler.runDue();
  assert.equal(recovered.executed, 1);
  assert.equal(recovered.failed, 0);
  assert.equal(store.getExecution("j", "j#20")?.status, "failed");

  // Deliberate re-derivation (operator rolled the cursor back after fixing
  // the handler): both failed fires retry; attempts increment; both complete;
  // the already-completed fire 30 is still an idempotent skip.
  const row = store.getJob("j");
  assert.ok(row);
  store.putJob({ ...row, nextDueAt: 10 });
  const retry = await scheduler.runDue();
  assert.deepEqual(
    [retry.executed, retry.skippedAlreadyDone],
    [2, 1],
  );
  for (const fireId of ["j#10", "j#20"]) {
    const retried = store.getExecution("j", fireId);
    assert.equal(retried?.status, "completed", fireId);
    assert.equal(retried?.attempts, 2, fireId);
    assert.equal(retried?.resultNote, "ok-now", fireId);
  }
});

test("a completed fire is never re-executed even when the cursor is rolled back", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  const calls: string[] = [];
  scheduler.register(intervalSpec("j", calls));
  clock.advanceTo(10);
  await scheduler.runDue();

  const row = store.getJob("j");
  assert.ok(row);
  store.putJob({ ...row, nextDueAt: 10 });
  const result = await scheduler.runDue();
  assert.equal(result.executed, 0);
  assert.equal(result.skippedAlreadyDone, 1);
  assert.deepEqual(calls, ["j#10"]);
});

test("an unprintable thrown value still yields a failed record and a live drain", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  scheduler.register({
    jobId: "j",
    schedule: intervalSchedule(10, 10),
    run: () => {
      throw Object.create(null); // String() on this throws TypeError
    },
  });
  clock.advanceTo(10);
  const result = await scheduler.runDue();
  assert.equal(result.failed, 1);
  const record = store.getExecution("j", "j#10");
  assert.equal(record?.status, "failed");
  assert.equal(record?.error, "handler threw an unprintable value");
  // The drain itself completed normally: the next job would still run.
  assert.equal(result.fired.length, 1);
});

test("a terminal-write store error is NOT misrecorded as a handler failure", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const boom = new JobsError("INVALID_STATE", "simulated store outage on terminal write");
  let failNextCompleted = true;
  const flaky: JobStore = {
    putJob: (job) => store.putJob(job),
    getJob: (id) => store.getJob(id),
    listJobs: () => store.listJobs(),
    acquireLease: (req) => store.acquireLease(req),
    renewLease: (req) => store.renewLease(req),
    releaseLease: (req) => store.releaseLease(req),
    getLease: (id) => store.getLease(id),
    getExecution: (jobId, fireId) => store.getExecution(jobId, fireId),
    putExecution: (record) => {
      if (record.status === "completed" && failNextCompleted) {
        failNextCompleted = false;
        throw boom; // handler effects already happened; the write fails
      }
      store.putExecution(record);
    },
    listExecutions: (jobId) => store.listExecutions(jobId),
    appendOutbox: (event) => store.appendOutbox(event),
    getOutboxRecord: (key) => store.getOutboxRecord(key),
    listUndispatchedOutbox: (limit, owner) => store.listUndispatchedOutbox(limit, owner),
    countUndispatchedOutbox: () => store.countUndispatchedOutbox(),
    markDispatched: (id, tick) => store.markDispatched(id, tick),
    listOutbox: () => store.listOutbox(),
  };

  const scheduler = new Scheduler({ clock, store: flaky });
  scheduler.register({
    jobId: "j",
    schedule: intervalSchedule(10, 10),
    run: async () => "ok",
  });
  clock.advanceTo(10);
  // The terminal write fails: the drain absorbs the error into its result
  // (per-job error boundary), and the record must remain "running"
  // (resumable), never "failed".
  const failedPass = await scheduler.runDue();
  assert.equal(failedPass.aborted, 1, "the store error is reported on the result");
  const record = store.getExecution("j", "j#10");
  assert.equal(record?.status, "running");
  assert.equal(record?.attempts, 1);

  // Recovery: the fire is re-derived from the untouched cursor and resumes
  // (attempts 2), completing with the handler's own note.
  const recovered = await scheduler.runDue();
  assert.equal(recovered.executed, 1);
  const resumed = store.getExecution("j", "j#10");
  assert.equal(resumed?.status, "completed");
  assert.equal(resumed?.attempts, 2);
  assert.equal(resumed?.resultNote, "ok");
});

test("a stalled running record is recovered before any catch-up selection", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const boom = new JobsError("INVALID_STATE", "simulated store outage on terminal write");
  let failNextCompleted = true;
  const flaky: JobStore = {
    putJob: (job) => store.putJob(job),
    getJob: (id) => store.getJob(id),
    listJobs: () => store.listJobs(),
    acquireLease: (req) => store.acquireLease(req),
    renewLease: (req) => store.renewLease(req),
    releaseLease: (req) => store.releaseLease(req),
    getLease: (id) => store.getLease(id),
    getExecution: (jobId, fireId) => store.getExecution(jobId, fireId),
    putExecution: (record) => {
      if (record.status === "completed" && failNextCompleted) {
        failNextCompleted = false;
        throw boom;
      }
      store.putExecution(record);
    },
    listExecutions: (jobId) => store.listExecutions(jobId),
    appendOutbox: (event) => store.appendOutbox(event),
    getOutboxRecord: (key) => store.getOutboxRecord(key),
    listUndispatchedOutbox: (limit, owner) => store.listUndispatchedOutbox(limit, owner),
    countUndispatchedOutbox: (owner) => store.countUndispatchedOutbox(owner),
    markDispatched: (id, tick) => store.markDispatched(id, tick),
    listOutbox: () => store.listOutbox(),
  };
  const scheduler = new Scheduler({ clock, store: flaky });
  const seen: string[] = [];
  scheduler.register({
    jobId: "j",
    schedule: intervalSchedule(10, 10),
    run: async (ctx) => {
      seen.push(`${ctx.fireId}@${ctx.nowTick}`);
      return "ok";
    },
  });

  clock.advanceTo(10);
  // Completion write fails: record stays "running", cursor stays at 10.
  const failedPass = await scheduler.runDue();
  assert.equal(failedPass.aborted, 1, "the store error is reported on the result");
  assert.equal(store.getExecution("j", "j#10")?.status, "running");

  // Clock advances PAST the stalled fire before the next drain: recovery
  // must resume j#10 (same identity, attempts 2), NOT select j#20.
  clock.advanceTo(25);
  const recovered = await scheduler.runDue();
  assert.deepEqual(seen, ["j#10@10", "j#10@25"]);
  const record = store.getExecution("j", "j#10");
  assert.equal(record?.status, "completed");
  assert.equal(record?.attempts, 2);
  assert.equal(store.getJob("j")?.nextDueAt, 20, "cursor advances one interval from the resumed fire");
});

test("recovery of a stalled fire survives lease contention and still resumes later", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store, holderId: "recovery" });
  const calls: string[] = [];
  scheduler.register({
    jobId: "j",
    schedule: intervalSchedule(10, 10),
    run: async (ctx) => {
      calls.push(ctx.fireId);
      return "ok";
    },
  });

  // Crash-mid-handler state: a "running" record and the durable in-flight
  // reference. A PEER holds the lease at recovery time.
  store.putJob({
    jobId: "j",
    schedule: intervalSchedule(10, 10),
    catchUp: "coalesce",
    maxCatchUpRuns: 16,
    leaseTicks: 60,
    nextDueAt: 10,
    inFlightFireId: "j#10",
    pendingCursorAdvance: null,
    pendingConsume: false,
  });
  store.putExecution({
    jobId: "j",
    fireId: "j#10",
    dueAt: 10,
    status: "running",
    missedCount: 0,
    droppedBefore: 0,
    epoch: 1,
    startedAtTick: 5,
    attempts: 1,
  });
  store.acquireLease({ jobId: "j", holderId: "peer", nowTick: 25, ttlTicks: 100 });

  clock.advanceTo(30);
  const contended = await scheduler.runDue();
  assert.equal(contended.executed, 0);
  assert.equal(contended.contended, 1, "the recovery attempt is counted as contended");
  // Nothing was lost: the reference stays, the record stays "running", and
  // the cursor is untouched — a later drain retries the SAME fire identity.
  assert.equal(store.getJob("j")?.inFlightFireId, "j#10");
  assert.equal(store.getExecution("j", "j#10")?.status, "running");
  assert.equal(store.getJob("j")?.nextDueAt, 10);

  // The peer's lease expires; recovery resumes j#10 under its own identity.
  clock.advanceTo(200);
  const resumed = await scheduler.runDue();
  assert.equal(resumed.executed, 1);
  assert.deepEqual(calls, ["j#10"]);
  const record = store.getExecution("j", "j#10");
  assert.equal(record?.status, "completed");
  assert.equal(record?.attempts, 2);
  assert.equal(store.getJob("j")?.inFlightFireId, null);
});

test("a handler returning a note has it recorded verbatim", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  scheduler.register({
    jobId: "j",
    schedule: intervalSchedule(10, 10),
    run: async () => "did the thing",
  });
  clock.advanceTo(10);
  await scheduler.runDue();
  assert.equal(store.getExecution("j", "j#10")?.resultNote, "did the thing");
});

test("runDue reentrancy is rejected while a fire is in flight", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  scheduler.register({
    jobId: "j",
    schedule: intervalSchedule(10, 10),
    run: () => gate,
  });
  clock.advanceTo(10);
  const drain = scheduler.runDue();
  await Promise.resolve();
  await assert.rejects(() => scheduler.runDue(), (err: unknown) => {
    assert.ok(err instanceof Error);
    assert.match(err.message, /in flight|drain is in progress/);
    return true;
  });
  release();
  const result = await drain;
  assert.equal(result.executed, 1);
});
