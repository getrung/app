import test from "node:test";
import assert from "node:assert/strict";

import { InMemoryJobStore, isPlainJson, leaseIsLive } from "../src/store.ts";
import { JobsError } from "../src/errors.ts";

function baseExecution(overrides: Record<string, unknown> = {}) {
  return {
    jobId: "j",
    fireId: "j#0",
    dueAt: 0,
    status: "running" as const,
    missedCount: 0,
    droppedBefore: 0,
    epoch: 1,
    startedAtTick: 0,
    attempts: 1,
    ...overrides,
  };
}

test("jobs are stored and listed in registration order", () => {
  const store = new InMemoryJobStore();
  store.putJob({ jobId: "b", schedule: { kind: "at", atTick: 5 }, catchUp: "coalesce", maxCatchUpRuns: 16, leaseTicks: 60, nextDueAt: 5, inFlightFireId: null, pendingCursorAdvance: null, pendingConsume: false });
  store.putJob({ jobId: "a", schedule: { kind: "at", atTick: 5 }, catchUp: "coalesce", maxCatchUpRuns: 16, leaseTicks: 60, nextDueAt: 5, inFlightFireId: null, pendingCursorAdvance: null, pendingConsume: false });
  assert.deepEqual(store.listJobs().map((j) => j.jobId), ["b", "a"]);
  assert.equal(store.getJob("a")?.nextDueAt, 5);
  assert.equal(store.getJob("nope"), undefined);
});

test("outbox ids are deterministic and sequential", () => {
  const store = new InMemoryJobStore();
  const event = { kind: "k", dedupeKey: "d1", payload: { a: 1 }, createdAtTick: 3 };
  const first = store.appendOutbox(event);
  const second = store.appendOutbox({ ...event, dedupeKey: "d2" });
  assert.equal(first.outboxId, "outbox-000001");
  assert.equal(second.outboxId, "outbox-000002");
});

test("appendOutbox is idempotent per dedupe key: the first row wins", () => {
  const store = new InMemoryJobStore();
  const first = store.appendOutbox({ kind: "k", dedupeKey: "d", payload: { n: 1 }, createdAtTick: 3 });
  const again = store.appendOutbox({ kind: "k", dedupeKey: "d", payload: { n: 2 }, createdAtTick: 9 });
  assert.equal(again.outboxId, first.outboxId);
  assert.equal(again.payload.n, 1, "the duplicate payload must not replace the original");
  assert.equal(store.listOutbox().length, 1);
  assert.equal(store.getOutboxRecord("d")?.createdAtTick, 3);
});

test("outbox payload must be a plain JSON object", () => {
  const store = new InMemoryJobStore();
  assert.throws(
    () => store.appendOutbox({ kind: "k", dedupeKey: "d", payload: [1, 2] as never, createdAtTick: 0 }),
    (err: unknown) => err instanceof JobsError && err.code === "INVALID_OUTBOX",
  );
  assert.throws(
    () =>
      store.appendOutbox({
        kind: "k",
        dedupeKey: "d",
        payload: { bad: () => "x" } as never,
        createdAtTick: 0,
      }),
    JobsError,
  );
  assert.throws(
    () =>
      store.appendOutbox({
        kind: "k",
        dedupeKey: "d",
        payload: { nested: { deep: Number.NaN } } as never,
        createdAtTick: 0,
      }),
    JobsError,
  );
  assert.throws(
    () => store.appendOutbox({ kind: "", dedupeKey: "d", payload: {}, createdAtTick: 0 }),
    JobsError,
  );
});

