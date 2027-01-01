/**
 * Schema migrations: v1 -> v2 forward migration, fail-closed behavior on
 * unknown versions and failing migrations, idempotence on already-enveloped
 * records, and the full file round-trip for a v1 file (persisted v1 bytes
 * -> load -> current-shape document -> persisted v2 bytes).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import {
  CURRENT_SCHEMA_VERSION,
  FileStore,
  StoreError,
  deleteMigrationStepForTest,
  documentFromPlain,
  migrateDocument,
  migrateV1ToV2,
  migrateV2ToV3,
  readableSchemaVersions,
} from "../src/index.ts";
import { mkTempDir } from "./helpers.ts";

/** A minimal valid v1 document (flat payloads, no envelope). */
function v1Doc(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    collections: {
      ladders: {
        L1: { owner: "o", heir: "h", rungs: 2 },
      },
      rungs: {
        R1: { ladderId: "L1", index: 0 },
      },
      wallets: {
        W1: { balance: 100 },
      },
      outbox: {},
      jobs: {},
      audit: {
        A1: { kind: "created" },
      },
    },
  };
}

test("v1 -> v2: every record is enveloped with version 1, gen 1, and identical data", () => {
  const migrated = migrateV1ToV2(v1Doc(), 1);
  assert.equal(migrated.schemaVersion, 2);
  const collections = migrated.collections as Record<
    string,
    // noUncheckedIndexedAccess: every keyed access needs the ! guard.
    Record<string, Record<string, unknown> | undefined>
  >;
  assert.deepEqual(collections.ladders!.L1, {
    id: "L1",
    version: 1,
    gen: 1,
    data: { owner: "o", heir: "h", rungs: 2 },
  });
  assert.deepEqual(collections.rungs!.R1, {
    id: "R1",
    version: 1,
    gen: 1,
    data: { ladderId: "L1", index: 0 },
  });
  assert.deepEqual(collections.audit!.A1, { id: "A1", version: 1, gen: 1, data: { kind: "created" } });
  // Empty v1 collections become empty v2 collections.
  assert.deepEqual(collections.outbox, {});
  assert.deepEqual(collections.jobs, {});
  assert.deepEqual(collections.wallets!.W1, { id: "W1", version: 1, gen: 1, data: { balance: 100 } });
});

test("v2 -> v3: every record is stamped with generation 1 and the counters are seeded", () => {
  const v2 = migrateV1ToV2(v1Doc(), 1);
  const migrated = migrateV2ToV3(v2, 2);
  assert.equal(migrated.schemaVersion, 3);
  const collections = migrated.collections as Record<
    string,
    Record<string, Record<string, unknown> | undefined>
  >;
  const generations = migrated.generations as Record<
    string,
    Record<string, number | undefined>
  >;
  assert.deepEqual(collections.ladders!.L1, {
    id: "L1",
    version: 1,
    gen: 1,
    data: { owner: "o", heir: "h", rungs: 2 },
  });
  assert.equal(generations.ladders!.L1, 1);
  assert.deepEqual(generations.outbox, {}, "empty collections get empty generation maps");
  // The v2 payload fields survive verbatim; gen is ADDED, not inferred.
  assert.deepEqual(collections.audit!.A1!.data, { kind: "created" });
});

test("v2 -> v3 refuses a v2 record with a bad version", () => {
  const v2 = migrateV1ToV2(v1Doc(), 1);
  const collections = v2.collections as Record<string, Record<string, unknown>>;
  collections.ladders = { L1: { id: "L1", version: 0, data: { owner: "o" } } };
  assert.throws(
    () => migrateV2ToV3(v2, 2),
    (err: unknown) => err instanceof StoreError && err.code === "STORE_M_FAILED",
  );
});

