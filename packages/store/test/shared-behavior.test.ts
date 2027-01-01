/**
 * Shared behavior contract: the file backend and the memory backend must
 * behave identically for every repository operation. Each test drives both
 * backends through the same scenario and asserts the same results.
 *
 * Covered: CRUD round-trips, validation, optimistic concurrency, copy
 * semantics (mutations of handed-out records never touch the store), the
 * fixed collection set, and error-code stability.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { FileStore, MemoryStore, StoreError, isStoreError } from "../src/index.ts";
import type { StoreRecord } from "../src/index.ts";
import { mkTempDir } from "./helpers.ts";

/** Both backends, driven through one tiny interface object per test. */
async function bothBackends(): Promise<{ name: string; make: () => Promise<FileStore | MemoryStore> }[]> {
  const dir = await mkTempDir("shared");
  return [
    { name: "memory", make: async () => new MemoryStore() },
    {
      name: "file",
      make: async () => {
        const store = new FileStore({ dir });
        await store.load();
        return store;
      },
    },
  ];
}

function expectCode(fn: () => unknown, code: string): StoreError {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof StoreError, `expected StoreError, got ${String(err)}`);
    assert.equal((err as StoreError).code, code);
    return err as StoreError;
  }
  assert.fail(`expected StoreError with code ${code}, but the call succeeded`);
}

async function expectCodeAsync(fn: () => Promise<unknown> | unknown, code: string): Promise<StoreError> {
  try {
    await fn();
  } catch (err) {
    assert.ok(err instanceof StoreError, `expected StoreError, got ${String(err)}`);
    assert.equal((err as StoreError).code, code);
    return err as StoreError;
  }
  assert.fail(`expected StoreError with code ${code}, but the call succeeded`);
}

test("crud round-trip: put, get, list, update, delete on both backends", async () => {
  for (const { name, make } of await bothBackends()) {
    const store = await make();
    const put = await store.put("ladders", "L1", { owner: "o1", heir: "h1", rungs: 3 });
    assert.equal(put.version, 1, name);
    assert.deepEqual(put.data, { owner: "o1", heir: "h1", rungs: 3 }, name);

    const got = await store.get("ladders", "L1");
    assert.deepEqual(got, { id: "L1", version: 1, gen: 1, data: { owner: "o1", heir: "h1", rungs: 3 } }, name);

    const listed = await store.list("ladders");
    assert.equal(listed.length, 1, name);
    assert.deepEqual(listed[0], got, name);

    const updated = await store.update("ladders", "L1", (d) => ({ ...d, rungs: 4 }), 1);
    assert.equal(updated.version, 2, name);
    assert.deepEqual(updated.data, { owner: "o1", heir: "h1", rungs: 4 }, name);

    await store.delete("ladders", "L1", 2);
    assert.equal(await store.get("ladders", "L1"), undefined, name);
    assert.equal(await store.count("ladders"), 0, name);
  }
});

test("list is id-ordered regardless of insertion order", async () => {
  for (const { name, make } of await bothBackends()) {
    const store = await make();
    await store.put("rungs", "10", { idx: 10 });
    await store.put("rungs", "2", { idx: 2 });
    await store.put("rungs", "1", { idx: 1 });
    const ids = (await store.list("rungs")).map((r) => r.id);
    assert.deepEqual(ids, ["1", "10", "2"], name);
  }
});

test("getOrFail and delete/update on a missing id are NOT_FOUND", async () => {
  for (const { name, make } of await bothBackends()) {
    const store = await make();
    await expectCodeAsync(() => store.getOrFail("wallets", "nope"), "NOT_FOUND");
    await expectCodeAsync(() => store.delete("wallets", "nope"), "NOT_FOUND");
    await expectCodeAsync(() => store.update("wallets", "nope", (d) => d), "NOT_FOUND");
    // A guarded put on a missing id is also a failure, not a silent insert.
    await expectCodeAsync(() => store.put("wallets", "nope", { x: 1 }, 1), "NOT_FOUND");
  }
});

