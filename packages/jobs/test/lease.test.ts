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

test("acquireLease grants a free lease with epoch 1", () => {
  const store = new InMemoryJobStore();
  const result = store.acquireLease({ jobId: "j", holderId: "a", nowTick: 10, ttlTicks: 5 });
  assert.ok(result.granted);
  assert.equal(result.lease.epoch, 1);
  assert.equal(result.lease.holderId, "a");
  assert.equal(result.lease.expiresAtTick, 15);
});

test("lease contention: a second holder is denied while the first is live", () => {
  const store = new InMemoryJobStore();
  store.acquireLease({ jobId: "j", holderId: "a", nowTick: 10, ttlTicks: 5 });
  const denied = store.acquireLease({ jobId: "j", holderId: "b", nowTick: 14, ttlTicks: 5 });
  assert.ok(!denied.granted);
  assert.equal(denied.heldBy.holderId, "a");
  assert.equal(denied.heldBy.epoch, 1);
  // expiry is exclusive: at tick 15 the lease is gone
  const after = store.acquireLease({ jobId: "j", holderId: "b", nowTick: 15, ttlTicks: 5 });
  assert.ok(after.granted);
  assert.equal(after.lease.epoch, 2, "epoch increments on re-acquisition");
});

test("renew by the holder extends the lease; renew by another holder is denied", () => {
  const store = new InMemoryJobStore();
  const granted = store.acquireLease({ jobId: "j", holderId: "a", nowTick: 10, ttlTicks: 5 });
  assert.ok(granted.granted);
  const ok = store.renewLease({ jobId: "j", holderId: "a", epoch: 1, nowTick: 12, ttlTicks: 20 });
  assert.ok(ok.granted);
  assert.equal(ok.lease.expiresAtTick, 32);
  const denied = store.renewLease({ jobId: "j", holderId: "b", epoch: 1, nowTick: 12, ttlTicks: 20 });
  assert.ok(!denied.granted);
  const staleEpoch = store.renewLease({ jobId: "j", holderId: "a", epoch: 99, nowTick: 12, ttlTicks: 20 });
  assert.ok(!staleEpoch.granted);
});

test("release by the correct holder removes the lease; a stale holder's release is a no-op", () => {
  const store = new InMemoryJobStore();
  store.acquireLease({ jobId: "j", holderId: "a", nowTick: 0, ttlTicks: 100 });
  assert.equal(store.releaseLease({ jobId: "j", holderId: "b", epoch: 1 }), false);
  assert.ok(store.getLease("j"), "wrong-holder release must not clobber the lease");
  assert.equal(store.releaseLease({ jobId: "j", holderId: "a", epoch: 1 }), true);
  assert.equal(store.getLease("j"), undefined);
});

test("scheduler contended fire is left pending and retried after the lease frees", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store, holderId: "sched-1" });
  const calls: string[] = [];
  scheduler.register(intervalSpec("j", calls));

  store.acquireLease({ jobId: "j", holderId: "sched-2", nowTick: 0, ttlTicks: 100 });
  clock.advanceTo(10);
  const contended = await scheduler.runDue();
  assert.deepEqual(
    [contended.executed, contended.contended],
    [0, 1],
  );
  assert.deepEqual(calls, []);
  assert.equal(store.getJob("j")?.nextDueAt, 10, "cursor must not advance on contention");

  store.releaseLease({ jobId: "j", holderId: "sched-2", epoch: 1 });
  const retried = await scheduler.runDue();
  assert.equal(retried.executed, 1);
  assert.deepEqual(calls, ["j#10"]);
  assert.equal(store.getJob("j")?.nextDueAt, 20);
});

test("scheduler releases the job lease after each fire", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store, holderId: "sched-1" });
  const calls: string[] = [];
  scheduler.register(intervalSpec("j", calls));
  clock.advanceTo(10);
  await scheduler.runDue();
  assert.equal(store.getLease("j"), undefined);
});

