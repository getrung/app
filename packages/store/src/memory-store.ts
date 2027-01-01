/**
 * In-memory backend for the Rung store: same repository contract as the
 * file backend, no persistence. Used by tests and by in-process callers
 * that need the exact semantics (versioning, copy-in/copy-out, typed
 * errors) without touching the filesystem.
 *
 * Determinism: no wall-clock time, no randomness, id-ordered listings —
 * the same call sequence on two fresh stores yields identical documents.
 */
import {
  emptyDocument,
  type CollectionName,
  type RecordId,
  type StoreRecord,
  type StoredRecord,
} from "./types.ts";
import {
  countRecords,
  deleteRecord,
  getRecord,
  listRecords,
  putRecord,
  requireCollectionName,
  requireId,
  requireNoMutatorActive,
  requireRecord,
  updateRecord,
  type ExpectedVersion,
} from "./repo-core.ts";

export class MemoryStore {
  private doc = emptyDocument();

  /** All records of one collection, id-ordered. */
  list(collection: CollectionName): StoredRecord[] {
    requireCollectionName(collection);
    return listRecords(this.doc, collection);
  }

  /** One record copy, or undefined. */
  get(collection: CollectionName, id: RecordId): StoredRecord | undefined {
    requireCollectionName(collection);
    requireId(id);
    return getRecord(this.doc, collection, id);
  }

  /** One record copy; NOT_FOUND when absent. */
  getOrFail(collection: CollectionName, id: RecordId): StoredRecord {
    requireCollectionName(collection);
    requireId(id);
    return requireRecord(this.doc, collection, id);
  }

  /** Insert or guarded-overwrite one record. */
  put(collection: CollectionName, id: RecordId, data: StoreRecord, expectedVersion?: ExpectedVersion | number): StoredRecord {
    requireCollectionName(collection);
    requireId(id);
    return putRecord(this.doc, collection, id, data, expectedVersion);
  }

  /** Guarded read-modify-write; the mutator runs on a copy. */
  update(
    collection: CollectionName,
    id: RecordId,
    mutate: (data: StoreRecord) => StoreRecord,
    expectedVersion?: ExpectedVersion | number,
  ): StoredRecord {
    requireCollectionName(collection);
    requireId(id);
    requireNoMutatorActive();
    return updateRecord(this.doc, collection, id, mutate, expectedVersion);
  }

  /** Guarded delete; NOT_FOUND when absent. */
  delete(collection: CollectionName, id: RecordId, expectedVersion?: ExpectedVersion | number): void {
    requireCollectionName(collection);
    requireId(id);
    deleteRecord(this.doc, collection, id, expectedVersion);
  }

  /** Number of records in one collection. */
  count(collection: CollectionName): number {
    requireCollectionName(collection);
    return countRecords(this.doc, collection);
  }
}
