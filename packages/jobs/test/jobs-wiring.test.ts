import test from "node:test";
import assert from "node:assert/strict";

import { ManualClock } from "../src/clock.ts";
import { Scheduler } from "../src/scheduler.ts";
import { InMemoryJobStore } from "../src/store.ts";
import { createRungJobs, DEFAULT_JOB_INTERVALS } from "../src/jobs.ts";
import type { RungView } from "../src/domain.ts";

interface World {
  clock: ManualClock;
  store: InMemoryJobStore;
  scheduler: Scheduler;
  rungs: RungView[];
  delivered: Array<{ kind: string; dedupeKey: string; payload: Record<string, unknown> }>;
  drain: () => Promise<import("../src/scheduler.ts").RunDueResult>;
  setExpiry: (index: number, expiryHeight: number) => void;
  close: (index: number, by: "owner" | "heir") => void;
}

function world(tickStart = 0): World {
  const clock = new ManualClock(tickStart);
  const store = new InMemoryJobStore();
  const rungs: RungView[] = [
    { index: 0, expiryHeight: 1000, amountMicroNoid: 1000, status: "funded" },
    { index: 1, expiryHeight: 1100, amountMicroNoid: 1000, status: "funded" },
    { index: 2, expiryHeight: 1200, amountMicroNoid: 1000, status: "funded" },
  ];
  const scheduler = new Scheduler({ clock, store, holderId: "lane5" });
  const delivered: Array<{ kind: string; dedupeKey: string; payload: Record<string, unknown> }> = [];
  const specs = createRungJobs(
    { loadRungs: () => rungs, store },
    {
      ladderId: "lad",
      leadBlocks: 200,
      recoverableHorizonBlocks: 300,
      deliver: async (record) => {
        delivered.push({
          kind: record.kind,
          dedupeKey: record.dedupeKey,
          payload: record.payload as Record<string, unknown>,
        });
      },
    },
  );
  for (const spec of specs) {
    scheduler.register(spec);
  }
  return {
    clock,
    store,
    scheduler,
    rungs,
    delivered,
    drain: () => scheduler.runDue(),
    setExpiry: (index, expiryHeight) => {
      const rung = rungs.find((r) => r.index === index);
      assert.ok(rung);
      (rung as { expiryHeight: number }).expiryHeight = expiryHeight;
    },
    close: (index, by) => {
      const rung = rungs.find((r) => r.index === index);
      assert.ok(rung);
      (rung as { status: string }).status =
        by === "owner" ? "closed-by-owner" : "closed-by-heir";
    },
  };
}

test("createRungJobs wires all four jobs with documented default intervals", () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  const specs = createRungJobs(
    { loadRungs: () => [], store },
    { ladderId: "lad", deliver: () => {} },
  );
  assert.deepEqual(
    specs.map((s) => s.jobId).sort(),
    [
      "checkin-reminder:lad",
      "expiry-watcher:lad",
      "outbox-dispatch:lad",
      "recoverable-rungs:lad",
    ],
  );
  for (const spec of specs) {
    scheduler.register(spec);
    const row = store.getJob(spec.jobId);
    assert.ok(row);
    const expected =
      spec.jobId === "checkin-reminder:lad"
        ? DEFAULT_JOB_INTERVALS.reminder
        : spec.jobId === "expiry-watcher:lad"
        ? DEFAULT_JOB_INTERVALS.watcher
        : spec.jobId === "recoverable-rungs:lad"
        ? DEFAULT_JOB_INTERVALS.recoverable
        : DEFAULT_JOB_INTERVALS.outbox;
    assert.equal(row.schedule.kind === "interval" ? row.schedule.intervalTicks : -1, expected);
  }
});