test("epoch fencing: a deposed holder cannot overwrite the record", () => {
  const store = new InMemoryJobStore();
  // Holder A (epoch 1) starts a fire; its lease expires; holder B takes over.
  store.acquireLease({ jobId: "j", holderId: "a", nowTick: 0, ttlTicks: 10 });
  store.putExecution({
    jobId: "j",
    fireId: "j#0",
    dueAt: 0,
    status: "running",
    missedCount: 0,
    droppedBefore: 0,
    epoch: 1,
    startedAtTick: 0,
    attempts: 1,
  });
  const b = store.acquireLease({ jobId: "j", holderId: "b", nowTick: 10, ttlTicks: 10 });
  assert.ok(b.granted);
  assert.equal(b.lease.epoch, 2);

  // A's "running" overwrite is STALE_LEASE; a terminal write is LOST_LEASE.
  assert.throws(
    () =>
      store.putExecution({
        jobId: "j",
        fireId: "j#0",
        dueAt: 0,
        status: "running",
        missedCount: 0,
        droppedBefore: 0,
        epoch: 1,
        startedAtTick: 0,
        attempts: 2,
      }),
    (err: unknown) => err instanceof JobsError && err.code === "STALE_LEASE",
  );
  assert.throws(
    () =>
      store.putExecution({
        jobId: "j",
        fireId: "j#0",
        dueAt: 0,
        status: "completed",
        missedCount: 0,
        droppedBefore: 0,
        epoch: 1,
        startedAtTick: 0,
        attempts: 1,
      }),
    (err: unknown) => err instanceof JobsError && err.code === "LOST_LEASE",
  );

  // B (current epoch) may write the running record and then complete it.
  store.putExecution({
    jobId: "j",
    fireId: "j#0",
    dueAt: 0,
    status: "running",
    missedCount: 0,
    droppedBefore: 0,
    epoch: 2,
    startedAtTick: 10,
    attempts: 2,
  });
  store.putExecution({
    jobId: "j",
    fireId: "j#0",
    dueAt: 0,
    status: "completed",
    missedCount: 0,
    droppedBefore: 0,
    epoch: 2,
    startedAtTick: 10,
    attempts: 2,
    finishedAtTick: 10,
  });
  assert.equal(store.getExecution("j", "j#0")?.attempts, 2);
});

test("terminal records are immutable, even from the current epoch", () => {
  const store = new InMemoryJobStore();
  store.acquireLease({ jobId: "j", holderId: "a", nowTick: 0, ttlTicks: 100 });
  store.putExecution({
    jobId: "j",
    fireId: "j#0",
    dueAt: 0,
    status: "completed",
    missedCount: 0,
    droppedBefore: 0,
    epoch: 1,
    startedAtTick: 0,
    attempts: 1,
  });
  assert.throws(
    () =>
      store.putExecution({
        jobId: "j",
        fireId: "j#0",
        dueAt: 0,
        status: "completed",
        missedCount: 0,
        droppedBefore: 0,
        epoch: 1,
        startedAtTick: 0,
        attempts: 2,
      }),
    (err: unknown) => err instanceof JobsError && err.code === "INVALID_STATE",
  );
});

