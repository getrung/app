import test from "node:test";
import assert from "node:assert/strict";

import { ManualClock } from "../src/clock.ts";
import { Scheduler, type JobSpec } from "../src/scheduler.ts";
import { InMemoryJobStore, type JobStore } from "../src/store.ts";
import { intervalSchedule } from "../src/schedule.ts";

function recorder(calls: string[]) {
  return async (ctx: { fireId: string; missedCount: number }): Promise<string> => {
    calls.push(`${ctx.fireId}(m=${ctx.missedCount})`);
    return `ran:${ctx.fireId}`;
  };
}

function spec(jobId: string, calls: string[], extra: Partial<JobSpec> = {}): JobSpec {
  return {
    jobId,
    schedule: intervalSchedule(50, 50),
    run: recorder(calls),
    ...extra,
  };
}

/** Register at 0 (first fire 50), then jump the clock to `to` and drain. */
async function jumpTo(to: number, extra: Partial<JobSpec> = {}) {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  const calls: string[] = [];
  scheduler.register(spec("j", calls, extra));
  clock.advanceTo(to);
  const result = await scheduler.runDue();
  return { clock, store, scheduler, calls, result };
}

test("run-all executes every missed fire in chronological order", async () => {
  const { calls, store } = await jumpTo(200, { catchUp: "run-all" });
  // fires 50, 100, 150, 200
  assert.deepEqual(calls, ["j#50(m=0)", "j#100(m=0)", "j#150(m=0)", "j#200(m=0)"]);
  assert.equal(store.getJob("j")?.nextDueAt, 250);
});

test("coalesce executes one fire at the newest missed tick with the collapsed count", async () => {
  const { calls, store } = await jumpTo(200);
  assert.deepEqual(calls, ["j#200(m=3)"]);
  assert.equal(store.getJob("j")?.nextDueAt, 250);
  const record = store.getExecution("j", "j#200");
  assert.equal(record?.status, "completed");
  assert.equal(record?.missedCount, 3);
});

test("skip drops every MISSED fire and waits for the first future one", async () => {
  // Jump to 190: fires 50..150 are all missed; nothing is due at 190 itself.
  const { calls, store, result } = await jumpTo(190, { catchUp: "skip" });
  assert.deepEqual(calls, []);
  assert.equal(result.skippedMissed, 3);
  // first fire strictly after 190 is 200
  assert.equal(store.getJob("j")?.nextDueAt, 200);
  assert.equal(store.listExecutions("j").length, 0);
});

test("run-all with an overflow cap keeps the newest fires and records the drop", async () => {
  const { calls, store, result } = await jumpTo(350, { catchUp: "run-all", maxCatchUpRuns: 3 });
  // fires 50..350 (7 fires); cap 3 keeps 250, 300, 350; drops 50,100,150,200
  assert.deepEqual(calls, ["j#250(m=0)", "j#300(m=0)", "j#350(m=0)"]);
  assert.equal(result.droppedMissed, 4);
  const overflow = store.listExecutions("j").find((e) => e.fireId.startsWith("overflow#"));
  assert.ok(overflow, "expected an overflow audit record");
  assert.equal(overflow.status, "completed");
  assert.equal(overflow.droppedBefore, 4);
  assert.match(overflow.resultNote ?? "", /dropped 4 missed fire/);
  assert.equal(store.getJob("j")?.nextDueAt, 400);
});

test("coalesce across two drains with no new gap does not re-collapse", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  const calls: string[] = [];
  scheduler.register(spec("j", calls));

  clock.advanceTo(200);
  await scheduler.runDue();
  clock.advanceTo(200);
  const second = await scheduler.runDue();
  assert.equal(second.executed, 0);
  assert.deepEqual(calls, ["j#200(m=3)"]);
  // next fire is in the future, nothing pending
  assert.equal(store.getJob("j")?.nextDueAt, 250);
});

test("coalesce of an exactly-timed fire carries missedCount 0", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  const calls: string[] = [];
  scheduler.register(spec("j", calls));
  clock.advanceTo(50);
  await scheduler.runDue();
  assert.deepEqual(calls, ["j#50(m=0)"]);
  assert.equal(store.getExecution("j", "j#50")?.missedCount, 0);
});

