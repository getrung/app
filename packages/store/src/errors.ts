/**
 * Typed error codes for the Rung store package.
 *
 * Every error thrown here carries a stable `code` so callers (and later
 * lanes) can branch without string matching. Codes are grouped:
 *  - NOT_FOUND / CONFLICT: normal operation outcomes (missing record,
 *    lost optimistic-concurrency race);
 *  - STORE_M_*: schema/migration problems (bad version, failing migration);
 *  - STORE_CORRUPT / STORE_IO / STORE_VALIDATION: persistence-layer
 *    failures (unreadable or inconsistent files, OS errors, bad arguments).
 */

/** Base error for the Rung store package. */
export class StoreError extends Error {
  readonly code: StoreErrorCode;

  constructor(code: StoreErrorCode, message: string) {
    super(message);
    this.name = "StoreError";
    this.code = code;
  }
}

/** Discriminated union of every error code this package can emit. */
export type StoreErrorCode =
  /** No record with the given id in the given collection. */
  | "NOT_FOUND"
  /**
   * Optimistic concurrency: the record (or collection) changed after the
   * caller read it; re-read and retry. Never overwrite silently.
   */
  | "CONFLICT"
  /**
   * The stored schema version is unknown to this build (newer file than
   * the code, or out of range).
   */
  | "STORE_M_UNKNOWN_VERSION"
  /**
   * A migration registered for the gap is not a function, or a migration
   * returned a value that does not look like the target collection.
   */
  | "STORE_M_BAD_MIGRATION"
  /**
   * A migration threw while running; the raw file is preserved for
   * recovery and the store refuses to continue on a half-migrated file.
   */
  | "STORE_M_FAILED"
  /**
   * The file exists but its content is not a parseable store document
   * (truncated write, not JSON, wrong root shape). Recovery comes from
   * the rotating backups, never from the corrupt file itself.
   */
  | "STORE_CORRUPT"
  /** The file content parsed but violates the document invariants. */
  | "STORE_INVARIANT"
  /**
   * The document's `generations` field is present but not an id-keyed
   * object. Hard failure (no backup substitution): the file parses, so
   * backup recovery would silently drop its records and the generation
   * history that keeps stale concurrency tokens from matching.
   */
  | "STORE_GENERATIONS_MALFORMED"
  /** The operating system refused a store file operation. */
  | "STORE_IO"
  /** Invalid arguments to a store API (bad id, bad options, bad record). */
  | "STORE_VALIDATION";

/** True when the error is a store error carrying the given code(s). */
export function isStoreError(err: unknown, ...codes: StoreErrorCode[]): err is StoreError {
  if (!(err instanceof StoreError)) {
    return false;
  }
  return codes.length === 0 || codes.includes(err.code);
}
