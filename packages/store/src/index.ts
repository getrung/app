/**
 * Rung store: public exports.
 *
 * Durable JSON persistence for ladders, rungs, wallets, the notification
 * outbox, job state and audit events. Two interchangeable backends with
 * one repository contract:
 *  - {@link FileStore}: atomic JSON file persistence (write-temp + fsync +
 *    rename + directory fsync), schema version + migrations, corruption
 *    detection with backup recovery, optimistic concurrency;
 *  - {@link MemoryStore}: the same semantics in memory, for tests.
 *
 * Zero dependencies: Node 24 built-ins only.
 */
export {
  StoreError,
  isStoreError,
  type StoreErrorCode,
} from "./errors.ts";
export {
  CURRENT_SCHEMA_VERSION,
  COLLECTION_NAMES,
  READABLE_SCHEMA_VERSIONS,
  cloneValue,
  emptyDocument,
  type Collection,
  type CollectionName,
  type RecordId,
  type StoreDocument,
  type StoreRecord,
  type StoredRecord,
} from "./types.ts";
export type { ExpectedVersion } from "./repo-core.ts";
export {
  canMigrateToCurrent,
  deleteMigrationStepForTest,
  documentFromPlain,
  migrateDocument,
  migrateV1ToV2,
  migrateV2ToV3,
  readableSchemaVersions,
  type MigrationStep,
} from "./migrations.ts";
export {
  FileStore,
  BACKUP_COUNT,
  resetStoreDir,
  storePaths,
  type FileStoreOptions,
  type FileStorePaths,
} from "./file-store.ts";
export { MemoryStore } from "./memory-store.ts";