test("undispatched listing is insertion-ordered and respects the limit", () => {
  const store = new InMemoryJobStore();
  store.appendOutbox({ kind: "k", dedupeKey: "d1", payload: {}, createdAtTick: 0 });
  store.appendOutbox({ kind: "k", dedupeKey: "d2", payload: {}, createdAtTick: 0 });
  store.appendOutbox({ kind: "k", dedupeKey: "d3", payload: {}, createdAtTick: 0 });
  assert.deepEqual(store.listUndispatchedOutbox(2).map((r) => r.dedupeKey), ["d1", "d2"]);
  assert.deepEqual(store.listUndispatchedOutbox().map((r) => r.dedupeKey), ["d1", "d2", "d3"]);
  store.markDispatched("outbox-000002", 7);
  assert.deepEqual(store.listUndispatchedOutbox().map((r) => r.dedupeKey), ["d1", "d3"]);
  assert.equal(store.getOutboxRecord("d2")?.dispatchedAtTick, 7);
});

test("markDispatched on an unknown id throws", () => {
  const store = new InMemoryJobStore();
  assert.throws(() => store.markDispatched("outbox-999999", 0), JobsError);
});

test("execution records: terminal states are immutable", () => {
  const store = new InMemoryJobStore();
  store.putExecution(baseExecution({ status: "completed" }));
  assert.throws(() => store.putExecution(baseExecution({ status: "running" })), JobsError);
  store.putExecution(baseExecution({ jobId: "k", fireId: "k#0", status: "running" }));
  store.putExecution(
    baseExecution({ jobId: "k", fireId: "k#0", status: "failed", error: "x" }),
  );
  assert.throws(() =>
    store.putExecution(baseExecution({ jobId: "k", fireId: "k#0", status: "failed", error: "y" })),
  JobsError);
});

test("listExecutions filters by job", () => {
  const store = new InMemoryJobStore();
  store.putExecution(baseExecution({ jobId: "a", fireId: "a#0" }));
  store.putExecution(baseExecution({ jobId: "b", fireId: "b#0" }));
  assert.deepEqual(store.listExecutions("a").map((e) => e.jobId), ["a"]);
  assert.equal(store.listExecutions().length, 2);
});

test("lease liveness is exclusive at the expiry tick", () => {
  const store = new InMemoryJobStore();
  const granted = store.acquireLease({ jobId: "j", holderId: "a", nowTick: 10, ttlTicks: 5 });
  assert.ok(granted.granted);
  assert.equal(leaseIsLive(granted.lease, 14), true);
  assert.equal(leaseIsLive(granted.lease, 15), false);
});

test("malformed lease requests are rejected", () => {
  const store = new InMemoryJobStore();
  assert.throws(
    () => store.acquireLease({ jobId: "j", holderId: "a", nowTick: 0, ttlTicks: 0 }),
    JobsError,
  );
  assert.throws(
    () => store.acquireLease({ jobId: "", holderId: "a", nowTick: 0, ttlTicks: 5 }),
    JobsError,
  );
  assert.throws(
    () => store.acquireLease({ jobId: "j", holderId: "a", nowTick: 1.5, ttlTicks: 5 }),
    JobsError,
  );
});

test("countUndispatchedOutbox counts without listing", () => {
  const store = new InMemoryJobStore();
  assert.equal(store.countUndispatchedOutbox(), 0);
  for (let i = 1; i <= 4; i++) {
    store.appendOutbox({ kind: "k", dedupeKey: `d${i}`, payload: {}, createdAtTick: 0 });
  }
  assert.equal(store.countUndispatchedOutbox(), 4);
  store.markDispatched("outbox-000002", 5);
  assert.equal(store.countUndispatchedOutbox(), 3);
  assert.equal(store.listUndispatchedOutbox(2).length, 2, "limit still bounds the list");
});

test("isPlainJson rejects undefined, functions, bigints and NaN; accepts plain data", () => {
  assert.equal(isPlainJson({ a: 1, b: "x", c: [true, null] }), true);
  assert.equal(isPlainJson({ a: undefined }), false);
  assert.equal(isPlainJson({ a: () => 1 }), false);
  assert.equal(isPlainJson({ a: 10n }), false);
  assert.equal(isPlainJson({ a: Number.NaN }), false);
  assert.equal(isPlainJson(new Map([["a", 1]])), false);
  assert.equal(isPlainJson(new Date()), false);
  assert.equal(isPlainJson(null), true);
  assert.equal(isPlainJson(3.5), true);
});