test("a single missed fire behaves identically under every policy", async () => {
  const coalesced = await jumpTo(60);
  const runAll = await jumpTo(60, { catchUp: "run-all" });
  assert.deepEqual(coalesced.result.fired.map((f) => f.fireId), ["j#50"]);
  assert.deepEqual(runAll.result.fired.map((f) => f.fireId), ["j#50"]);
  assert.deepEqual(coalesced.calls, runAll.calls);
});

test("catch-up fires after contention resume execute in order", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  const calls: string[] = [];
  scheduler.register(spec("j", calls, { catchUp: "run-all" }));
  // Another process holds the lease across the whole missed window.
  store.acquireLease({ jobId: "j", holderId: "peer", nowTick: 0, ttlTicks: 500 });
  clock.advanceTo(200);
  const contended = await scheduler.runDue();
  assert.equal(contended.executed, 0);
  assert.equal(contended.contended, 1);
  // The cursor must NOT have advanced while contended.
  assert.equal(store.getJob("j")?.nextDueAt, 50);

  store.releaseLease({ jobId: "j", holderId: "peer", epoch: 1 });
  await scheduler.runDue();
  assert.deepEqual(calls, ["j#50(m=0)", "j#100(m=0)", "j#150(m=0)", "j#200(m=0)"]);
  assert.equal(store.getJob("j")?.nextDueAt, 250);
});

test("coalesce under contention retries the whole window after release", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  const calls: string[] = [];
  scheduler.register(spec("j", calls));
  store.acquireLease({ jobId: "j", holderId: "peer", nowTick: 0, ttlTicks: 500 });
  clock.advanceTo(200);
  await scheduler.runDue();
  assert.deepEqual(calls, []);
  store.releaseLease({ jobId: "j", holderId: "peer", epoch: 1 });
  await scheduler.runDue();
  assert.deepEqual(calls, ["j#200(m=3)"]);
  assert.equal(store.getJob("j")?.nextDueAt, 250);
});

test("skip policy still executes a fire that is due exactly at the drain tick", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  const calls: string[] = [];
  scheduler.register({
    jobId: "j",
    schedule: intervalSchedule(50, 50),
    catchUp: "skip",
    run: async (ctx) => {
      calls.push(ctx.fireId);
      return "ok";
    },
  });
  // Draining exactly at each deadline must never starve the job.
  for (const tick of [50, 100, 150]) {
    clock.advanceTo(tick);
    const result = await scheduler.runDue();
    assert.deepEqual(
      [result.executed, result.skippedMissed],
      [1, 0],
      `tick ${tick}`,
    );
  }
  assert.deepEqual(calls, ["j#50", "j#100", "j#150"]);
  assert.equal(store.getJob("j")?.nextDueAt, 200);

  // A missed fire IS still skipped: jump from 150 to 230 (fires 200 missed;
  // nothing is due at 230 itself).
  clock.advanceTo(230);
  const skipped = await scheduler.runDue();
  assert.deepEqual(
    [skipped.executed, skipped.skippedMissed],
    [0, 1],
  );
  assert.deepEqual(calls, ["j#50", "j#100", "j#150"]);
  assert.equal(store.getJob("j")?.nextDueAt, 250);
});

test("skip policy with a coalesced on-time window collapses the missed prefix", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  const calls: string[] = [];
  scheduler.register({
    jobId: "j",
    schedule: intervalSchedule(50, 50),
    catchUp: "skip",
    run: async (ctx) => {
      calls.push(`${ctx.fireId}(m=${ctx.missedCount})`);
      return "ok";
    },
  });
  // Drain exactly at 200: fires 50..150 missed (skipped), 200 on time.
  clock.advanceTo(200);
  const result = await scheduler.runDue();
  assert.deepEqual(
    [result.executed, result.skippedMissed],
    [1, 3],
  );
  assert.deepEqual(calls, ["j#200(m=3)"]);
  assert.equal(store.getJob("j")?.nextDueAt, 250);
});

test("a handler that throws undefined is still recorded as failed", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  scheduler.register({
    jobId: "j",
    schedule: intervalSchedule(10, 10),
    run: async () => {
      throw undefined; // eslint-disable-line no-throw-literal
    },
  });
  clock.advanceTo(10);
  const result = await scheduler.runDue();
  assert.equal(result.failed, 1);
  const record = store.getExecution("j", "j#10");
  assert.equal(record?.status, "failed");
  assert.equal(store.getJob("j")?.nextDueAt, 20);
});

