/**
 * Schema version + migrations for the Rung store.
 *
 * The store document carries a `schemaVersion`. A file written by an older
 * build is migrated forward, one step at a time, through explicitly
 * registered migrations before any read/write touches it. Fail closed:
 * an unknown version, a missing migration step, or a failing migration
 * aborts the load with a typed error and leaves the raw file untouched on
 * disk for recovery (the corrupt/backup path handles the bytes, this
 * module handles the shape).
 *
 * Version history:
 *   1 — initial layout (flat record payload, no metadata envelope).
 *   2 — records gain the {id, version, data} envelope; the optimistic-
 *       concurrency `version` field starts at 1 for every migrated record.
 *   3 — records gain the `gen` generation field and the document gains a
 *       `generations` map, so a delete + re-put of an id produces a record
 *       no pre-delete expectedVersion can match (versions restart at 1 on
 *       re-put, generations do not). Migrated records keep their version
 *       and start at generation 1.
 */
import {
  CURRENT_SCHEMA_VERSION,
  READABLE_SCHEMA_VERSIONS,
  type Collection,
  type CollectionName,
  type RecordId,
  type StoreDocument,
  type StoreRecord,
  cloneValue,
} from "./types.ts";
import { StoreError } from "./errors.ts";
import { snapshotRecordData } from "./repo-core.ts";

/**
 * One migration step: from version N to version N+1. Migrations run on a
 * parsed document (plain JSON data), receive the step's source version,
 * and MUST return a plain document-shaped object at version N+1.
 */
export type MigrationStep = (
  doc: Record<string, unknown>,
  fromVersion: number,
) => Record<string, unknown>;

/**
 * Registered migrations, keyed by source version. The map itself is mutable
 * ONLY through the test seam below; production code treats it as read-only.
 */
const MIGRATIONS: Map<number, MigrationStep> = new Map<number, MigrationStep>([
  [1, migrateV1ToV2],
  [2, migrateV2ToV3],
]);

/**
 * TEST SEAM ONLY. Delete one registered migration step so the dispatcher's
 * missing-step branch can be exercised: through the public chain every
 * readable version has its step, so that branch is otherwise unreachable
 * and a refactor could remove the guard without any test noticing.
 * Restores the previous registry on cleanup; never call this in production
 * code paths.
 */
export function deleteMigrationStepForTest(fromVersion: number): () => void {
  const previous = MIGRATIONS.get(fromVersion);
  MIGRATIONS.delete(fromVersion);
  return () => {
    if (previous !== undefined) {
      MIGRATIONS.set(fromVersion, previous);
    }
  };
}

/** The version numbers a document may be at when a load starts. */
export function readableSchemaVersions(): readonly number[] {
  return READABLE_SCHEMA_VERSIONS;
}

/**
 * The first schema version whose records carry generations. A migrated
 * v1/v2 document is stamped through this version before the runtime form
 * is built, so every loaded record has a generation.
 */
export const GENERATION_SCHEMA_VERSION = 3;

/** True when the given version can be migrated up to the current version. */
export function canMigrateToCurrent(version: unknown): boolean {
  return (
    typeof version === "number" &&
    Number.isSafeInteger(version) &&
    version >= 1 &&
    version <= CURRENT_SCHEMA_VERSION
  );
}