test("default-wired jobs first fire exactly one interval AFTER registration", async () => {
  const clock = new ManualClock(100);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  const specs = createRungJobs(
    {
      loadRungs: () => [
        { index: 0, expiryHeight: 100, amountMicroNoid: 1000, status: "funded" },
      ],
      store,
    },
    { ladderId: "lad", deliver: () => {} },
  );
  for (const spec of specs) {
    scheduler.register(spec);
  }
  // Registration at 100: first fires must be 100 + interval each.
  assert.equal(store.getJob("checkin-reminder:lad")?.nextDueAt, 100 + DEFAULT_JOB_INTERVALS.reminder);
  assert.equal(store.getJob("outbox-dispatch:lad")?.nextDueAt, 100 + DEFAULT_JOB_INTERVALS.outbox);
  // Drive exactly to the reminder's first fire: other jobs may fire earlier
  // (shorter intervals), but the reminder must not fire before 100 + 288.
  clock.advanceTo(100 + DEFAULT_JOB_INTERVALS.reminder - 1);
  const early = await scheduler.runDue();
  assert.ok(!early.fired.some((f) => f.jobId === "checkin-reminder:lad"));
  clock.advanceTo(100 + DEFAULT_JOB_INTERVALS.reminder);
  const result = await scheduler.runDue();
  assert.ok(result.fired.some((f) => f.jobId === "checkin-reminder:lad"));
});

test("check-in reminder emits once per generation, then re-arms after a check-in", async () => {
  const w = world();
  const reminderKey = "checkin-reminder:lad:1000";

  // Drive the clock through the lead window: fires land on 288-multiples,
  // the missed ones coalesce into the newest fire (864), which reminds.
  w.clock.advanceTo(1000);
  await w.drain();
  assert.ok(w.store.getOutboxRecord(reminderKey), "reminder emitted inside the window");

  // No new fire before tick 1152: the dedupe window is quiet anyway.
  w.clock.advanceTo(1100);
  await w.drain();
  assert.equal(w.store.listOutbox().filter((r) => r.kind === "checkin-reminder").length, 1);

  // Owner checks in: collect rung 0 and fund a fresh generation far out
  // (funded rungs now expire at 3100/3200).
  w.close(0, "owner");
  w.setExpiry(0, 3000);
  w.setExpiry(1, 3100);
  w.setExpiry(2, 3200);
  w.clock.advanceTo(2900);
  await w.drain();
  const reArmed = w.store.getOutboxRecord("checkin-reminder:lad:3100");
  assert.ok(reArmed, "new generation re-arms the reminder");
  assert.notEqual(reArmed?.outboxId, w.store.getOutboxRecord(reminderKey)?.outboxId);
});

test("expiry watcher emits one event per expired rung, deduped across fires", async () => {
  const w = world();
  w.clock.advanceTo(1100);
  await w.drain();
  const expiredKeys = w.store
    .listOutbox()
    .filter((r) => r.kind === "rung-expired")
    .map((r) => r.dedupeKey)
    .sort();
  assert.deepEqual(expiredKeys, ["rung-expired:lad:1000:0", "rung-expired:lad:1100:1"]);

  // Re-run at the same height: no duplicate events.
  w.clock.advanceTo(1100);
  await w.drain();
  assert.equal(w.store.listOutbox().filter((r) => r.kind === "rung-expired").length, 2);

  // A closed rung stops being watched.
  w.close(0, "owner");
  w.clock.advanceTo(1200);
  await w.drain();
  assert.equal(w.store.listOutbox().filter((r) => r.kind === "rung-expired").length, 3);
  const third = w.store.listOutbox().filter((r) => r.kind === "rung-expired").at(-1);
  assert.equal(third?.dedupeKey, "rung-expired:lad:1200:2");
});

test("recoverable detector emits the heir's report with counts and amounts", async () => {
  const w = world();
  // The recoverable job's first fire is at 2880 (nominal-day interval);
  // by then all three rungs have expired and are recoverable by the heir.
  w.clock.advanceTo(2880);
  await w.drain();
  const report = w.store.getOutboxRecord("recoverable:lad:2880");
  assert.ok(report, "one report per height");
  assert.deepEqual(report?.payload.recoverableNowIndexes, [0, 1, 2]);
  assert.equal(report?.payload.recoverableNowAmount, 3000);
  assert.deepEqual(report?.payload.recoverableWithinHorizonIndexes, []);
  assert.equal(report?.payload.recoverableWithinHorizonAmount, 0);

  // Same height again: dedupe key holds (level-triggered per height).
  await w.drain();
  assert.equal(w.store.listOutbox().filter((r) => r.kind === "recoverable-rungs").length, 1);
});

