import test from "node:test";
import assert from "node:assert/strict";

import { ManualClock } from "../src/clock.ts";
import { Scheduler, type JobSpec, type RunDueResult } from "../src/scheduler.ts";
import { InMemoryJobStore } from "../src/store.ts";
import {
  atSchedule,
  dueFireCount,
  fireAtTick,
  intervalSchedule,
  nextFireAfter,
} from "../src/schedule.ts";
import { JobsError } from "../src/errors.ts";

/** Counter-based handler double: records fire ids, returns a note. */
function recorder(calls: string[]) {
  return async (ctx: { fireId: string }): Promise<string> => {
    calls.push(ctx.fireId);
    return `ran:${ctx.fireId}`;
  };
}

function intervalSpec(jobId: string, interval: number, calls: string[], extra: Partial<JobSpec> = {}): JobSpec {
  return {
    jobId,
    schedule: intervalSchedule(interval, interval),
    run: recorder(calls),
    ...extra,
  };
}

test("interval job's first fire is one interval after registration", async () => {
  const clock = new ManualClock(100);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  const calls: string[] = [];
  scheduler.register(intervalSpec("j", 50, calls));

  clock.advanceTo(149);
  let result = await scheduler.runDue();
  assert.equal(result.executed, 0);

  clock.advanceTo(150);
  result = await scheduler.runDue();
  assert.equal(result.executed, 1);
  assert.deepEqual(calls, ["j#150"]);
  assert.equal(store.getJob("j")?.nextDueAt, 200);
});

test("no fire before the scheduled tick, exactly one at it", async () => {
  const clock = new ManualClock(0);
  const scheduler = new Scheduler({ clock, store: new InMemoryJobStore() });
  const calls: string[] = [];
  scheduler.register(intervalSpec("j", 10, calls));

  clock.advanceTo(9);
  assert.equal((await scheduler.runDue()).executed, 0);
  clock.advanceTo(10);
  assert.equal((await scheduler.runDue()).executed, 1);
  clock.advanceTo(11);
  assert.equal((await scheduler.runDue()).executed, 0);
  clock.advanceTo(20);
  assert.equal((await scheduler.runDue()).executed, 1);
  assert.deepEqual(calls, ["j#10", "j#20"]);
});

test("runDue at a later tick fires the next scheduled time, not the current tick", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  const calls: string[] = [];
  // interval 10, but driven lazily: first runDue happens at tick 35.
  scheduler.register(intervalSpec("j", 10, calls));
  clock.advanceTo(35);
  await scheduler.runDue();
  // coalesce default: single fire representing fires 10..30, at the newest.
  assert.deepEqual(calls, ["j#30"]);
  assert.equal(store.getJob("j")?.nextDueAt, 40);
});

test("multiple jobs fire in registration order within one pass", async () => {
  const clock = new ManualClock(0);
  const scheduler = new Scheduler({ clock, store: new InMemoryJobStore() });
  const order: string[] = [];
  scheduler.register({
    jobId: "b",
    schedule: intervalSchedule(10, 10),
    run: () => {
      order.push("b");
    },
  });
  scheduler.register({
    jobId: "a",
    schedule: intervalSchedule(10, 10),
    run: () => {
      order.push("a");
    },
  });
  clock.advanceTo(10);
  const result = await scheduler.runDue();
  assert.equal(result.executed, 2);
  assert.deepEqual(order, ["b", "a"]);
});

test("one-shot 'at' schedule fires exactly once and is consumed", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  const calls: string[] = [];
  scheduler.register({
    jobId: "once",
    schedule: atSchedule(25),
    run: recorder(calls),
  });

  clock.advanceTo(24);
  assert.equal((await scheduler.runDue()).executed, 0);
  clock.advanceTo(25);
  const result = await scheduler.runDue();
  assert.equal(result.executed, 1);
  assert.deepEqual(calls, ["once#25"]);
  assert.equal(store.getJob("once")?.nextDueAt, null);

  clock.advanceTo(100);
  const again = await scheduler.runDue();
  assert.equal(again.executed, 0);
  assert.deepEqual(calls, ["once#25"]);
});

test("re-registration never moves a set due cursor backwards", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  const calls: string[] = [];
  scheduler.register(intervalSpec("j", 10, calls));
  clock.advanceTo(5);
  // Re-register with a schedule whose fresh first fire (5+10=15) is later
  // than the current cursor (10): the cursor must stay at 10.
  scheduler.register(intervalSpec("j", 10, calls));
  clock.advanceTo(10);
  const result = await scheduler.runDue();
  assert.equal(result.executed, 1);
  assert.deepEqual(calls, ["j#10"]);
});