/** Migrate a raw parsed document to the current schema version. */
export function migrateDocument(raw: Record<string, unknown>): PlainStoreDocument {
  let version = rawVersion(raw);
  if (!canMigrateToCurrent(version)) {
    throw new StoreError(
      "STORE_M_UNKNOWN_VERSION",
      `store schema version ${JSON.stringify(version)} is not readable by this build ` +
        `(readable range: ${READABLE_SCHEMA_VERSIONS[0]}..${CURRENT_SCHEMA_VERSION})`,
    );
  }
  let doc = raw;
  while (version < CURRENT_SCHEMA_VERSION) {
    const step = MIGRATIONS.get(version);
    if (step === undefined) {
      throw new StoreError(
        "STORE_M_BAD_MIGRATION",
        `no migration registered from schema version ${version} to ${version + 1}`,
      );
    }
    let next: Record<string, unknown>;
    try {
      next = step(doc, version);
    } catch (err) {
      throw new StoreError(
        "STORE_M_FAILED",
        `migration ${version} -> ${version + 1} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (next === null || typeof next !== "object" || Array.isArray(next)) {
      throw new StoreError(
        "STORE_M_BAD_MIGRATION",
        `migration ${version} -> ${version + 1} returned a non-object`,
      );
    }
    const nextVersion = rawVersion(next);
    if (nextVersion !== version + 1) {
      throw new StoreError(
        "STORE_M_BAD_MIGRATION",
        `migration ${version} -> ${version + 1} produced schema version ${nextVersion}`,
      );
    }
    doc = next;
    version = nextVersion;
  }
  // The result is a PLAIN document (JSON-shaped collections), never the
  // runtime Map form; documentFromPlain is the single place the two meet.
  // A StoreDocument-typed return here would let a caller call .get() on a
  // plain object and crash at runtime.
  return doc as unknown as PlainStoreDocument;
}

/**
 * A document in its on-disk (plain JSON) shape. Structurally a subset of
 * the runtime StoreDocument minus the Map semantics — collections are
 * id-keyed objects, not Maps. Only documentFromPlain converts to Maps.
 */
export interface PlainStoreDocument {
  readonly schemaVersion: number;
  readonly collections: {
    readonly [K in keyof StoreDocument["collections"]]: Record<string, unknown>;
  };
  /** Generation counters, present from schema version 3 on. */
  readonly generations?: {
    readonly [K in keyof StoreDocument["collections"]]: Record<string, unknown>;
  };
}

/** Read and validate the schemaVersion field of a raw document. */
function rawVersion(doc: Record<string, unknown>): number {
  const v = doc.schemaVersion;
  if (typeof v !== "number" || !Number.isSafeInteger(v)) {
    throw new StoreError(
      "STORE_INVARIANT",
      `store document has no integer schemaVersion, got ${JSON.stringify(v)}`,
    );
  }
  return v;
}

/**
 * Validate one loaded record payload against the repository's record
 * contract and return its detached snapshot. A violation is reported as
 * STORE_INVARIANT (the file parsed but cannot be honored as stored state),
 * which keeps it on the corruption-recovery path instead of the
 * migration-failure path: the payload is not something a migration can
 * produce or fix, it is data the store never wrote.
 */
function requireStoredPayload(
  data: unknown,
  name: CollectionName,
  id: string,
): StoreRecord {
  const label = `collection ${name} record ${JSON.stringify(id)} data`;
  try {
    return snapshotRecordData(data, label);
  } catch (err) {
    if (err instanceof StoreError && err.code === "STORE_VALIDATION") {
      throw new StoreError("STORE_INVARIANT", `${err.message} (stored payload is not valid record data)`);
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Step 1 -> 2: wrap flat record payloads in the {id, version, data} envelope.
// ---------------------------------------------------------------------------

/** The six collection keys, checked at runtime so a bad cast fails loudly. */
const COLLECTION_KEYS: readonly CollectionName[] = [
  "ladders",
  "rungs",
  "wallets",
  "outbox",
  "jobs",
  "audit",
] as const;

/** True when the value is a plain object (not array, not null). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * v1 records stored their payload directly under the id key. v2 wraps every
 * payload as {id, version: 1, data}: same payload fields, plus the
 * optimistic-concurrency envelope every v2 consumer expects. Records that
 * are already enveloped (a partial upgrade) are re-wrapped defensively so
 * the step is idempotent on its own output.
 */
export function migrateV1ToV2(
  doc: Record<string, unknown>,
  _fromVersion: number,
): Record<string, unknown> {
  if (!isPlainObject(doc.collections)) {
    throw new StoreError("STORE_M_FAILED", "v1 document has no collections object");
  }
  const collectionsIn = doc.collections;
  const collectionsOut: Record<string, Record<string, unknown>> = {};
  for (const name of COLLECTION_KEYS) {
    const raw = collectionsIn[name];
    if (raw === undefined) {
      collectionsOut[name] = {};
      continue;
    }
    if (!isPlainObject(raw)) {
      throw new StoreError(
        "STORE_M_FAILED",
        `v1 collection ${name} is not an id-keyed object`,
      );
    }
    const out: Record<string, unknown> = {};
    for (const [id, record] of Object.entries(raw)) {
      if (!isPlainObject(record)) {
        throw new StoreError(
          "STORE_M_FAILED",
          `v1 collection ${name} has a non-object record under id ${JSON.stringify(id)}`,
        );
      }
      if (id === "__proto__" || id === "constructor" || id === "prototype") {
        throw new StoreError(
          "STORE_M_FAILED",
          `v1 collection ${name} has a record under the reserved id ${JSON.stringify(id)}`,
        );
      }
      out[id] = wrapV1Record(id, record);
    }
    collectionsOut[name] = out;
  }
  return { schemaVersion: 2, collections: collectionsOut };
}

/**
 * Wrap one v1 record. The schema version is the ONLY authority on record
 * shape: a schemaVersion of 1 means every payload is a flat v1 record, even
 * when a payload happens to carry field names like `data` or `version`
 * (those are caller data, not metadata). Treating such a payload as an
 * enveloped record would silently discard real caller fields and forge
 * concurrency metadata, so v1 payloads are always wrapped whole.
 */
function wrapV1Record(id: string, record: Record<string, unknown>): Record<string, unknown> {
  return { id, version: 1, gen: 1, data: cloneValue(record) };
}

// ---------------------------------------------------------------------------
// Step 2 -> 3: stamp record generations so re-put ids cannot be hijacked.
// ---------------------------------------------------------------------------

/**
 * v2 records carry no generation; every record in a v2 document is the
 * FIRST record under its id as far as any v2 writer could tell (a v2 build
 * could not distinguish a re-put from an original either — that ambiguity
 * is exactly what v3 removes). Migration therefore stamps gen 1 on every
 * record and seeds the document's `generations` map with those values, so
 * the first post-upgrade delete + re-put of an id moves to generation 2.
 */
export function migrateV2ToV3(
  doc: Record<string, unknown>,
  _fromVersion: number,
): Record<string, unknown> {
  if (!isPlainObject(doc.collections)) {
    throw new StoreError("STORE_M_FAILED", "v2 document has no collections object");
  }
  const collectionsIn = doc.collections as Record<string, unknown>;
  const collectionsOut: Record<string, Record<string, unknown>> = {};
  const generations: Record<string, Record<string, number>> = {};
  for (const name of COLLECTION_KEYS) {
    const colOut: Record<string, unknown> = {};
    const gens: Record<string, number> = {};
    const raw = collectionsIn[name];
    if (raw !== undefined) {
      if (!isPlainObject(raw)) {
        throw new StoreError(
          "STORE_M_FAILED",
          `v2 collection ${name} is not an id-keyed object`,
        );
      }
      for (const [id, record] of Object.entries(raw)) {
        if (!isPlainObject(record)) {
          throw new StoreError(
            "STORE_M_FAILED",
            `v2 collection ${name} has a non-object record under id ${JSON.stringify(id)}`,
          );
        }
        if (id === "__proto__" || id === "constructor" || id === "prototype") {
          throw new StoreError(
            "STORE_M_FAILED",
            `v2 collection ${name} has a record under the reserved id ${JSON.stringify(id)}`,
          );
        }
        const version = record.version;
        if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
          throw new StoreError(
            "STORE_M_FAILED",
            `v2 collection ${name} record ${JSON.stringify(id)} has a bad version ${JSON.stringify(version)}`,
          );
        }
        // The record payload (id, version, data) is preserved verbatim; gen
        // is ADDED, never inferred from field names.
        gens[id] = 1;
        colOut[id] = { ...record, gen: 1 };
      }
    }
    collectionsOut[name] = colOut;
    generations[name] = gens;
  }
  return { schemaVersion: 3, collections: collectionsOut, generations };
}

/**
 * Convert a migrated plain-document into the runtime document (Maps).
 * The migration output is plain JSON data; the runtime document holds Map
 * collections, so this is the single place the two shapes meet.
 */
export function documentFromPlain(plain: Record<string, unknown>): StoreDocument {
  const migrated = migrateDocument(plain);
  if (!isPlainObject(migrated.collections)) {
    throw new StoreError("STORE_INVARIANT", "migrated document has no collections object");
  }
  const schemaVersion = migrated.schemaVersion;
  if (schemaVersion < GENERATION_SCHEMA_VERSION) {
    // v1/v2 documents reached the runtime form only through tests that pin
    // migration STEPS, never through load(): the file and memory backends
    // run versioned records, and a pre-generation document would let a
    // stale token authorize a write to a re-put id. The runtime form
    // requires generations; the migration chain always produces them.
    throw new StoreError(
      "STORE_INVARIANT",
      `runtime documents require schema version ${GENERATION_SCHEMA_VERSION} or newer, got ${schemaVersion}`,
    );
  }
  const collectionsIn = migrated.collections as Record<string, unknown>;
  // Narrowed to a plain object by the hard check above.
  const generationsIn = migrated.generations as Record<string, unknown>;
  // At v3 the generation counters are part of the document shape, not an
  // optional extra: the writer ALWAYS emits them and the migration chain
  // ALWAYS materializes them. A v3 document without them was edited or
  // damaged outside the store, and silently treating them as empty would
  // drop deleted ids' generation history — a re-put under such an id would
  // restart at generation 1, exactly the stale-token match the counters
  // exist to prevent. Hard failure, like the malformed root.
  if (!isPlainObject(generationsIn)) {
    throw new StoreError(
      "STORE_GENERATIONS_MALFORMED",
      generationsIn === undefined
        ? "a schema version 3 document requires a generations field"
        : "store document has a malformed generations field (must be an id-keyed object)",
    );
  }
  const collections = {} as StoreDocument["collections"];
  const generations = {} as StoreDocument["generations"];
  for (const name of COLLECTION_KEYS) {
    const raw = collectionsIn[name];
    const col: Collection = new Map();
    const gens: Map<RecordId, number> = new Map();
    // Validate and copy the collection's generation counters ONCE: the
    // per-record loop below consults this map for every record, and
    // re-parsing the whole counters object per record would make a load
    // O(records x counters) instead of O(records + counters) — a real cost
    // on every startup and every file mutation (reloadLocked re-parses).
    const counterMap = generationsFor(name);
    // Seed the collection's generation map from the document's counters
    // FIRST: a marker without a live record (a deleted id whose generation
    // must survive) never enters the per-record loop below, so the counters
    // for empty collections would otherwise be silently dropped on load.
    for (const [id, gen] of counterMap) {
      gens.set(id, gen);
    }
    if (raw !== undefined) {
      if (!isPlainObject(raw)) {
        throw new StoreError(
          "STORE_INVARIANT",
          `collection ${name} is not an id-keyed object`,
        );
      }
      for (const [id, record] of Object.entries(raw)) {
        if (!isPlainObject(record)) {
          throw new StoreError(
            "STORE_INVARIANT",
            `collection ${name} has a non-object record under id ${JSON.stringify(id)}`,
          );
        }
        // Ids must satisfy the same contract the repository enforces: an id
        // the repository could never address (empty, whitespace-only, or a
        // reserved prototype key) would be dead weight that load() accepts
        // and every operation then refuses, so reject it here instead.
        if (typeof id !== "string" || id.length === 0 || id.trim().length === 0) {
          throw new StoreError(
            "STORE_INVARIANT",
            `collection ${name} has a record under an empty id`,
          );
        }
        if (id === "__proto__" || id === "constructor" || id === "prototype") {
          throw new StoreError(
            "STORE_INVARIANT",
            `collection ${name} has a record under the reserved id ${JSON.stringify(id)}`,
          );
        }
        const dataRaw = record.data;
        const version = record.version;
        const gen = record.gen;
        if (!isPlainObject(dataRaw)) {
          throw new StoreError(
            "STORE_INVARIANT",
            `collection ${name} record ${JSON.stringify(id)} has a non-object data payload`,
          );
        }
        if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
          throw new StoreError(
            "STORE_INVARIANT",
            `collection ${name} record ${JSON.stringify(id)} has a bad version ${JSON.stringify(version)}`,
          );
        }
        if (typeof gen !== "number" || !Number.isSafeInteger(gen) || gen < 1) {
          throw new StoreError(
            "STORE_INVARIANT",
            `collection ${name} record ${JSON.stringify(id)} has a bad generation ${JSON.stringify(gen)}`,
          );
        }
        // Stored payloads must satisfy the same contract every write was
        // validated against: a value that only LOOKS stored (a non-finite
        // number JSON.parse produced from "1e400", a reserved key) would be
        // silently REWRITTEN by the next serialization (Infinity becomes
        // null) — the load must reject it instead, so byte-level recovery
        // can pick an intact backup generation rather than legitimize the
        // lossy rewrite.
        const data: StoreRecord = requireStoredPayload(dataRaw, name, id);
        // The record's gen and the document's generation counter must agree:
        // the repository consults the counter when it bumps and the record
        // when it checks, so a disagreement would make the concurrency guard
        // answer differently depending on which one a code path reads.
        const counterGen = counterMap.get(id);
        if (counterGen !== undefined && counterGen !== gen) {
          throw new StoreError(
            "STORE_INVARIANT",
            `collection ${name} record ${JSON.stringify(id)} has generation ${gen} but the ` +
              `document's generation counter says ${counterGen}`,
          );
        }
        col.set(id, { id, version, gen, data });
        gens.set(id, gen);
      }
    }
    (collections as Record<string, Collection>)[name] = col;
    (generations as Record<string, Map<RecordId, number>>)[name] = gens;
  }
  return { schemaVersion, collections, generations };

  /** The parsed document's generation counters for one collection. */
  function generationsFor(collection: CollectionName): Map<RecordId, number> {
    const raw = generationsIn[collection];
    if (raw === undefined) {
      // A v3 document always carries a map per collection (even empty ones);
      // a missing entry is the same damage class as a missing root.
      throw new StoreError(
        "STORE_GENERATIONS_MALFORMED",
        `a schema version 3 document requires a generations entry for collection ${collection}`,
      );
    }
    if (!isPlainObject(raw)) {
      // A malformed per-collection map (null, an array, a number...) is the
      // SAME damage class as a missing one: the generations structure is
      // broken, not a record's value. Treating it as recoverable corruption
      // (STORE_INVARIANT) would archive the live file and restore an older
      // backup, silently dropping records and their generation history. Fail
      // closed with the file untouched, exactly like the missing-entry branch.
      throw new StoreError(
        "STORE_GENERATIONS_MALFORMED",
        `collection ${collection} has a non-object generations entry`,
      );
    }
    const out = new Map<RecordId, number>();
    for (const [id, gen] of Object.entries(raw)) {
      if (typeof gen !== "number" || !Number.isSafeInteger(gen) || gen < 1) {
        // A bad counter value (non-number, non-integer, < 1) is structural
        // damage to the generations map, not byte corruption in a record:
        // recovering from an older backup would silently rewrite the affected
        // id's generation history. Fail closed with the file untouched, like a
        // missing or malformed map above.
        throw new StoreError(
          "STORE_GENERATIONS_MALFORMED",
          `collection ${collection} has a bad generation counter for id ${JSON.stringify(id)}`,
        );
      }
      out.set(id, gen);
    }
    return out;
  }
}