test("cross-scheduler takeover: the deposed holder's write loses, the resume wins", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const a = new Scheduler({ clock, store, holderId: "sched-a" });
  const b = new Scheduler({ clock, store, holderId: "sched-b" });
  const callsA: string[] = [];
  const callsB: string[] = [];
  const gate: { resolve: () => void } = { resolve: () => {} };
  const blocked = new Promise<void>((resolve) => {
    gate.resolve = resolve;
  });
  const spec: JobSpec = {
    jobId: "j",
    schedule: intervalSchedule(10, 10),
    leaseTicks: 5,
    run: async (ctx) => {
      if (ctx.epoch === 1) {
        callsA.push(ctx.fireId);
        await blocked; // holder A stalls mid-handler
        return "a-done";
      }
      callsB.push(ctx.fireId);
      return "b-done";
    },
  };
  a.register(spec);
  b.register(spec);

  clock.advanceTo(10);
  const drainA = a.runDue();
  // A holds epoch 1 and is stalled mid-handler; wait until the handler has
  // actually started (microtask-count independent), then move the clock past
  // its lease TTL (acquired at 10, ttl 5 -> dead at 15) so scheduler B can
  // take over the same fire.
  for (let i = 0; i < 200 && store.getExecution("j", "j#10") === undefined; i++) {
    await Promise.resolve();
  }
  assert.ok(store.getExecution("j", "j#10"), "scheduler A must have claimed the fire");
  clock.advanceTo(15);
  const resumed = await b.runDue();
  assert.equal(resumed.executed, 1, "scheduler B resumes the stalled fire");
  assert.deepEqual(callsB, ["j#10"]);
  assert.equal(resumed.fired[0]?.note, "b-done");

  // B's record must show attempts 2 (resume of A's attempt 1).
  assert.equal(store.getExecution("j", "j#10")?.attempts, 2);
  assert.equal(store.getExecution("j", "j#10")?.status, "completed");

  // Now let A finish: its terminal write must be fenced off (its epoch is
  // older than the record's), and it must stand down cleanly.
  gate.resolve();
  const resultA = await drainA;
  assert.equal(resultA.staleWrites, 1);
  assert.equal(resultA.executed, 0);
  // The winning record stays B's.
  assert.equal(store.getExecution("j", "j#10")?.resultNote, "b-done");
});

test("resume of a crashed running record keeps attempts monotonic", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store, holderId: "recovery" });
  const calls: string[] = [];
  scheduler.register(intervalSpec("j", calls, { leaseTicks: 5 }));

  // Simulate a crashed process: a "running" record from a dead epoch, with
  // the durable in-flight reference a crash leaves behind. Recovery is the
  // ONLY path that may resume a "running" record — a catch-up re-derivation
  // has no proof the first attempt finished, so it must stand down.
  store.acquireLease({ jobId: "j", holderId: "dead", nowTick: 0, ttlTicks: 1 });
  store.putExecution({
    jobId: "j",
    fireId: "j#10",
    dueAt: 10,
    status: "running",
    missedCount: 0,
    droppedBefore: 0,
    epoch: 1,
    startedAtTick: 0,
    attempts: 1,
  });
  const row = store.getJob("j");
  if (row) {
    row.inFlightFireId = "j#10";
    store.putJob(row);
  }
  clock.advanceTo(10); // dead lease expired at tick 1
  const result = await scheduler.runDue();
  assert.equal(result.executed, 1);
  const record = store.getExecution("j", "j#10");
  assert.equal(record?.attempts, 2);
  assert.equal(record?.status, "completed");
  assert.deepEqual(calls, ["j#10"]);
});

test("a live peer's stalled fire is never double-run by another drain", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store, holderId: "bystander" });
  const calls: string[] = [];
  scheduler.register(intervalSpec("j", calls, { leaseTicks: 5 }));

  // A peer's execution is in flight (record "running", epoch 1, lease still
  // LIVE at the drain tick) but the recovery reference was never written —
  // the kind of window a crash between putExecution and markInFlight leaves.
  // A fresh drain must NOT re-fire the fire while the record's epoch is
  // live: its holder may still be mid-handler, and the lease is the only
  // durable claim it has. The recovery scan (no reference to consult) sees
  // the record but defers while the epoch is live.
  store.acquireLease({ jobId: "j", holderId: "peer", nowTick: 0, ttlTicks: 50 });
  store.putExecution({
    jobId: "j",
    fireId: "j#10",
    dueAt: 10,
    status: "running",
    missedCount: 0,
    droppedBefore: 0,
    epoch: 1,
    startedAtTick: 0,
    attempts: 1,
  });
  clock.advanceTo(10);
  const result = await scheduler.runDue();
  assert.equal(result.executed, 0, "no second execution of a live holder's fire");
  assert.deepEqual(calls, []);
  const record = store.getExecution("j", "j#10");
  assert.equal(record?.attempts, 1, "the stalled record is left untouched");
  assert.equal(record?.status, "running");
});