test("interval registration at a past startAtTick starts one interval from now", async () => {
  const clock = new ManualClock(500);
  const scheduler = new Scheduler({ clock, store: new InMemoryJobStore() });
  const calls: string[] = [];
  scheduler.register({
    jobId: "j",
    schedule: intervalSchedule(50, 0), // startAt far in the past
    run: recorder(calls),
  });
  clock.advanceTo(549);
  assert.equal((await scheduler.runDue()).executed, 0);
  clock.advanceTo(550);
  assert.equal((await scheduler.runDue()).executed, 1);
  assert.deepEqual(calls, ["j#550"]);
});

test("dueFireCount and fireAtTick are exact and closed-form", () => {
  const schedule = intervalSchedule(10, 10);
  assert.equal(dueFireCount(schedule, 10, 10), 1);
  assert.equal(dueFireCount(schedule, 10, 35), 3);
  assert.equal(dueFireCount(schedule, 40, 35), 0);
  assert.equal(dueFireCount(schedule, null, 35), 0);
  assert.deepEqual(
    [0, 1, 2].map((k) => fireAtTick(schedule, k)),
    [10, 20, 30],
  );
  // A million-tick gap is exact arithmetic, not a million iterations.
  assert.equal(dueFireCount(intervalSchedule(1, 0), 0, 1_000_001), 1_000_002);
  assert.equal(fireAtTick(intervalSchedule(1, 0), 1_000_001), 1_000_001);
});

test("a huge clock gap is accounted exactly, not silently truncated", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  const calls: string[] = [];
  scheduler.register({
    jobId: "j",
    schedule: intervalSchedule(1, 1),
    catchUp: "run-all",
    maxCatchUpRuns: 4,
    run: async (ctx) => {
      calls.push(ctx.fireId);
      return "ok";
    },
  });
  clock.advanceTo(1_000_000);
  const result = await scheduler.runDue();
  // Only the newest 4 fires execute; the older 999,996 are counted, not lost.
  assert.equal(result.executed, 4);
  assert.equal(result.droppedMissed, 999_996);
  assert.deepEqual(calls, ["j#999997", "j#999998", "j#999999", "j#1000000"]);
  assert.equal(store.getJob("j")?.nextDueAt, 1_000_001);
});

test("invalid specs are rejected at registration", () => {
  const clock = new ManualClock(0);
  const scheduler = new Scheduler({ clock, store: new InMemoryJobStore() });
  assert.throws(
    () => scheduler.register({ jobId: "", schedule: atSchedule(1), run: () => {} }),
    JobsError,
  );
  // A malformed schedule fixture goes straight to register's validation
  // (the intervalSchedule factory would throw first and mask it).
  assert.throws(
    () =>
      scheduler.register({
        jobId: "x",
        schedule: { kind: "interval", intervalTicks: 0, startAtTick: 1 },
        run: () => {},
      }),
    JobsError,
  );
  assert.throws(
    () =>
      scheduler.register({
        jobId: "x",
        schedule: { kind: "nonsense" } as never,
        run: () => {},
      }),
    JobsError,
  );
  assert.throws(
    () => scheduler.register({ jobId: "x", schedule: atSchedule(1), run: "nope" as never }),
    JobsError,
  );
});

test("nextFireAfter never returns a tick before a future cursor", () => {
  const schedule = intervalSchedule(10, 0);
  // Cursor 100 is already in the future at nowTick 50: its own fire (100)
  // is the first one strictly after now.
  assert.equal(nextFireAfter(schedule, 100, 50), 100);
  assert.equal(nextFireAfter(schedule, 100, 100), 110);
  assert.equal(nextFireAfter(schedule, 0, 35), 40);
  assert.equal(nextFireAfter(atSchedule(50), 50, 100), null);
});

test("re-registration with a CHANGED schedule re-derives the cursor", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  const calls: string[] = [];
  scheduler.register(intervalSpec("j", 10, calls));
  clock.advanceTo(5);
  assert.equal(store.getJob("j")?.nextDueAt, 10);

  // Switch to a one-shot at 100: the interval cursor 10 must NOT be kept as
  // the one-shot's fire time; the one-shot fires at 100 exactly.
  scheduler.register({
    jobId: "j",
    schedule: atSchedule(100),
    run: recorder(calls),
  });
  assert.equal(store.getJob("j")?.nextDueAt, 100);
  clock.advanceTo(100);
  const result = await scheduler.runDue();
  assert.deepEqual(calls, ["j#100"]);
  assert.equal(result.executed, 1);
  assert.equal(store.getJob("j")?.nextDueAt, null);
});

test("re-registration with the SAME schedule keeps the cursor", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  const calls: string[] = [];
  scheduler.register(intervalSpec("j", 10, calls));
  clock.advanceTo(5);
  scheduler.register(intervalSpec("j", 10, calls));
  assert.equal(store.getJob("j")?.nextDueAt, 10);
});

