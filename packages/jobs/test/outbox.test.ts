import test from "node:test";
import assert from "node:assert/strict";

import { ManualClock } from "../src/clock.ts";
import { InMemoryJobStore } from "../src/store.ts";
import { dispatchOutbox } from "../src/outbox.ts";

function seededStore(count: number): InMemoryJobStore {
  const store = new InMemoryJobStore();
  for (let i = 1; i <= count; i++) {
    store.appendOutbox({
      kind: "k",
      dedupeKey: `d${i}`,
      payload: { seq: i },
      createdAtTick: i,
    });
  }
  return store;
}

test("dispatch drains in insertion order and marks rows dispatched", async () => {
  const store = seededStore(3);
  const delivered: string[] = [];
  const result = await dispatchOutbox(store, (record) => {
    delivered.push(record.dedupeKey);
  }, { nowTick: 10 });
  assert.deepEqual(delivered, ["d1", "d2", "d3"]);
  assert.deepEqual(
    [result.dispatched, result.failed, result.remaining],
    [3, 0, 0],
  );
  assert.deepEqual(store.listUndispatchedOutbox(), []);
  assert.equal(store.getOutboxRecord("d1")?.dispatchedAtTick, 10);
});

test("a delivery failure stops the batch and keeps the failed row pending", async () => {
  const store = seededStore(4);
  const delivered: string[] = [];
  const result = await dispatchOutbox(store, (record) => {
    if (record.dedupeKey === "d2") {
      throw new Error("webhook down\n    at somewhere");
    }
    delivered.push(record.dedupeKey);
  }, { nowTick: 10 });
  assert.deepEqual(delivered, ["d1"], "d3/d4 must not be delivered out of order");
  assert.deepEqual(
    [result.dispatched, result.failed],
    [1, 1],
  );
  assert.equal(result.remaining, 3);
  assert.equal(result.lastError, "webhook down", "only the first error line is reported");
  // d2..d4 remain undispatched, in order, for the next pass.
  assert.deepEqual(
    store.listUndispatchedOutbox().map((r) => r.dedupeKey),
    ["d2", "d3", "d4"],
  );
});

test("the retry after a failure resumes from the failed row", async () => {
  const store = seededStore(2);
  let attempts = 0;
  const delivered: string[] = [];
  await dispatchOutbox(store, () => {
    attempts += 1;
    if (attempts === 1) {
      throw new Error("transient");
    }
  }, { nowTick: 5 });
  const retry = await dispatchOutbox(store, (record) => {
    delivered.push(record.dedupeKey);
  }, { nowTick: 6 });
  assert.deepEqual(delivered, ["d1", "d2"]);
  assert.deepEqual([retry.dispatched, retry.failed], [2, 0]);
  assert.equal(store.getOutboxRecord("d1")?.dispatchedAtTick, 6);
});

test("maxBatch caps each pass", async () => {
  const store = seededStore(5);
  const delivered: string[] = [];
  const first = await dispatchOutbox(store, (r) => {
    delivered.push(r.dedupeKey);
  }, { nowTick: 1, maxBatch: 2 });
  assert.deepEqual(delivered, ["d1", "d2"]);
  assert.equal(first.remaining, 3);
  const second = await dispatchOutbox(store, (r) => {
    delivered.push(r.dedupeKey);
  }, { nowTick: 2, maxBatch: 2 });
  assert.deepEqual(delivered, ["d1", "d2", "d3", "d4"]);
  assert.equal(second.remaining, 1);
});

test("async deliver hooks are awaited in order", async () => {
  const store = seededStore(3);
  const delivered: string[] = [];
  await dispatchOutbox(store, async (record) => {
    // Make the first delivery resolve last: only sequential awaiting keeps
    // the insertion order.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, record.dedupeKey === "d1" ? 5 : 1);
    });
    delivered.push(record.dedupeKey);
  }, { nowTick: 1 });
  assert.deepEqual(delivered, ["d1", "d2", "d3"], "ordering must not depend on resolution speed");
  assert.equal(store.listUndispatchedOutbox().length, 0);
});

test("an empty outbox dispatches nothing", async () => {
  const store = new InMemoryJobStore();
  const result = await dispatchOutbox(store, () => {
    throw new Error("must not be called");
  }, { nowTick: 0 });
  assert.deepEqual([result.dispatched, result.failed, result.remaining], [0, 0, 0]);
});

test("dispatcher options are validated", async () => {
  const store = new InMemoryJobStore();
  await assert.rejects(
    () => dispatchOutbox(store, () => {}, { nowTick: 1, maxBatch: 0 }),
    /maxBatch/,
  );
  await assert.rejects(
    () => dispatchOutbox(store, () => {}, { nowTick: 1.5 }),
    /nowTick/,
  );
  await assert.rejects(
    () => dispatchOutbox(store, "nope" as never, { nowTick: 1 }),
    /deliver/,
  );
});

test("the clock does not move during a dispatch pass", async () => {
  const clock = new ManualClock(5);
  const store = seededStore(2);
  await dispatchOutbox(store, () => {}, { nowTick: clock.now() });
  assert.equal(clock.now(), 5);
});