test("a thrown post-acquisition read releases the acquired lease (not stuck until TTL)", async () => {
  // CodeRabbit finding 1: after acquireLease succeeds, getExecution/getLease
  // reads that throw must release the lease so the job is not locked behind
  // a held-but-orphaned lease until its TTL expires. A peer retrying the same
  // fire on the NEXT tick (well inside the original TTL) must be able to take
  // the lease, proving the orphaned lease was released.
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const boom = new JobsError("INVALID_STATE", "store read failed");
  let throwOnGetExecution = true;
  const flaky: JobStore = {
    putJob: (job) => store.putJob(job),
    getJob: (id) => store.getJob(id),
    listJobs: () => store.listJobs(),
    acquireLease: store.acquireLease.bind(store),
    renewLease: store.renewLease.bind(store),
    releaseLease: store.releaseLease.bind(store),
    getLease: (id) => store.getLease(id),
    getExecution: (jobId, fireId) => {
      if (throwOnGetExecution) {
        throwOnGetExecution = false;
        throw boom;
      }
      return store.getExecution(jobId, fireId);
    },
    putExecution: (record) => store.putExecution(record),
    listExecutions: (jobId?) => store.listExecutions(jobId),
    appendOutbox: store.appendOutbox.bind(store),
    getOutboxRecord: (key) => store.getOutboxRecord(key),
    listUndispatchedOutbox: (limit?, owner?) => store.listUndispatchedOutbox(limit, owner),
    countUndispatchedOutbox: (owner?) => store.countUndispatchedOutbox(owner),
    markDispatched: (id, tick) => store.markDispatched(id, tick),
    listOutbox: () => store.listOutbox(),
  };
  const scheduler = new Scheduler({ clock, store: flaky, holderId: "a" });
  const calls: string[] = [];
  scheduler.register(intervalSpec("j", calls, { leaseTicks: 60 }));

  clock.advanceTo(10);
  // The first drain acquires the lease, then getExecution throws. The lease
  // must be released (aborted, not contended-and-stuck).
  const aborted = await scheduler.runDue();
  assert.equal(aborted.aborted, 1, "the thrown read aborts this job's processing");
  assert.equal(aborted.executed, 0);
  assert.equal(
    store.getLease("j"),
    undefined,
    "the orphaned lease was released, not held until TTL",
  );

  // A peer can take the lease immediately — no waiting for the 60-tick TTL.
  store.acquireLease({ jobId: "j", holderId: "peer", nowTick: 10, ttlTicks: 60 });
  assert.equal(store.getLease("j")?.holderId, "peer");
  store.releaseLease({ jobId: "j", holderId: "peer", epoch: store.getLease("j")!.epoch });
});

test("a deliberate retry of a failed fire keeps the lease through the handler", async () => {
  // CodeRabbit finding 2: a deliberate re-derivation of a failed fire must
  // keep the freshly acquired lease (its fenced running-record write and
  // handler need ownership). Releasing before the retry lets a peer take the
  // lease and double-run, or lets the store fence every retry write. The
  // running-record write must succeed under our epoch and the handler runs
  // exactly once for the retry.
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const calls: string[] = [];
  const scheduler = new Scheduler({ clock, store, holderId: "a" });
  scheduler.register(intervalSpec("j", calls, { leaseTicks: 60 }));

  // Seed a terminal FAILED record at the cursor (deliberate operator
  // rollback / re-derivation scenario): the cursor points at j#10 and that
  // fire's record is already "failed".
  store.putExecution({
    jobId: "j",
    fireId: "j#10",
    dueAt: 10,
    status: "failed",
    missedCount: 0,
    droppedBefore: 0,
    epoch: null,
    startedAtTick: 0,
    finishedAtTick: 0,
    attempts: 1,
    error: "previous attempt threw",
  });

  clock.advanceTo(10);
  const result = await scheduler.runDue();
  // The retry re-runs the handler under OUR lease: executed 1, the record
  // advances to completed with attempts 2 (a strictly later attempt).
  assert.equal(result.executed, 1, "the deliberate retry ran the handler");
  assert.deepEqual(calls, ["j#10"]);
  const record = store.getExecution("j", "j#10");
  assert.equal(record?.status, "completed");
  assert.equal(record?.attempts, 2, "the failed record was superseded by the retry");
  assert.equal(record?.epoch, 1, "the retry wrote under our acquired lease epoch");
  assert.equal(store.getLease("j"), undefined, "the lease was released after the handler settled");
});