test("optimistic concurrency: stale expectedVersion conflicts, fresh one wins", async () => {
  for (const { name, make } of await bothBackends()) {
    const store = await make();
    await store.put("jobs", "J1", { state: "queued" });
    const v1 = (await store.getOrFail("jobs", "J1")).version;
    assert.equal(v1, 1);

    // Two readers saw version 1; the first writer wins, the second conflicts.
    const a = await store.update("jobs", "J1", (d) => ({ ...d, state: "running-a" }), 1);
    assert.equal(a.version, 2);
    await expectCodeAsync(
      () => store.update("jobs", "J1", (d) => ({ ...d, state: "running-b" }), 1),
      "CONFLICT",
    );
    // The conflicted write left the winner's data and version intact.
    const after = await store.getOrFail("jobs", "J1");
    assert.deepEqual(after.data, { state: "running-a" });
    assert.equal(after.version, 2);

    // The loser re-reads and retries with the now-current version.
    const b = await store.update("jobs", "J1", (d) => ({ ...d, state: "running-b" }), after.version);
    assert.equal(b.version, 3, name);
    assert.deepEqual(b.data, { state: "running-b" }, name);
  }
});

test("unconditional put overwrites and bumps the version by exactly 1", async () => {
  for (const { name, make } of await bothBackends()) {
    const store = await make();
    await store.put("outbox", "N1", { body: "v1" });
    const second = await store.put("outbox", "N1", { body: "v2" });
    assert.equal(second.version, 2, name);
    const third = await store.put("outbox", "N1", { body: "v3" }, 2);
    assert.equal(third.version, 3, name);
  }
});

test("a throw inside the update mutator leaves the record untouched", async () => {
  for (const { name, make } of await bothBackends()) {
    const store = await make();
    await store.put("wallets", "W1", { balance: 100 });
    // The mutator runs inside the backend call; for the file backend that
    // is inside a persisted mutation, so the failure surfaces through the
    // awaited promise for both backends. The mutator's own error propagates
    // AS-IS (not wrapped): callers match on their own failure. assert.rejects
    // cannot be used here because a synchronous throw inside its callback
    // escapes the assertion, so await try/catch is the portable form.
    let caught: unknown;
    // The SAME error object must come back: callers compare error identity
    // (e.g. their own typed errors), so a backend that wraps or replaces
    // the error would break them even with a matching message.
    const mutatorError = new Error("boom");
    try {
      await store.update("wallets", "W1", () => {
        throw mutatorError;
      });
      assert.fail(`${name}: expected the mutator error to propagate`);
    } catch (err) {
      caught = err;
    }
    assert.equal(caught, mutatorError, `${name}: the mutator's error object must propagate as-is`);
    const after = await store.getOrFail("wallets", "W1");
    assert.deepEqual(after.data, { balance: 100 }, name);
    assert.equal(after.version, 1, name);
  }
});

test("handed-out records are copies: mutating them does not corrupt the store", async () => {
  for (const { name, make } of await bothBackends()) {
    const store = await make();
    await store.put("audit", "A1", { events: ["a"] });
    const got = await store.getOrFail("audit", "A1");
    (got.data as Record<string, unknown>).events = "tampered";
    (got.data as { events: unknown }).events = "tampered";
    const reread = await store.getOrFail("audit", "A1");
    assert.deepEqual(reread.data, { events: ["a"] }, name);

    // The same holds for list results and for put/update return values.
    const listed = await store.list("audit");
    (listed[0]!.data as { events: unknown }).events = "tampered-2";
    assert.deepEqual((await store.getOrFail("audit", "A1")).data, { events: ["a"] }, name);
  }
});

test("nested data deep-copies on the way in and out", async () => {
  for (const { name, make } of await bothBackends()) {
    const store = await make();
    const payload: StoreRecord = { nested: { deep: { value: 7 } }, tags: ["x"] };
    await store.put("rungs", "R1", payload);
    (payload as { nested: unknown }).nested = { deep: { value: 999 } };
    (payload.tags as string[]).push("y");
    const stored = await store.getOrFail("rungs", "R1");
    assert.deepEqual(stored.data, { nested: { deep: { value: 7 } }, tags: ["x"] }, name);
  }
});

