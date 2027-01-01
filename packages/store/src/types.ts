/**
 * Store shapes shared by both backends (file + memory).
 *
 * A collection is a keyed set of versioned records; a document is the
 * whole on-disk (or in-memory) state: schema version + all collections.
 * Records are plain JSON-compatible data — no classes, no functions, no
 * Dates — so the file backend serializes them losslessly and both
 * backends behave identically for equal call sequences.
 */
import { StoreError } from "./errors.ts";

/** A record must be a plain JSON-compatible object. */
export type StoreRecord = Record<string, unknown>;

/** Any id value. Collection-specific validation narrows this per domain. */
export type RecordId = string;

/** Every collection the Rung store knows, with its record kind. */
export type CollectionName =
  | "ladders"
  | "rungs"
  | "wallets"
  | "outbox"
  | "jobs"
  | "audit";

/** All collection names, as a plain list for validation. */
export const COLLECTION_NAMES: readonly CollectionName[] = [
  "ladders",
  "rungs",
  "wallets",
  "outbox",
  "jobs",
  "audit",
] as const;

/** One stored record: caller payload plus store-managed metadata. */
export interface StoredRecord<T extends StoreRecord = StoreRecord> {
  /** Caller-chosen unique id within the collection. */
  readonly id: RecordId;
  /**
   * Optimistic-concurrency version. Starts at 1 on put; every successful
   * update that changes the payload increments it by exactly 1.
   */
  readonly version: number;
  /**
   * The caller payload (copied on the way in, handed out as a copy).
   */
  readonly data: T;
  /**
   * The record's GENERATION: it starts at 1 with the first record ever
   * written under this id and increments again on every delete + re-put of
   * the same id. It exists so a stale expectedVersion read from the previous
   * record can never authorize a write to the replacement record: both
   * restart at version 1, but their generations differ, and every guarded
   * write requires the whole (gen, version) pair to match.
   */
  readonly gen: number;
}

/** One collection: id -> record. */
export type Collection<T extends StoreRecord = StoreRecord> = Map<RecordId, StoredRecord<T>>;

/** The whole store document. */
export interface StoreDocument {
  /** On-disk schema version; raised only by registered migrations. */
  readonly schemaVersion: number;
  readonly collections: {
    readonly ladders: Collection;
    readonly rungs: Collection;
    readonly wallets: Collection;
    readonly outbox: Collection;
    readonly jobs: Collection;
    readonly audit: Collection;
  };
  /**
   * Per-collection record GENERATION counters (id -> gen). Generation
   * counts delete + re-put cycles per id, so a stale expectedVersion from a
   * deleted record can never authorize a write to its replacement: both
   * records restart at version 1, but the replacement carries the next
   * generation and the stale (gen, version) pair no longer matches.
   * Persisted with the document; absent on disk means generation 0.
   */
  readonly generations: {
    readonly ladders: Map<RecordId, number>;
    readonly rungs: Map<RecordId, number>;
    readonly wallets: Map<RecordId, number>;
    readonly outbox: Map<RecordId, number>;
    readonly jobs: Map<RecordId, number>;
    readonly audit: Map<RecordId, number>;
  };
}

/** Create an empty document at the given schema version. */
export function emptyDocument(schemaVersion: number = CURRENT_SCHEMA_VERSION): StoreDocument {
  return {
    schemaVersion,
    collections: {
      ladders: new Map(),
      rungs: new Map(),
      wallets: new Map(),
      outbox: new Map(),
      jobs: new Map(),
      audit: new Map(),
    },
    generations: {
      ladders: new Map(),
      rungs: new Map(),
      wallets: new Map(),
      outbox: new Map(),
      jobs: new Map(),
      audit: new Map(),
    },
  };
}

/** The schema version this build writes. */
export const CURRENT_SCHEMA_VERSION = 3 as const;

/** Schema versions this build can read (must include CURRENT). */
export const READABLE_SCHEMA_VERSIONS: readonly number[] = [1, 2, 3] as const;

/**
 * Deep-copy a JSON-compatible value. Plain objects and plain arrays only:
 * Maps, Sets, class instances and functions are not store data and are
 * rejected by validation before they ever get here.
 *
 * Copies are built with explicit property definitions rather than
 * assignment, so a key like "__proto__" can never invoke the inherited
 * setter (validation rejects such keys anyway; this keeps the copy path
 * prototype-safe on its own). Arrays are always copied as fresh real
 * arrays — validation rejects array subtypes, but this path defends on
 * its own so a planted own `map` property can never alias the original.
 */
export function cloneValue<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    const obj = value as object;
    if (Object.getPrototypeOf(obj) === Array.prototype) {
      return (value as unknown as unknown[]).map((item) => cloneValue(item)) as unknown as T;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      Object.defineProperty(out, k, {
        value: cloneValue(v),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return out as unknown as T;
  }
  return value;
}

/** Collection lookup that throws STORE_VALIDATION on a bad name. */
export function collectionOf(
  doc: StoreDocument,
  name: CollectionName,
): Collection {
  const col = doc.collections[name];
  if (col === undefined) {
    // Unreachable for the current union but keeps a bad cast honest.
    throw new StoreError("STORE_VALIDATION", `unknown collection ${String(name)}`);
  }
  return col;
}

/**
 * Generation-counter lookup for one collection. Always defined for the
 * current union; a legacy document that predated generations (schema
 * versions 1-2) gets an empty map installed lazily by the migration to v3,
 * so a missing map here is a cast bug, not data.
 */
export function generationsOf(
  doc: StoreDocument,
  name: CollectionName,
): Map<RecordId, number> {
  const gen = doc.generations[name];
  if (gen === undefined) {
    throw new StoreError("STORE_VALIDATION", `unknown collection ${String(name)}`);
  }
  return gen;
}