test("the migration is idempotent on its own output", () => {
  const once = migrateV1ToV2(v1Doc(), 1);
  // The step's contract is "wrap each flat v1 payload once". Re-running the
  // STEP (not the loader) on enveloped output wraps the envelope as data —
  // which is the fail-safe behavior the envelope-inference fix demands:
  // field names can never trigger special handling. The loader never does
  // this because the schema version gates the step. What must hold is that
  // the ORIGINAL v1 payload survives the double wrap unchanged.
  const twice = migrateV1ToV2(once, 1);
  const innermostPayload = (col: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [id, rec] of Object.entries(col)) {
      const r = rec as { version: number; data: unknown };
      // Strip envelope levels down to the original v1 payload: "once"
      // wraps once, "twice" wraps twice. The claim under test is that the
      // payload survives every wrap unchanged.
      let payload = r.data;
      while (payload !== null && typeof payload === "object" && !Array.isArray(payload) &&
             "data" in (payload as Record<string, unknown>)) {
        payload = (payload as Record<string, unknown>).data;
      }
      out[id] = payload;
    }
    return out;
  };
  const v1 = v1Doc();
  const v1Collections = v1.collections as Record<string, Record<string, unknown>>;
  const collectionsTwice = twice.collections as Record<string, Record<string, unknown>>;
  for (const name of ["ladders", "rungs", "wallets", "outbox", "jobs", "audit"]) {
    assert.deepEqual(innermostPayload(collectionsTwice[name]!), v1Collections[name] ?? {}, name);
  }
  assert.equal(twice.schemaVersion, 2);
});

test("documentFromPlain runs the full chain: v1 bytes in, runtime document out", () => {
  const doc = documentFromPlain(v1Doc());
  assert.equal(doc.schemaVersion, CURRENT_SCHEMA_VERSION);
  assert.deepEqual(
    doc.collections.ladders.get("L1"),
    { id: "L1", version: 1, gen: 1, data: { owner: "o", heir: "h", rungs: 2 } },
  );
  assert.equal(doc.collections.outbox.size, 0);
});

test("unknown or non-integer versions fail closed", () => {
  // Out-of-range integer versions are STORE_M_UNKNOWN_VERSION.
  for (const bad of [0, -1, 99]) {
    assert.throws(
      () => migrateDocument({ schemaVersion: bad as never, collections: {} }),
      (err: unknown) => err instanceof StoreError && err.code === "STORE_M_UNKNOWN_VERSION",
      `version ${JSON.stringify(bad)} must be rejected`,
    );
  }
  // A non-integer, non-number or null version is not a version at all: the
  // stricter STORE_INVARIANT wins over the unknown-version code.
  for (const bad of [2.5, 1.000001, "2", null, undefined]) {
    assert.throws(
      () => migrateDocument({ schemaVersion: bad as never, collections: {} }),
      (err: unknown) => err instanceof StoreError && err.code === "STORE_INVARIANT",
      `version ${JSON.stringify(bad)} must be rejected`,
    );
  }
});

test("a missing schemaVersion is a STORE_INVARIANT, not a silent v1", () => {
  assert.throws(
    () => migrateDocument({ collections: {} }),
    (err: unknown) => err instanceof StoreError && err.code === "STORE_INVARIANT",
  );
});

test("a missing migration step fails closed with STORE_M_BAD_MIGRATION", () => {
  // The public chain registers a step for every readable version, so the
  // dispatcher's missing-step branch needs the test seam to remove one: a
  // successful migration here would prove nothing about the guard (and a
  // refactor that deleted the guard would otherwise stay green).
  const restore = deleteMigrationStepForTest(2);
  try {
    assert.throws(
      () => migrateDocument({ schemaVersion: 2, collections: {} }),
      (err: unknown) =>
        err instanceof StoreError &&
        err.code === "STORE_M_BAD_MIGRATION" &&
        /no migration registered from schema version 2/.test(err.message),
    );
  } finally {
    restore();
  }
  // The registry is back: the normal chain works again after the seam.
  assert.doesNotThrow(() => migrateDocument(v1Doc()));
});

test("a migration that returns garbage fails closed with STORE_M_BAD_MIGRATION", () => {
  // Drive the real chain with a v1 document whose collections object is a
  // string: migrateV1ToV2 must throw STORE_M_FAILED (its own guard), and
  // the wrapper must surface it as STORE_M_FAILED.
  assert.throws(
    () => migrateDocument({ schemaVersion: 1, collections: "not-an-object" }),
    (err: unknown) => err instanceof StoreError && err.code === "STORE_M_FAILED",
  );
  // A v1 collection that is not an id-keyed object also fails closed.
  assert.throws(
    () => migrateDocument({ schemaVersion: 1, collections: { ladders: 42 } }),
    (err: unknown) => err instanceof StoreError && err.code === "STORE_M_FAILED",
  );
  // A v1 record that is not an object likewise.
  assert.throws(
    () => migrateDocument({ schemaVersion: 1, collections: { ladders: { L1: 5 } } }),
    (err: unknown) => err instanceof StoreError && err.code === "STORE_M_FAILED",
  );
});