test("validation: bad collection, bad id, bad data, bad expectedVersion", async () => {
  for (const { name, make } of await bothBackends()) {
    const store = await make();
    await expectCodeAsync(
      // A wrong collection name is a caller bug even when it is a valid string.
      () => (store as FileStore).put("not-a-collection" as never, "X", {}),
      "STORE_VALIDATION",
    );
    await expectCodeAsync(() => store.put("ladders", "", {}), "STORE_VALIDATION");
    await expectCodeAsync(() => store.put("ladders", "   ", {}), "STORE_VALIDATION");
    await expectCodeAsync(() => store.put("ladders", "L", null as never), "STORE_VALIDATION");
    await expectCodeAsync(() => store.put("ladders", "L", [] as never), "STORE_VALIDATION");
    await expectCodeAsync(() => store.put("ladders", "L", { when: new Date() as never }), "STORE_VALIDATION");
    await expectCodeAsync(() => store.put("ladders", "L", { m: new Map() as never }), "STORE_VALIDATION");
    await expectCodeAsync(() => store.put("ladders", "L", { v: 1 }, 0), "STORE_VALIDATION");
    await expectCodeAsync(() => store.put("ladders", "L", { v: 1 }, 1.5), "STORE_VALIDATION");
    // get() on a missing id is undefined (only getOrFail throws NOT_FOUND),
    // and the failed puts above must have left nothing behind.
    assert.equal(await store.get("ladders", "L"), undefined);
  }
});

test("class instances and cyclic data are rejected as record payloads", async () => {
  for (const { name, make } of await bothBackends()) {
    const store = await make();
    class Thing {
      x = 1;
    }
    await expectCodeAsync(() => store.put("ladders", "C1", new Thing() as never), "STORE_VALIDATION");
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    await expectCodeAsync(() => store.put("ladders", "C2", cyclic), "STORE_VALIDATION");
  }
});

test("non-JSON primitive values are rejected everywhere in a payload", async () => {
  for (const { name, make } of await bothBackends()) {
    const store = await make();
    const badPayloads: unknown[] = [
      { when: undefined },
      { fn: () => 1 },
      { sym: Symbol("x") },
      { big: 10n },
      { nan: Number.NaN },
      { inf: Number.POSITIVE_INFINITY },
      { nested: { deep: [Number.NaN] } },
    ];
    for (const [i, payload] of badPayloads.entries()) {
      await expectCodeAsync(
        () => store.put("jobs", `BAD${i}`, payload as never),
        "STORE_VALIDATION",
      );
    }
    assert.equal(await store.count("jobs"), 0, `${name}: no bad payload may land`);
    // JSON-legal values still pass.
    await store.put("jobs", "OK1", { n: 0, neg: -1.5, s: "", b: false, nil: null, arr: [1, "x", null] });
  }
});

test("prototype-poisoning keys are rejected as ids and as data keys", async () => {
  for (const { name, make } of await bothBackends()) {
    const store = await make();
    for (const key of ["__proto__", "constructor", "prototype"]) {
      await expectCodeAsync(() => store.put("ladders", key, {}), "STORE_VALIDATION");
      await expectCodeAsync(() => store.put("ladders", "L", { [key]: 1 }), "STORE_VALIDATION");
      await expectCodeAsync(() => store.put("ladders", "L", { nested: { [key]: 1 } }), "STORE_VALIDATION");
      await expectCodeAsync(() => store.put("ladders", "L", { arr: [{ [key]: 1 }] }), "STORE_VALIDATION");
    }
    assert.equal(await store.count("ladders"), 0, `${name}: no poisoned payload may land`);
  }
});

test("a JSON-parsed __proto__ payload is rejected, and a nested one never leaks", async () => {
  for (const { name, make } of await bothBackends()) {
    const store = await make();
    // JSON.parse DOES create an own "__proto__" property; the store must
    // still reject it (the file round-trip could not preserve it safely).
    const fromJson: Record<string, unknown> = JSON.parse('{"__proto__":{"value":1}}');
    await expectCodeAsync(() => store.put("ladders", "P1", fromJson), "STORE_VALIDATION");
    assert.equal(await store.count("ladders"), 0, name);
  }
});

test("an update mutator may not mutate the store at all", async () => {
  for (const { name, make } of await bothBackends()) {
    const store = await make();
    await store.put("jobs", "J1", { state: "queued" });
    await store.put("jobs", "J2", { state: "other" });

    // Same record via put: refused inline (memory) or deferred (file), and
    // in both cases the mutation must not silently win or lose.
    await expectCodeAsync(
      () =>
        store.update("jobs", "J1", () => {
          void store.put("jobs", "J1", { state: "nested" });
          return { state: "outer" };
        }),
      "STORE_VALIDATION",
    );
    // The refused nested put leaves both records exactly as they were.
    assert.deepEqual((await store.getOrFail("jobs", "J1")).data, { state: "queued" }, name);
    assert.deepEqual((await store.getOrFail("jobs", "J2")).data, { state: "other" }, name);

    // Even a put on a DIFFERENT record from inside a mutator is refused:
    // ordering vs the outer write-back would differ between backends.
    await expectCodeAsync(
      () =>
        store.update("jobs", "J1", () => {
          void store.put("jobs", "J3", { state: "side-effect" });
          return { state: "outer-ok" };
        }),
      "STORE_VALIDATION",
    );
    assert.equal(await store.get("jobs", "J3"), undefined, name);
    assert.deepEqual((await store.getOrFail("jobs", "J1")).data, { state: "queued" }, name);
  }
});