test("a peer's newer cursor is never moved backwards by a coalesce advance", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  scheduler.register({
    jobId: "j",
    schedule: intervalSchedule(50, 50),
    run: (ctx) => {
      // Mid-handler, a peer scheduler advances the cursor far past what this
      // drain's coalesce jump would compute (its own fires ran).
      const row = store.getJob("j");
      if (row) {
        store.putJob({ ...row, nextDueAt: 400 });
      }
      return "ok";
    },
  });
  clock.advanceTo(200);
  await scheduler.runDue(); // coalesced fire j#200; plain jump would set 250
  assert.equal(store.getJob("j")?.nextDueAt, 400, "peer cursor must win");
});

test("an unknown catch-up policy in a stored row aborts that job without blocking others", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  const calls: string[] = [];
  scheduler.register(spec("j", calls));
  const row = store.getJob("j");
  assert.ok(row);
  store.putJob({ ...row, catchUp: "yolo" });
  clock.advanceTo(50);
  const result = await scheduler.runDue();
  assert.equal(result.aborted, 1, "the malformed row aborts its own processing");
  assert.deepEqual(calls, [], "no fire ran from the malformed job");
});

test("a deferred one-shot consume is durable: a fresh scheduler heals it, not retries the handler", async () => {
  // CodeRabbit finding 3 (major): a one-shot whose terminal write succeeded
  // but whose cursor-consume (nextDueAt -> null) write FAILED leaves the
  // cursor pointing at the one-shot. The deferred consume must be durable
  // (pendingConsume tag), so a FRESH scheduler instance (no in-memory map)
  // over the same store heals the consume on its next drain instead of
  // re-deriving the terminal fire and retrying the handler without operator
  // intent. This test seeds the post-failure durable state directly (a
  // completed record + a cursor still pointing at the fire + the
  // pendingConsume tag) and asserts a fresh scheduler heals it.
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const calls: string[] = [];
  // Seed the durable post-failure state: the one-shot's completed record is
  // durable, but its cursor-consume write never landed — nextDueAt still
  // points at the fire and pendingConsume is tagged so a fresh instance can
  // tell a deferred consume from "no pending advance".
  store.putJob({
    jobId: "j",
    schedule: { kind: "at", atTick: 10 },
    catchUp: "coalesce",
    maxCatchUpRuns: 16,
    leaseTicks: 60,
    nextDueAt: 10,
    inFlightFireId: null,
    pendingCursorAdvance: null,
    pendingConsume: true,
  });
  store.putExecution({
    jobId: "j",
    fireId: "j#10",
    dueAt: 10,
    status: "completed",
    missedCount: 0,
    droppedBefore: 0,
    epoch: null,
    startedAtTick: 10,
    finishedAtTick: 10,
    attempts: 1,
    resultNote: "ran",
  });

  // A FRESH scheduler instance over the same store (no in-memory map): the
  // durable pendingConsume tag must drive the heal on the next drain. The
  // completed fire must NOT be retried — the cursor consumes and no handler
  // runs again.
  const fresh = new Scheduler({ clock, store, holderId: "b" });
  fresh.register({
    jobId: "j",
    schedule: { kind: "at", atTick: 10 },
    run: async (ctx) => {
      calls.push(ctx.fireId);
      return "ran-again";
    },
  });
  clock.advanceTo(10);
  const result = await fresh.runDue();
  assert.equal(result.executed, 0, "the durable consume heals; the handler is not retried");
  assert.equal(store.getJob("j")?.nextDueAt, null, "the one-shot cursor is consumed by the heal");
  assert.equal(store.getJob("j")?.pendingConsume, false, "the pending-consume tag cleared");
  assert.deepEqual(calls, [], "handler never ran on the fresh instance");
});