test("outbox dispatcher delivers everything and marks it dispatched", async () => {
  const w = world();
  // One drain at 1100: reminder+watcher emit events (registered earlier),
  // then the dispatcher job (last in registration order) drains them in the
  // same pass.
  w.clock.advanceTo(1100);
  await w.drain();
  assert.equal(w.store.listUndispatchedOutbox().length, 0, "drained in the same pass");
  const kinds = new Set(w.delivered.map((d) => d.kind));
  assert.ok(kinds.has("checkin-reminder"));
  assert.ok(kinds.has("rung-expired"));

  // A later fire emits more events, which the next dispatch pass delivers.
  const before = w.delivered.length;
  w.clock.advanceTo(1200);
  await w.drain();
  assert.ok(w.delivered.length > before, "new events flow through on a later pass");
  assert.equal(w.store.listUndispatchedOutbox().length, 0);
});

test("dispatcher failures leave events pending and the next pass retries", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const rungs: RungView[] = [
    { index: 0, expiryHeight: 1000, amountMicroNoid: 1000, status: "funded" },
  ];
  const scheduler = new Scheduler({ clock, store });
  const delivered: string[] = [];
  let attempts = 0;
  const specs = createRungJobs(
    { loadRungs: () => rungs, store },
    {
      ladderId: "lad",
      // Large lead so the very first reminder fire (288) emits an event.
      leadBlocks: 2000,
      deliver: (record) => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("deliver failed");
        }
        delivered.push(record.dedupeKey);
      },
    },
  );
  for (const spec of specs) {
    scheduler.register(spec);
  }
  // First pass at 288: reminder emits one event, dispatch (same pass, later
  // registration order) fails on it.
  clock.advanceTo(288);
  await scheduler.runDue();
  assert.equal(attempts, 1, "the first deliver attempt failed");
  const pending = store.listUndispatchedOutbox();
  assert.equal(pending.length, 1, "the failed event must remain pending");
  const failedKey = pending[0]?.dedupeKey;
  assert.ok(failedKey);
  assert.match(failedKey, /^checkin-reminder:lad:/);

  // Second pass: deliver recovered; the SAME event is delivered exactly once.
  clock.advanceTo(576);
  await scheduler.runDue();
  assert.deepEqual(delivered, [failedKey]);
  assert.equal(store.listUndispatchedOutbox().length, 0);
});

test("handlers return notes that land in the execution records", async () => {
  const w = world();
  w.clock.advanceTo(1000);
  await w.drain();
  const reminderRecord = w.store
    .listExecutions("checkin-reminder:lad")
    .find((e) => e.status === "completed");
  assert.ok(reminderRecord, "the reminder fire completed");
  assert.match(reminderRecord.resultNote ?? "", /^reminded:/);
  const dispatchRecord = w.store
    .listExecutions("outbox-dispatch:lad")
    .find((e) => e.status === "completed");
  assert.ok(dispatchRecord, "the dispatch fire completed");
  assert.match(dispatchRecord.resultNote ?? "", /^dispatched:/);
});

test("a malformed snapshot fails the fire instead of emitting wrong events", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const bad: unknown = [{ index: 0, expiryHeight: "soon" }];
  const scheduler = new Scheduler({ clock, store });
  const specs = createRungJobs(
    { loadRungs: () => bad as never, store },
    { ladderId: "lad", deliver: () => {} },
  );
  for (const spec of specs) {
    scheduler.register(spec);
  }
  clock.advanceTo(288);
  const result = await scheduler.runDue();
  // Reminder (288) and watcher (288) both read the malformed snapshot and
  // fail cleanly; the dispatcher (coalesced 144+288) completes — with an
  // empty outbox it never touches the snapshot.
  assert.equal(result.failed, 2);
  for (const jobId of ["checkin-reminder:lad", "expiry-watcher:lad"]) {
    const record = store.listExecutions(jobId)[0];
    assert.equal(record?.status, "failed", jobId);
    assert.match(record?.error ?? "", /expiryHeight must be an integer/);
  }
  const dispatch = store.listExecutions("outbox-dispatch:lad")[0];
  assert.equal(dispatch?.status, "completed");
  assert.match(dispatch?.resultNote ?? "", /^dispatched:0/);
  assert.equal(store.listOutbox().length, 0, "no event was emitted from bad data");
});