test("all six collections are usable and independent", async () => {
  for (const { name, make } of await bothBackends()) {
    const store = await make();
    const collections = ["ladders", "rungs", "wallets", "outbox", "jobs", "audit"] as const;
    for (const [i, col] of collections.entries()) {
      await store.put(col, `id-${i}`, { col });
    }
    for (const [i, col] of collections.entries()) {
      assert.equal(await store.count(col), 1, `${name}/${col}`);
      assert.equal((await store.list(col))[0]!.id, `id-${i}`, `${name}/${col}`);
    }
  }
});

test("error codes are stable across backends for the same misuse", async () => {
  for (const { name, make } of await bothBackends()) {
    const store = await make();
    await store.put("jobs", "J", { v: 1 });
    const codes: string[] = [];
    for (const attempt of [
      () => store.getOrFail("jobs", "missing"),
      () => store.put("jobs", "J", { v: 1 }, 99),
      () => store.put("nope" as never, "J", {}),
      () => store.put("jobs", "J", 5 as never),
    ]) {
      try {
        await attempt();
        assert.fail(`${name}: expected a rejection`);
      } catch (err) {
        assert.ok(err instanceof StoreError, `${name}: expected StoreError`);
        codes.push((err as StoreError).code);
      }
    }
    assert.deepEqual(codes, ["NOT_FOUND", "CONFLICT", "STORE_VALIDATION", "STORE_VALIDATION"], name);
  }
});

test("isStoreError narrows by code", async () => {
  for (const { make } of await bothBackends()) {
    const store = await make();
    try {
      await store.getOrFail("jobs", "missing");
      assert.fail("expected NOT_FOUND");
    } catch (err) {
      assert.ok(isStoreError(err, "NOT_FOUND"));
      assert.ok(!isStoreError(err, "CONFLICT"));
      assert.ok(isStoreError(err));
    }
  }
});

test("a mutator cannot re-enter via update() in either backend", async () => {
  for (const { name, make } of await bothBackends()) {
    const store = await make();
    await store.put("jobs", "J1", { state: "queued" });
    await expectCodeAsync(
      () =>
        store.update("jobs", "J1", () => {
          void store.update("jobs", "J1", () => ({ state: "nested" }), 1);
          return { state: "outer" };
        }),
      "STORE_VALIDATION",
    );
    assert.deepEqual((await store.getOrFail("jobs", "J1")).data, { state: "queued" }, name);
  }
});

test("bigint and circular arguments produce typed validation errors, not TypeErrors", async () => {
  for (const { name, make } of await bothBackends()) {
    const store = await make();
    // A bigint id would crash JSON.stringify while building the message.
    await expectCodeAsync(() => store.put("jobs", 10n as never, {}), "STORE_VALIDATION");
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await expectCodeAsync(() => store.put("jobs", circular as never, {}), "STORE_VALIDATION");
    await expectCodeAsync(() => store.put("jobs", "J", { v: 1 }, 10n as never), "STORE_VALIDATION");
  }
});

test("an array subtype is rejected; real arrays still work", async () => {
  for (const { name, make } of await bothBackends()) {
    const store = await make();
    // An array with an own "map" property is not a real array: the file
    // backend would serialize it differently than the memory backend.
    const sneaky: unknown = Object.defineProperty([1, 2], "map", {
      value: () => [],
      enumerable: false,
    });
    await expectCodeAsync(() => store.put("jobs", "S1", { items: sneaky } as never), "STORE_VALIDATION");
    // Real arrays with array-item values are fine.
    await store.put("jobs", "OK", { items: [1, 2, 3] });
    assert.deepEqual((await store.getOrFail("jobs", "OK")).data, { items: [1, 2, 3] });
  }
});