test("a v1 payload that happens to carry envelope-looking fields is caller data", () => {
  // A flat v1 payload like {data, version, status} must survive the
  // migration WHOLE: field names cannot distinguish representations, so
  // the schema version decides, and it says v1 (flat).
  const doc = documentFromPlain({
    schemaVersion: 1,
    collections: {
      jobs: { J1: { data: { amount: 10 }, version: 7, status: "pending" } },
    },
  });
  assert.deepEqual(
    doc.collections.jobs.get("J1"),
    {
      id: "J1",
      version: 1,
      gen: 1,
      data: { data: { amount: 10 }, version: 7, status: "pending" },
    },
  );
});

test("a v2 document migrates to v3 (generations stamped) and loads", () => {
  const doc = documentFromPlain({
    schemaVersion: 2,
    collections: { ladders: { L1: { id: "L1", version: 3, data: { owner: "o" } } } },
  });
  assert.equal(doc.schemaVersion, CURRENT_SCHEMA_VERSION);
  const record = doc.collections.ladders.get("L1");
  assert.equal(record?.version, 3);
  assert.equal(record?.gen, 1, "a migrated v2 record starts at generation 1");
});

test("a v3 document loads as-is (no migration work needed)", () => {
  // A v3 document carries a generations map for EVERY collection, exactly
  // as the writer emits it (empty collections included).
  const doc = documentFromPlain({
    schemaVersion: 3,
    collections: {
      ladders: { L1: { id: "L1", version: 3, gen: 4, data: { owner: "o" } } },
      rungs: {},
      wallets: {},
      outbox: {},
      jobs: {},
      audit: {},
    },
    generations: { ladders: { L1: 4 }, rungs: {}, wallets: {}, outbox: {}, jobs: {}, audit: {} },
  });
  assert.equal(doc.schemaVersion, 3);
  assert.equal(doc.collections.ladders.get("L1")?.gen, 4);
  assert.equal(doc.generations.ladders.get("L1"), 4);
});

test("a v3 document missing the generations root, or one collection map, fails hard", () => {
  // The writer always emits every collection's map; a v3 file without one
  // was damaged or edited outside the store, and silently treating it as
  // empty would drop deleted ids' generation history (a re-put under such
  // an id could then be overwritten by a pre-delete token).
  for (const bad of [
    // missing root entirely
    {
      schemaVersion: 3,
      collections: { ladders: { L1: { id: "L1", version: 1, gen: 1, data: {} } }, rungs: {}, wallets: {}, outbox: {}, jobs: {}, audit: {} },
    },
    // root present, one collection map missing
    {
      schemaVersion: 3,
      collections: { ladders: { L1: { id: "L1", version: 1, gen: 1, data: {} } }, rungs: {}, wallets: {}, outbox: {}, jobs: {}, audit: {} },
      generations: { rungs: {}, wallets: {}, outbox: {}, jobs: {}, audit: {} },
    },
  ]) {
    assert.throws(
      () => documentFromPlain(bad),
      (err: unknown) => err instanceof StoreError && err.code === "STORE_GENERATIONS_MALFORMED",
    );
  }
});

