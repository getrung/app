import test from "node:test";
import assert from "node:assert/strict";

import { ManualClock } from "../src/clock.ts";
import { Scheduler, type JobSpec } from "../src/scheduler.ts";
import { InMemoryJobStore } from "../src/store.ts";
import { intervalSchedule } from "../src/schedule.ts";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Run microtasks until `pred` holds (bounded), so tests never depend on a
 * specific number of yields before the drain reaches its first handler. */
async function until(pred: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !pred(); i++) {
    await Promise.resolve();
  }
  assert.ok(pred(), "condition not reached within the microtask budget");
}

test("shutdown with no in-flight work resolves immediately", async () => {
  const clock = new ManualClock(0);
  const scheduler = new Scheduler({ clock, store: new InMemoryJobStore() });
  await scheduler.shutdown();
  assert.equal(scheduler.isStopped, true);
  assert.equal(scheduler.isShuttingDown, false);
});

test("shutdown drains the in-flight job before resolving", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  const calls: string[] = [];
  const gate = deferred();
  scheduler.register({
    jobId: "slow",
    schedule: intervalSchedule(10, 10),
    run: async (ctx) => {
      calls.push(ctx.fireId);
      await gate.promise;
      return "finally-done";
    },
  });
  scheduler.register({
    jobId: "next",
    schedule: intervalSchedule(10, 10),
    run: (ctx) => {
      calls.push(ctx.fireId);
    },
  });

  clock.advanceTo(10);
  const drain = scheduler.runDue();
  await until(() => calls.includes("slow#10"));
  assert.equal(scheduler.isShuttingDown, false);
  const shutdown = scheduler.shutdown();
  assert.equal(scheduler.isShuttingDown, true, "stop requested while a job is in flight");

  // shutdown() must not resolve until the handler settles.
  let settled = false;
  void shutdown.then(() => {
    settled = true;
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(settled, false, "shutdown resolves only after the in-flight handler");

  gate.resolve();
  const result = await drain;
  await shutdown;
  assert.equal(settled, true);
  // The in-flight job finished; the next job must NOT have started.
  assert.deepEqual(calls, ["slow#10"]);
  assert.deepEqual(
    [result.executed, result.failed],
    [1, 0],
  );
  assert.equal(store.getExecution("slow", "slow#10")?.resultNote, "finally-done");
  assert.equal(store.getExecution("next", "next#10"), undefined);
  assert.equal(scheduler.isShuttingDown, false);
});

test("shutdown is terminal for the instance; recovery is a fresh scheduler over the store", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  const calls: string[] = [];
  scheduler.register(intervalSpec("j", calls));
  await scheduler.shutdown();
  clock.advanceTo(50);
  const result = await scheduler.runDue();
  assert.equal(result.executed, 0);
  assert.deepEqual(calls, []);
  assert.equal(store.getJob("j")?.nextDueAt, 10, "cursor untouched by the aborted pass");

  // Recovery: a NEW scheduler instance over the same store picks the job up
  // from the untouched cursor and fires normally.
  const revived = new Scheduler({ clock, store, holderId: "proc-2" });
  revived.register(intervalSpec("j", calls));
  const recovered = await revived.runDue();
  assert.equal(recovered.executed, 1);
  assert.deepEqual(calls, ["j#50"]);
});

test("stop() during a drain: the in-flight fire completes, later fires do not start", async () => {
  const clock = new ManualClock(0);
  const store = new InMemoryJobStore();
  const scheduler = new Scheduler({ clock, store });
  const calls: string[] = [];
  const gate = deferred();
  scheduler.register({
    jobId: "j",
    schedule: intervalSchedule(10, 10),
    catchUp: "run-all",
    run: async (ctx) => {
      calls.push(ctx.fireId);
      if (ctx.fireId === "j#10") {
        await gate.promise; // stall only the first fire
      }
      return "ok";
    },
  });

  clock.advanceTo(20); // fires 10 and 20 are both due
  const drain = scheduler.runDue();
  await until(() => calls.includes("j#10"));
  scheduler.stop(); // while j#10 is in flight
  gate.resolve();

  const result = await drain;
  assert.equal(result.executed, 1, "the in-flight fire completes");
  assert.deepEqual(calls, ["j#10"], "fire 20 must never start once stop is requested");
  assert.equal(store.getJob("j")?.nextDueAt, 20, "the unstarted fire stays pending");

  // While stopped, drains are inert; a fresh scheduler over the same store
  // would pick the pending fire up (persistence is the recovery path).
  clock.advanceTo(30);
  const aborted = await scheduler.runDue();
  assert.equal(aborted.executed, 0);
  assert.deepEqual(calls, ["j#10"]);
});

test("shutdown is idempotent: concurrent callers all resolve", async () => {
  const clock = new ManualClock(0);
  const scheduler = new Scheduler({ clock, store: new InMemoryJobStore() });
  await Promise.all([scheduler.shutdown(), scheduler.shutdown(), scheduler.shutdown()]);
  assert.equal(scheduler.isStopped, true);
});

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