test("jobs are inert when nothing is funded (no reminder events)", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const rungs: RungView[] = [
    { index: 0, expiryHeight: 1000, amountMicroNoid: 1000, status: "closed-by-owner" },
  ];
  const scheduler = new Scheduler({ clock, store });
  const specs = createRungJobs(
    { loadRungs: () => rungs, store },
    { ladderId: "lad", deliver: () => {} },
  );
  for (const spec of specs) {
    scheduler.register(spec);
  }
  clock.advanceTo(2000);
  await scheduler.runDue();
  assert.equal(store.listOutbox().length, 0);
});

test("two ladders wired into one scheduler keep both dispatchers AND route only their own events", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const rungsA: RungView[] = [
    { index: 0, expiryHeight: 1000, amountMicroNoid: 1000, status: "funded" },
  ];
  const rungsB: RungView[] = [
    { index: 0, expiryHeight: 2000, amountMicroNoid: 500, status: "funded" },
  ];
  const scheduler = new Scheduler({ clock, store });
  const deliveredA: string[] = [];
  const deliveredB: string[] = [];
  for (const [ladder, rungs, sink] of [
    ["a", rungsA, deliveredA],
    ["b", rungsB, deliveredB],
  ] as const) {
    for (const spec of createRungJobs(
      { loadRungs: () => rungs, store },
      { ladderId: ladder, leadBlocks: 2000, deliver: (r) => void sink.push(r.dedupeKey) },
    )) {
      scheduler.register(spec);
    }
  }
  // Distinct job ids per ladder; both dispatchers survive registration.
  assert.deepEqual(
    store.listJobs().map((j) => j.jobId).filter((id) => id.startsWith("outbox-dispatch")).sort(),
    ["outbox-dispatch:a", "outbox-dispatch:b"],
  );
  clock.advanceTo(288);
  const result = await scheduler.runDue();
  // Both reminders emitted (big lead window) and both dispatchers drained.
  assert.ok(result.fired.some((f) => f.jobId === "outbox-dispatch:a"));
  assert.ok(result.fired.some((f) => f.jobId === "outbox-dispatch:b"));
  // Owner filtering: each hook saw ONLY its own ladder's events.
  assert.ok(deliveredA.length > 0);
  assert.ok(deliveredB.length > 0);
  assert.ok(deliveredA.every((k) => k.includes(":a:") || k.startsWith("checkin-reminder:a:")));
  assert.ok(deliveredB.every((k) => k.includes(":b:") || k.startsWith("checkin-reminder:b:")));
  assert.equal(store.listUndispatchedOutbox().length, 0);
});

test("the recoverable report keeps the earliest-expiring rung first", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const rungs: RungView[] = [
    { index: 7, expiryHeight: 500, amountMicroNoid: 250, status: "funded" },
    { index: 3, expiryHeight: 500, amountMicroNoid: 750, status: "funded" },
    { index: 9, expiryHeight: 400, amountMicroNoid: 100, status: "funded" },
  ];
  const scheduler = new Scheduler({ clock, store });
  const specs = createRungJobs(
    { loadRungs: () => rungs, store },
    { ladderId: "lad", deliver: () => {} },
  );
  for (const spec of specs) {
    scheduler.register(spec);
  }
  clock.advanceTo(2880);
  await scheduler.runDue();
  const report = store.getOutboxRecord("recoverable:lad:2880");
  assert.deepEqual(report?.payload.recoverableNowIndexes, [9, 3, 7]);
  assert.equal(report?.payload.recoverableNowAmount, 1100);
});