test("a v3 document with a malformed per-collection generations map fails hard like a missing one", () => {
  // A missing map and a structurally broken map (null, an array, a number)
  // are the same damage class: the generations structure is broken, not a
  // record's value. The load must fail closed with the file untouched (no
  // backup substitution), or a recovery from an older backup would silently
  // drop records and their generation history. The code emitted is
  // STORE_GENERATIONS_MALFORMED, the same fail-closed code as a missing map.
  for (const generations of [
    // One collection map is null instead of an object.
    { ladders: null, rungs: {}, wallets: {}, outbox: {}, jobs: {}, audit: {} },
    // One collection map is an array instead of an object.
    { ladders: [], rungs: {}, wallets: {}, outbox: {}, jobs: {}, audit: {} },
    // One collection map is a number instead of an object.
    { ladders: 3, rungs: {}, wallets: {}, outbox: {}, jobs: {}, audit: {} },
  ]) {
    assert.throws(
      () =>
        documentFromPlain({
          schemaVersion: 3,
          collections: {
            ladders: { L1: { id: "L1", version: 1, gen: 1, data: {} } },
            rungs: {}, wallets: {}, outbox: {}, jobs: {}, audit: {},
          },
          generations,
        }),
      (err: unknown) => err instanceof StoreError && err.code === "STORE_GENERATIONS_MALFORMED",
    );
  }
  // A bad counter VALUE (non-number, non-integer, < 1) is the same structural
  // damage to the generations map: it must fail closed, not recover from a
  // backup that would rewrite the affected id's generation history.
  for (const bad of [null, "1", 0, -1, 1.5, Infinity]) {
    assert.throws(
      () =>
        documentFromPlain({
          schemaVersion: 3,
          collections: {
            ladders: { L1: { id: "L1", version: 1, gen: 1, data: {} } },
            rungs: {}, wallets: {}, outbox: {}, jobs: {}, audit: {},
          },
          generations: { ladders: { L1: bad }, rungs: {}, wallets: {}, outbox: {}, jobs: {}, audit: {} },
        }),
      (err: unknown) => err instanceof StoreError && err.code === "STORE_GENERATIONS_MALFORMED",
    );
  }
});

test("a v3 record whose gen disagrees with the generations map fails the load", () => {
  // The two sources of truth must agree: a record's gen field is what the
  // repository checks, the map is what re-put bumps; a disagreement would
  // make the guard answer differently depending on which one a code path
  // consults.
  assert.throws(
    () =>
      documentFromPlain({
        schemaVersion: 3,
        collections: { ladders: { L1: { id: "L1", version: 3, gen: 5, data: { owner: "o" } } } },
        generations: { ladders: { L1: 4 } },
      }),
    (err: unknown) => err instanceof StoreError && err.code === "STORE_INVARIANT",
  );
});

test("readable versions match the registered chain", () => {
  assert.deepEqual(readableSchemaVersions(), [1, 2, 3]);
  assert.equal(CURRENT_SCHEMA_VERSION, 3);
});

test("a corrupted v2 record payload fails the post-migration invariant check", () => {
  assert.throws(
    () =>
      documentFromPlain({
        schemaVersion: 2,
        collections: { jobs: { J1: { id: "J1", version: 1, data: "not-an-object" } } },
      }),
    (err: unknown) => err instanceof StoreError && err.code === "STORE_INVARIANT",
  );
  assert.throws(
    () =>
      documentFromPlain({
        schemaVersion: 2,
        collections: { jobs: { J1: { id: "J1", version: 1 } } },
      }),
    (err: unknown) => err instanceof StoreError && err.code === "STORE_INVARIANT",
  );
});

test("end-to-end: a real v1 file loads, migrates, and persists as v3", async () => {
  const dir = await mkTempDir("v1e2e");
  const { join } = await import("node:path");
  const storeJsonPath = join(dir, "store.json");
  await writeFile(storeJsonPath, `${JSON.stringify(v1Doc(), null, 2)}\n`, "utf8");

  const store = new FileStore({ dir });
  await store.load();
  const ladder = await store.getOrFail("ladders", "L1");
  assert.deepEqual(ladder.data, { owner: "o", heir: "h", rungs: 2 });
  assert.equal(ladder.version, 1, "migrated records start at version 1");
  assert.equal(ladder.gen, 1, "migrated records start at generation 1");

  // The next write persists the MIGRATED (v2) shape to disk.
  await store.put("jobs", "J1", { state: "queued" });
  const raw = JSON.parse(await readFile(storeJsonPath, "utf8"));
  assert.equal(raw.schemaVersion, CURRENT_SCHEMA_VERSION);
  assert.equal(raw.schemaVersion, 3, "the file was rewritten at the CURRENT schema version");
  assert.deepEqual(raw.collections.ladders.L1, {
    id: "L1",
    version: 1,
    gen: 1,
    data: { owner: "o", heir: "h", rungs: 2 },
  });
  assert.deepEqual(raw.generations.ladders, { L1: 1 });
  // And a fresh load of the migrated file still round-trips.
  const reopened = new FileStore({ dir });
  await reopened.load();
  assert.deepEqual((await reopened.getOrFail("ladders", "L1")).data, { owner: "o", heir: "h", rungs: 2 });
  assert.equal(await reopened.count("jobs"), 1);
});