test("a cursor-advance fallback failure counts as deferred, not aborted", async () => {
  // CodeRabbit finding 4 (minor): when the cursor write fails and the
  // best-effort fallback getJob/putJob ALSO throws, advanceCursorDeferring
  // must preserve its degrade-not-abort contract — count the deferral and
  // let unrelated jobs run, never turn a settled fire into a drain-wide abort.
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const calls: string[] = [];
  // Flaky store: the cursor advance putJob throws AND the fallback getJob
  // inside the catch also throws once, then behaves normally.
  let failAdvance = true;
  let failFallbackGet = true;
  const flaky: JobStore = {
    putJob: (job) => {
      if (failAdvance && job.jobId === "j" && job.nextDueAt === 20) {
        failAdvance = false;
        throw new Error("advance cursor write failed");
      }
      store.putJob(job);
    },
    getJob: (id) => {
      if (failFallbackGet && id === "j" && !failAdvance) {
        failFallbackGet = false;
        throw new Error("fallback getJob failed");
      }
      return store.getJob(id);
    },
    listJobs: () => store.listJobs(),
    acquireLease: store.acquireLease.bind(store),
    renewLease: store.renewLease.bind(store),
    releaseLease: store.releaseLease.bind(store),
    getLease: (id) => store.getLease(id),
    getExecution: (jobId, fireId) => store.getExecution(jobId, fireId),
    putExecution: (record) => store.putExecution(record),
    listExecutions: (jobId?) => store.listExecutions(jobId),
    appendOutbox: store.appendOutbox.bind(store),
    getOutboxRecord: (key) => store.getOutboxRecord(key),
    listUndispatchedOutbox: (limit?, owner?) => store.listUndispatchedOutbox(limit, owner),
    countUndispatchedOutbox: (owner?) => store.countUndispatchedOutbox(owner),
    markDispatched: (id, tick) => store.markDispatched(id, tick),
    listOutbox: () => store.listOutbox(),
  };
  // Two jobs: j's cursor advance fails (and its fallback fails), k must still run.
  const scheduler = new Scheduler({ clock, store: flaky, holderId: "a" });
  scheduler.register({
    jobId: "j",
    schedule: intervalSchedule(10, 10),
    run: async (ctx) => {
      calls.push(ctx.fireId);
      return "j-done";
    },
  });
  scheduler.register({
    jobId: "k",
    schedule: intervalSchedule(10, 10),
    run: async (ctx) => {
      calls.push(ctx.fireId);
      return "k-done";
    },
  });

  clock.advanceTo(10);
  const result = await scheduler.runDue();
  // j's handler ran (terminal record durable); its cursor advance failed and
  // the fallback failed too — counted as cursorDeferred, NOT aborted.
  assert.equal(result.executed, 2, "both jobs' handlers ran");
  assert.equal(result.cursorDeferred, 1, "j's failed advance is deferred even when the fallback throws");
  assert.equal(result.aborted, 0, "the fallback failure did not abort the drain");
  assert.deepEqual(calls, ["j#10", "k#10"], "k still ran after j's deferral");
});

test("a satisfied deferred-advance marker is cleared from the durable row", async () => {
  // CodeRabbit round-3 finding (minor): when a deferred cursor advance's
  // target is already satisfied (a later fire advanced the cursor past it),
  // the heal's monotonic-skip branch must clear the durable pending marker
  // off the row — otherwise it is re-imported every drain, and an operator
  // rollback to retry the failed fire would be silently re-advanced.
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store, holderId: "a" });
  const calls: string[] = [];
  scheduler.register({
    jobId: "j",
    schedule: intervalSchedule(10, 10),
    run: async (ctx) => {
      calls.push(ctx.fireId);
      return "ok";
    },
  });

  // Seed a stale durable marker: a deferred advance whose target (20) the
  // cursor has ALREADY passed (cursor at 30, e.g. a later fire succeeded).
  store.putJob({
    jobId: "j",
    schedule: intervalSchedule(10, 10),
    catchUp: "run-all",
    maxCatchUpRuns: 16,
    leaseTicks: 60,
    nextDueAt: 30,
    inFlightFireId: null,
    pendingCursorAdvance: 20,
    pendingConsume: false,
  });

  clock.advanceTo(30);
  const result = await scheduler.runDue();
  // The fire at 30 runs; the stale durable marker (target 20 <= cursor 30)
  // is healed away (monotonic skip) AND cleared from the durable row.
  assert.equal(result.executed, 1);
  assert.deepEqual(calls, ["j#30"]);
  assert.equal(
    store.getJob("j")?.pendingCursorAdvance,
    null,
    "the satisfied durable marker is cleared, not re-imported forever",
  );
  assert.equal(store.getJob("j")?.pendingConsume, false);
  assert.equal(store.getJob("j")?.nextDueAt, 40);
});