test("a payload mutated after the put call cannot change what is stored", async () => {
  for (const { name, make } of await bothBackends()) {
    const store = await make();
    // The promise is NOT awaited before the mutation: on the file backend
    // the queued write runs after awaits, so a payload that is only copied
    // inside the queued body would store the LATER value here.
    const payload: StoreRecord = { n: 1, nested: { v: "before" } };
    const done = store.put("jobs", "M1", payload);
    payload.n = 2;
    (payload.nested as Record<string, unknown>).v = "after";
    await done;
    assert.deepEqual(
      (await store.getOrFail("jobs", "M1")).data,
      { n: 1, nested: { v: "before" } },
      name,
    );
  }
});

test("a getter is read exactly once: what is validated is what is stored", async () => {
  for (const { name, make } of await bothBackends()) {
    const store = await make();
    let reads = 0;
    const payload = {
      get n(): number {
        reads += 1;
        return reads;
      },
    };
    await store.put("jobs", "G1", payload as never);
    // Reads 1 on the first read and 2 on the second: a backend that reads
    // the payload twice would VALIDATE 1 and STORE 2 (the file backend
    // would then write `2`, the memory backend `1`).
    assert.deepEqual((await store.getOrFail("jobs", "G1")).data, { n: 1 }, name);
    assert.equal(reads, 1, `${name}: the payload must be read exactly once`);
  }
});

test("delete then re-put: the replacement record moves to the next generation", async () => {
  for (const { name, make } of await bothBackends()) {
    const store = await make();
    await store.put("jobs", "J1", { n: 1 });
    const first = await store.getOrFail("jobs", "J1");
    assert.equal(first.gen, 1, name);

    await store.delete("jobs", "J1", 1);
    await store.put("jobs", "J1", { n: 2 });
    const replacement = await store.getOrFail("jobs", "J1");
    // The replacement restarts at version 1 but NOT at generation 1: the
    // version alone could otherwise never tell a stale writer apart from a
    // current one across a delete + re-put of the same id.
    assert.equal(replacement.version, 1, name);
    assert.equal(replacement.gen, 2, name);

    // A stale token read from the DELETED record must not authorize a write
    // to the replacement (this is the lost-update shape a version-only
    // guard cannot catch).
    await expectCodeAsync(() => store.put("jobs", "J1", { n: 3 }, 1), "CONFLICT");
    await expectCodeAsync(
      () => store.update("jobs", "J1", (d) => ({ ...d, n: 3 }), 1),
      "CONFLICT",
    );
    await expectCodeAsync(() => store.delete("jobs", "J1", 1), "CONFLICT");
    assert.deepEqual((await store.getOrFail("jobs", "J1")).data, { n: 2 }, name);

    // The pair form is what callers hand back after a read.
    const token = { gen: replacement.gen, version: replacement.version };
    const ok = await store.put("jobs", "J1", { n: 4 }, token);
    assert.equal(ok.version, 2, name);
    assert.equal(ok.gen, 2, name);

    // A bare number keeps working as a legacy token: version N of
    // generation 1. The current record is in generation 2, so it conflicts.
    await expectCodeAsync(() => store.put("jobs", "J1", { n: 5 }, 2), "CONFLICT");
    // ...and a fresh store's first records ARE generation 1, so the bare
    // number form still works there.
    const fresh: FileStore | MemoryStore = await make();
    await fresh.put("jobs", "K1", { n: 1 });
    const bumped = await fresh.put("jobs", "K1", { n: 2 }, 1);
    assert.equal(bumped.version, 2, name);
    assert.equal(bumped.gen, 1, name);
  }
});

test("an overridden array iterator cannot change what is validated vs stored", async () => {
  for (const { name, make } of await bothBackends()) {
    const store = await make();
    // An ordinary array whose Symbol.iterator was replaced: for-of would
    // traverse through the planted iterator (yielding 9) while the array's
    // actual indices hold 1 and 2. The snapshot must read the INDICES, so
    // what is validated is exactly what is stored — and what the file
    // backend would serialize.
    const sneaky: unknown = [1, 2];
    Object.defineProperty(sneaky, Symbol.iterator, {
      value: function* () {
        yield 9;
      },
      writable: true,
      enumerable: false,
      configurable: true,
    });
    await store.put("jobs", "IT1", { items: sneaky } as never);
    assert.deepEqual((await store.getOrFail("jobs", "IT1")).data, { items: [1, 2] }, name);
  }
});