test("a failed re-registration leaves the previous registration fully live", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const calls: string[] = [];
  // The SAME scheduler instance performs both the original registration
  // and the rejected one, so the recovery assertion below proves the
  // rejected replacement did not replace THAT instance's live spec.
  const flaky = {
    putJob: (job: Parameters<typeof store.putJob>[0]) => store.putJob(job),
    getJob: (id: string) => store.getJob(id),
    listJobs: () => store.listJobs(),
    acquireLease: store.acquireLease.bind(store),
    renewLease: store.renewLease.bind(store),
    releaseLease: store.releaseLease.bind(store),
    getLease: (id: string) => store.getLease(id),
    getExecution: (jobId: string, fireId: string) => store.getExecution(jobId, fireId),
    putExecution: (record: Parameters<typeof store.putExecution>[0]) => {
      if (record.status === "failed" && failInvalidation) {
        failInvalidation = false;
        throw boom;
      }
      store.putExecution(record);
    },
    listExecutions: (jobId?: string) => store.listExecutions(jobId),
    appendOutbox: store.appendOutbox.bind(store),
    getOutboxRecord: (key: string) => store.getOutboxRecord(key),
    listUndispatchedOutbox: (limit?: number, owner?: string) =>
      store.listUndispatchedOutbox(limit, owner),
    countUndispatchedOutbox: (owner?: string) => store.countUndispatchedOutbox(owner),
    markDispatched: (id: string, tick: number) => store.markDispatched(id, tick),
    listOutbox: () => store.listOutbox(),
  };
  const scheduler = new Scheduler({ clock, store: flaky, holderId: "a" });
  scheduler.register(intervalSpec("j", calls, { leaseTicks: 60 }));

  // An interrupted running record from the CURRENT (interval) schedule.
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
    scheduleKind: "interval",
  });

  // A re-registration to a one-shot whose INVALIDATION write fails: the
  // replacement must be rejected WHOLE — the previous row (interval
  // schedule, cursor 10) and the untouched running record stay exactly as
  // they were, and the in-memory spec stays the OLD one.
  let failInvalidation = true;
  const boom = new JobsError("INVALID_STATE", "invalidation write failed");
  assert.throws(
    () => scheduler.register({ jobId: "j", schedule: { kind: "at", atTick: 100 }, run: async () => "new" }),
    (err: unknown) => err === boom,
  );
  assert.equal(store.getJob("j")?.schedule.kind, "interval", "the old row survived");
  assert.equal(store.getJob("j")?.nextDueAt, 10, "the old cursor survived");
  assert.equal(store.getExecution("j", "j#10")?.status, "running", "the old record survived");
  // The rollback restores the record via an attempts+1 supersession (the
  // store's terminal-record rule requires a strictly later attempt to move
  // "failed" back to "running"), so the attempt count advances by one and
  // the next resume is attempt 3.
  assert.equal(store.getExecution("j", "j#10")?.attempts, 2);
  // And the same instance still drives the OLD registration: the stalled
  // record resumes under the ORIGINAL handler.
  clock.advanceTo(20);
  const resumed = await scheduler.runDue();
  assert.equal(resumed.executed, 1);
  assert.deepEqual(calls, ["j#10"]);
  assert.equal(store.getExecution("j", "j#10")?.status, "completed");
  assert.equal(store.getExecution("j", "j#10")?.attempts, 3);
});