test("a handler that re-registers a LATER job never fires the old pairing", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  const ran: string[] = [];
  scheduler.register({
    jobId: "a",
    schedule: intervalSchedule(10, 10),
    run: () => {
      ran.push("a");
      // Replace job b (registered below) with a different schedule + handler
      // while a's fire is executing.
      scheduler.register({
        jobId: "b",
        schedule: atSchedule(100),
        run: (ctx) => {
          ran.push(ctx.fireId);
        },
      });
    },
  });
  scheduler.register({
    jobId: "b",
    schedule: intervalSchedule(10, 10),
    run: () => {
      ran.push("b-old");
    },
  });

  clock.advanceTo(10);
  const result = await scheduler.runDue();
  // a runs; b's selection was re-read AFTER the re-registration, so the old
  // interval cursor must not fire the OLD handler nor the NEW handler under
  // the old schedule — the new one-shot is simply not due at tick 10.
  assert.deepEqual(ran, ["a"]);
  assert.equal(result.executed, 1);

  clock.advanceTo(100);
  const next = await scheduler.runDue();
  // a is an interval job: its fires 20..100 coalesce into one more 'a' run,
  // and the replacement one-shot fires exactly at its own atTick.
  assert.deepEqual(ran, ["a", "a", "b#100"]);
  assert.equal(next.executed, 2);
});

test("a scheduler whose spec diverges from the stored row defers the job", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store, holderId: "proc-1" });
  const ran: string[] = [];
  scheduler.register({
    jobId: "j",
    schedule: intervalSchedule(10, 10),
    run: async () => {
      ran.push("old");
    },
  });

  // Another process re-registered the same jobId with a different schedule
  // (and a different handler) directly in the shared store.
  const peer = new Scheduler({ clock, store, holderId: "proc-2" });
  peer.register({
    jobId: "j",
    schedule: atSchedule(100),
    run: (ctx) => {
      ran.push(ctx.fireId);
    },
  });

  clock.advanceTo(10);
  const result = await scheduler.runDue();
  // proc-1's spec (interval) no longer matches the stored row (one-shot):
  // firing would pair the old selection with the new handler, so defer.
  assert.equal(result.superseded, 1);
  assert.deepEqual(ran, []);

  // The peer owns the row and fires it at its own schedule.
  clock.advanceTo(100);
  const peerResult = await peer.runDue();
  assert.deepEqual(ran, ["j#100"]);
  assert.equal(peerResult.executed, 1);
});

test("run-all overflow reports droppedBefore on the first kept fire only", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  const seen: Array<[string, number]> = [];
  scheduler.register({
    jobId: "j",
    schedule: intervalSchedule(50, 50),
    catchUp: "run-all",
    maxCatchUpRuns: 2,
    run: async (ctx) => {
      seen.push([ctx.fireId, ctx.droppedBefore]);
      return "ok";
    },
  });
  clock.advanceTo(350); // fires 50..350 (7), cap 2 keeps 300 and 350
  await scheduler.runDue();
  assert.deepEqual(seen, [["j#300", 5], ["j#350", 0]]);
  const firstRecord = store.getExecution("j", "j#300");
  assert.equal(firstRecord?.droppedBefore, 5);
  assert.equal(store.getExecution("j", "j#350")?.droppedBefore, 0);
});

test("a fire the live cursor already advanced past is not executed by a stale batch", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store, holderId: "a" });
  const calls: string[] = [];
  scheduler.register({
    jobId: "j",
    schedule: intervalSchedule(10, 10),
    catchUp: "run-all",
    run: async (ctx) => {
      calls.push(ctx.fireId);
      if (ctx.fireId === "j#10") {
        // A peer's net effect, applied mid-drain: its catch-up jump moved
        // the cursor to 110 (executing 80..100 and dropping 20..70 with an
        // overflow audit). Simulated directly on the shared store.
        const row = store.getJob("j");
        if (row) {
          store.putJob({ ...row, nextDueAt: 110 });
        }
      }
      return "ok";
    },
  });

  clock.advanceTo(30); // A's batch: fires 10, 20, 30
  const result = await scheduler.runDue();
  // Fire 10 ran; when the loop reaches fire 20, the live cursor (110) is
  // already past it — the peer's catch-up decision must be preserved.
  assert.deepEqual(calls, ["j#10"]);
  assert.equal(result.executed, 1);
  assert.equal(result.superseded, 1);
  assert.equal(store.getJob("j")?.nextDueAt, 110, "peer cursor untouched");
});

test("overlapping drains are rejected for the whole drain, not just in-flight fires", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store, holderId: "a" });
  const calls: string[] = [];
  // Job A's handler advances the clock to job B's fire time and returns
  // synchronously: inFlight drops to zero BETWEEN jobs of the same drain.
  scheduler.register({
    jobId: "a",
    schedule: intervalSchedule(10, 10),
    run: async (ctx) => {
      calls.push(ctx.fireId);
      if (ctx.fireId === "a#10") {
        clock.advanceTo(20); // makes b#10 due while the drain is between jobs
      }
      return "ok";
    },
  });
  scheduler.register({
    jobId: "b",
    schedule: intervalSchedule(10, 10),
    run: async (ctx) => {
      calls.push(ctx.fireId);
      return "ok";
    },
  });

  clock.advanceTo(10);
  const drain = scheduler.runDue();
  // Deterministic synchronization point between jobs: wait until job A's
  // handler has RETURNED and job B's handler has STARTED. The gap between
  // the two is where inFlight is 0 while the drain is still running — the
  // exact window the drain-level guard exists for.
  for (let i = 0; i < 200 && !calls.includes("a#10"); i++) {
    await Promise.resolve();
  }
  for (let i = 0; i < 200 && !calls.includes("b#10"); i++) {
    await Promise.resolve();
  }
  // A second drain must be rejected even though no handler is in flight
  // at this instant: the guard is the drain, not the fire.
  await assert.rejects(() => scheduler.runDue(), (err: unknown) => {
    assert.ok(err instanceof Error);
    assert.match(err.message, /drain is in progress/);
    return true;
  });
  const result = await drain;
  assert.deepEqual(calls, ["a#10", "b#10"]);
  assert.equal(result.executed, 2);
});

test("an overlapping drain is rejected even at a between-jobs gap with no in-flight handler", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store, holderId: "a" });
  const calls: string[] = [];
  const gate = deferredGate();
  // Three jobs fire this drain: a and b return synchronously, c blocks on
  // a gate. The DETERMINISTIC between-jobs window is bounded by b's
  // recorded start (its handler has returned; nothing is in flight from
  // a or b) and c's recorded start (its handler has not begun): the drain
  // loop is provably between jobs there, with inFlight === 0.
  scheduler.register({
    jobId: "a",
    schedule: intervalSchedule(10, 10),
    run: async (ctx) => {
      calls.push(ctx.fireId);
      return "ok";
    },
  });
  scheduler.register({
    jobId: "b",
    schedule: intervalSchedule(10, 10),
    run: async (ctx) => {
      calls.push(ctx.fireId);
      return "ok";
    },
  });
  scheduler.register({
    jobId: "c",
    schedule: intervalSchedule(10, 10),
    run: async (ctx) => {
      calls.push(ctx.fireId);
      await gate.promise;
      return "ok";
    },
  });

  clock.advanceTo(10);
  const drain = scheduler.runDue();
  // Deterministic window: wait until a and b have both been recorded (their
  // synchronous handlers completed), and c has NOT started.
  for (let i = 0; i < 200 && !calls.includes("a#10"); i++) {
    await Promise.resolve();
  }
  for (let i = 0; i < 200 && !calls.includes("b#10"); i++) {
    await Promise.resolve();
  }
  assert.ok(!calls.includes("c#10"), "job C must not have started yet");
  await assert.rejects(() => scheduler.runDue(), (err: unknown) => {
    assert.ok(err instanceof Error);
    assert.match(err.message, /drain is in progress/);
    return true;
  });
  gate.resolve();
  const result = await drain;
  assert.deepEqual(calls, ["a#10", "b#10", "c#10"]);
  assert.equal(result.executed, 3);
});

function deferredGate(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

test("runDue result aggregates counts per pass", async () => {
  const clock = new ManualClock(0);
  const scheduler = new Scheduler({ clock, store: new InMemoryJobStore() });
  const calls: string[] = [];
  scheduler.register(intervalSpec("j", 10, calls));
  clock.advanceTo(20);
  const result: RunDueResult = await scheduler.runDue();
  // Default policy is coalesce: fires 10 and 20 collapse into one fire at 20.
  assert.deepEqual(
    [result.executed, result.skippedAlreadyDone, result.contended, result.failed],
    [1, 0, 0, 0],
  );
  assert.deepEqual(result.fired.map((f) => f.fireId), ["j#20"]);
  assert.deepEqual(result.fired.map((f) => f.missedCount), [1]);
  assert.equal(result.fired[0]?.note, "ran:j#20");
});

test("run-all policy executes each due fire separately in one pass", async () => {
  const clock = new ManualClock(0);
  const scheduler = new Scheduler({ clock, store: new InMemoryJobStore() });
  const calls: string[] = [];
  scheduler.register(intervalSpec("j", 10, calls, { catchUp: "run-all" }));
  clock.advanceTo(20);
  const result = await scheduler.runDue();
  assert.equal(result.executed, 2);
  assert.deepEqual(result.fired.map((f) => f.fireId), ["j#10", "j#20"]);
  assert.deepEqual(result.fired.map((f) => f.missedCount), [0, 0]);
  assert.deepEqual(calls, ["j#10", "j#20"]);
});
