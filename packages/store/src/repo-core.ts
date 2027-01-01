/**
 * Shared repository logic for both store backends.
 *
 * The file backend and the in-memory backend are the SAME operations over
 * two documents (one persisted, one not). Everything collection-level —
 * validation, optimistic concurrency, copy-in/copy-out semantics — lives
 * here so the two implementations cannot drift apart. Each backend keeps
 * only its load/save hook.
 *
 * Concurrency model (both backends):
 *  - put: insert when absent; overwrite when `expectedVersion` matches the
 *    stored version; CONFLICT when the record changed under the caller.
 *  - update: read-modify-write guarded by `expectedVersion`; the mutator
 *    runs on a copy, so throwing inside it leaves the stored record alone.
 *  - delete: guarded the same way; deleting an already-deleted record is
 *    NOT_FOUND, not a silent no-op.
 */
import { StoreError, type StoreErrorCode } from "./errors.ts";
import {
  COLLECTION_NAMES,
  cloneValue,
  collectionOf,
  generationsOf,
  type Collection,
  type CollectionName,
  type RecordId,
  type StoreDocument,
  type StoreRecord,
  type StoredRecord,
} from "./types.ts";

/**
 * Diagnostic representation of an arbitrary rejected argument. JSON.stringify
 * throws on bigints and on circular structures, and even String() throws for
 * a prototype-less cyclic object, and a validator must never die with an
 * untyped TypeError while building its typed error, so every conversion
 * failure degrades to a constant description.
 */
function diagnose(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "undefined";
  } catch {
    try {
      return String(value);
    } catch {
      return "<unrepresentable value>";
    }
  }
}

/** Check a collection name is one of the known ones. */
export function requireCollectionName(name: unknown): CollectionName {
  if (typeof name !== "string" || !(COLLECTION_NAMES as readonly string[]).includes(name)) {
    throw new StoreError(
      "STORE_VALIDATION",
      `collection must be one of ${COLLECTION_NAMES.join(", ")}, got ${diagnose(name)}`,
    );
  }
  // includes() cannot narrow; the membership check above is the assertion.
  return name as CollectionName;
}

/**
 * Keys that must never appear as record ids or as data keys: assigning them
 * on a plain object invokes the inherited prototype setter instead of
 * creating an own property, which would silently drop the record/field (and
 * can poison the prototype). The API layer rejects the same trio.
 */
const FORBIDDEN_KEYS: readonly string[] = ["__proto__", "constructor", "prototype"];

/** True when a plain-object key is one of the prototype-poisoning keys. */
export function isForbiddenKey(key: string): boolean {
  return FORBIDDEN_KEYS.includes(key);
}

/** Check an id is a non-empty string (ids are keys, so no whitespace-only). */
export function requireId(id: unknown, label: string = "id"): RecordId {
  if (typeof id !== "string" || id.length === 0 || id.trim().length === 0) {
    throw new StoreError(
      "STORE_VALIDATION",
      `${label} must be a non-empty string, got ${diagnose(id)}`,
    );
  }
  if (isForbiddenKey(id)) {
    throw new StoreError(
      "STORE_VALIDATION",
      `${label} ${diagnose(id)} is reserved and cannot be used as a record id`,
    );
  }
  return id;
}

/**
 * Validate a record payload: plain JSON-compatible data only. Class
 * instances, Maps, Sets and functions cannot round-trip through the file
 * backend, so accepting them would make the two backends diverge.
 *
 * Returns a SNAPSHOT of the payload, not the caller's object: the snapshot
 * is built DURING validation, so every property (and every getter) is read
 * exactly once, validation and storage see the same values, and a later
 * mutation of the input can never alias stored state.
 */
export function requireRecordData(data: unknown): StoreRecord {
  return snapshotRecordData(data, "record data");
}

/**
 * Validate one payload against the record contract and return its detached
 * snapshot. `label` names the payload in error messages (the load path uses
 * it to point at the offending collection and id).
 */
export function snapshotRecordData(data: unknown, label: string): StoreRecord {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new StoreError(
      "STORE_VALIDATION",
      `${label} must be a plain object`,
    );
  }
  return snapshotJsonCompatible(data, label, new Set()) as StoreRecord;
}

/**
 * Validate a value as plain JSON-compatible data AND copy it in the same
 * traversal. Reading every property exactly once is the point: a getter
 * (or a Proxy) can return a different value on each read, so validating
 * one read and storing another would store data the contract never
 * approved — and the file and memory backends could then disagree.
 *
 * The returned structure is built with explicit property definitions, so a
 * key like "__proto__" can never invoke the inherited setter (such keys are
 * rejected anyway; the copy path defends on its own).
 */
function snapshotJsonCompatible(value: unknown, label: string, seen: Set<object>): unknown {
  if (value === null) {
    return null;
  }
  // Only JSON-representable primitives pass: undefined, functions, symbols,
  // bigints, NaN and the infinities all serialize lossily (to null or to an
  // error), so accepting them would let the two backends diverge.
  const type = typeof value;
  if (type !== "object") {
    if (type === "string" || type === "boolean") {
      return value;
    }
    if (type === "number" && Number.isFinite(value as number)) {
      // -0 serializes to `0` and reloads as +0, so ACCEPTING it would let
      // the memory backend keep -0 while the file backend silently rewrites
      // it to 0 on the next persist — the two backends would diverge with
      // no error anywhere. Normalize to +0 so what is stored is what
      // round-trips.
      return value === 0 ? 0 : value;
    }
    throw new StoreError(
      "STORE_VALIDATION",
      `${label} must be JSON-compatible (string, boolean, finite number, null), got ${type}`,
    );
  }
  const obj = value as object;
  if (seen.has(obj)) {
    throw new StoreError(
      "STORE_VALIDATION",
      `${label} contains a reference cycle; store records must be acyclic JSON data`,
    );
  }
  seen.add(obj);
  try {
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(obj) !== Array.prototype) {
        throw new StoreError(
          "STORE_VALIDATION",
          `${label} is an array subclass; store records must be plain JSON data`,
        );
      }
      // An array carrying extra OWN properties (e.g. a planted `map`) is not
      // plain data: JSON.stringify drops those properties while a deep copy
      // through .map() can end up aliasing the original. Accept only arrays
      // whose own property names are exactly array indices + length.
      const ownKeys = Object.getOwnPropertyNames(obj);
      const indexRe = /^(0|[1-9][0-9]*)$/;
      for (const key of ownKeys) {
        if (key === "length") {
          continue;
        }
        // A numeric-looking name that is NOT a canonical array index (e.g.
        // "4294967295", "01", "1.0") is an extra own property that the array
        // copy would silently drop — reject it exactly like a non-numeric one.
        const index = Number(key);
        if (
          !indexRe.test(key) ||
          !Number.isSafeInteger(index) ||
          index < 0 ||
          index >= 2 ** 32 - 1 ||
          String(index) !== key
        ) {
          throw new StoreError(
            "STORE_VALIDATION",
            `${label} is an array with extra own property ${JSON.stringify(key)}; ` +
              "store records must be plain JSON data",
          );
        }
      }
      const out: unknown[] = [];
      // Index-addressed access, NOT for-of: for-of calls the array's
      // Symbol.iterator, which is a writable own property a caller can
      // override to feed the snapshot different values than the indices
      // hold (validation would then approve one array and store another).
      const count = (value as unknown[]).length;
      for (let index = 0; index < count; index++) {
        out.push(snapshotJsonCompatible((value as unknown[])[index], label, seen));
      }
      return out;
    }
    if (Object.getPrototypeOf(obj) !== Object.prototype && Object.getPrototypeOf(obj) !== null) {
      throw new StoreError(
        "STORE_VALIDATION",
        `${label} must be plain JSON-compatible data (no class instances, Maps, Sets or Dates)`,
      );
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (isForbiddenKey(k)) {
        throw new StoreError(
          "STORE_VALIDATION",
          `${label} uses the reserved key ${JSON.stringify(k)}; store data must be prototype-safe JSON`,
        );
      }
      Object.defineProperty(out, k, {
        value: snapshotJsonCompatible(v, `${label}.${k}`, seen),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return out;
  } finally {
    seen.delete(obj);
  }
}

/** Check an expectedVersion argument: undefined (unconditional) or >= 1. */
export function requireExpectedVersion(expectedVersion: unknown): number | undefined {
  if (expectedVersion === undefined) {
    return undefined;
  }
  if (typeof expectedVersion !== "number" || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
    throw new StoreError(
      "STORE_VALIDATION",
      `expectedVersion must be a positive integer or undefined, got ${diagnose(expectedVersion)}`,
    );
  }
  return expectedVersion;
}

/**
 * Check an expectedVersion PAIR argument: undefined (unconditional), or an
 * object carrying both the generation and the version the caller read.
 * A bare number is accepted as version N of generation 1 — the only shape
 * a pre-generations record could ever have — so existing callers that pass
 * a plain version keep working, with generation-1 semantics.
 */
export function requireExpectedVersionPair(
  expectedVersion: ExpectedVersion | number | undefined,
): ExpectedVersion | undefined {
  if (expectedVersion === undefined) {
    return undefined;
  }
  if (typeof expectedVersion === "number") {
    return { gen: 1, version: requireExpectedVersion(expectedVersion)! };
  }
  if (
    typeof expectedVersion !== "object" ||
    expectedVersion === null ||
    Array.isArray(expectedVersion)
  ) {
    throw new StoreError(
      "STORE_VALIDATION",
      `expectedVersion must be a positive integer, a {gen, version} pair, or undefined, got ${diagnose(expectedVersion)}`,
    );
  }
  const gen = (expectedVersion as { gen?: unknown }).gen;
  const version = (expectedVersion as { version?: unknown }).version;
  if (
    typeof gen !== "number" ||
    !Number.isSafeInteger(gen) ||
    gen < 1 ||
    typeof version !== "number" ||
    !Number.isSafeInteger(version) ||
    version < 1
  ) {
    throw new StoreError(
      "STORE_VALIDATION",
      `expectedVersion must carry a positive integer gen and version, got ${diagnose(expectedVersion)}`,
    );
  }
  return { gen, version };
}

/** The caller-side concurrency token: the (generation, version) pair read. */
export interface ExpectedVersion {
  readonly gen: number;
  readonly version: number;
}

// ---------------------------------------------------------------------------
// Collection operations (shared by both backends)
// ---------------------------------------------------------------------------

/** All records of one collection, id-ordered for determinism. */
export function listRecords(
  doc: StoreDocument,
  name: CollectionName,
): StoredRecord[] {
  const col = collectionOf(doc, name);
  return [...col.keys()].sort(compareIds).map((id) => cloneStored(col.get(id)!));
}

/** Ids sort as strings; numeric-looking ids still sort lexicographically. */
function compareIds(a: RecordId, b: RecordId): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** One record copy, or undefined when absent. */
export function getRecord(
  doc: StoreDocument,
  name: CollectionName,
  id: RecordId,
): StoredRecord | undefined {
  const col = collectionOf(doc, name);
  const stored = col.get(id);
  return stored === undefined ? undefined : cloneStored(stored);
}

/** One record copy; throws NOT_FOUND when absent. */
export function requireRecord(
  doc: StoreDocument,
  name: CollectionName,
  id: RecordId,
): StoredRecord {
  const stored = getRecord(doc, name, id);
  if (stored === undefined) {
    throw new StoreError("NOT_FOUND", `no ${name} record with id ${diagnose(id)}`);
  }
  return stored;
}

/** Copy a stored record for hand-out: the caller can never mutate the store. */
function cloneStored(stored: StoredRecord): StoredRecord {
  return { id: stored.id, version: stored.version, gen: stored.gen, data: cloneValue(stored.data) };
}

/**
 * The CURRENT record generation for one id: 0 when absent, the persisted
 * gen when a record (or a generation marker) exists. A generation marker is
 * kept on delete, so the id's deletion count survives and the next insert
 * under the same id becomes a NEW generation that no pre-delete
 * expectedVersion can match.
 */
function currentGeneration(doc: StoreDocument, name: CollectionName, id: RecordId): number {
  return generationsOf(doc, name).get(id) ?? 0;
}

/**
 * Insert a record, or overwrite an existing one when `expectedVersion`
 * matches. Returns the stored record copy (version 1 for a fresh insert,
 * bumped by exactly 1 for a guarded overwrite).
 *
 * The guard is on the (generation, version) PAIR. A record's version
 * restarts at 1 after the id was deleted and re-put, so a version alone
 * could never tell a stale writer apart from a current one; the generation
 * (which counts delete + re-put cycles per id) does. A fresh insert under a
 * previously used id lands in the next generation, and a pre-delete token
 * conflicts against it instead of overwriting the replacement.
 *
 * Refused from inside an update mutator (see {@link updateRecord}): such a
 * write lands either before or after the outer write-back depending on the
 * backend, and in both orders the outcome is a silently lost update.
 */
export function putRecord(
  doc: StoreDocument,
  name: CollectionName,
  id: RecordId,
  data: StoreRecord,
  expectedVersion?: ExpectedVersion | number,
): StoredRecord {
  requireNoMutatorActive();
  // The snapshot IS the stored payload: validation and storage read the
  // caller's object exactly once (see {@link snapshotRecordData}).
  const snapshot = requireRecordData(data);
  const expected = requireExpectedVersionPair(expectedVersion);
  const col = collectionOf(doc, name);
  const gens = generationsOf(doc, name);
  const existing = col.get(id);
  if (existing === undefined) {
    if (expected !== undefined) {
      throw new StoreError(
        "NOT_FOUND",
        `no ${name} record with id ${diagnose(id)} to overwrite (expectedVersion was given)`,
      );
    }
    // Fresh insert: the id's next generation. A previously used id moves to
    // gen+1 so no stale token from the deleted record can match this one;
    // a brand-new id starts at generation 1. Refused before either map is
    // touched when the increment would leave the safe-integer range — a
    // generation the loader would reject must never be PERSISTED (same
    // rule as the version increment below).
    const gen = nextGeneration(name, id, currentGeneration(doc, name, id));
    gens.set(id, gen);
    const stored: StoredRecord = { id, version: 1, data: snapshot, gen };
    col.set(id, stored);
    return cloneStored(stored);
  }
  if (
    expected !== undefined &&
    (existing.gen !== expected.gen || existing.version !== expected.version)
  ) {
    throw conflict(name, id, existing.version, expected, existing.gen);
  }
  const stored: StoredRecord = {
    id,
    version: nextVersion(name, id, existing.version),
    data: snapshot,
    gen: existing.gen,
  };
  col.set(id, stored);
  return cloneStored(stored);
}

/**
 * The next optimistic-concurrency version, refused before the collection is
 * touched when the increment would leave the safe-integer range. A version
 * the loader would reject as invalid must never be PERSISTED: the write
 * would succeed and the next load would fail, pushing the (already
 * committed) state into the corrupt-file recovery path.
 */
function nextVersion(name: CollectionName, id: RecordId, current: number): number {
  const next = current + 1;
  if (!Number.isSafeInteger(next)) {
    throw new StoreError(
      "STORE_VALIDATION",
      `${name} record ${diagnose(id)} is at version ${current}; the version cannot be ` +
        "incremented further within the safe integer range",
    );
  }
  return next;
}

/** Same rule as {@link nextVersion}, for the per-id generation counter. */
function nextGeneration(name: CollectionName, id: RecordId, current: number): number {
  const next = current + 1;
  if (!Number.isSafeInteger(next)) {
    throw new StoreError(
      "STORE_VALIDATION",
      `${name} id ${diagnose(id)} has been recycled ${current} times; the generation ` +
        "cannot be incremented further within the safe integer range",
    );
  }
  return next;
}

/**
 * Guarded read-modify-write. The mutator receives a writable copy of the
 * payload and returns the new payload; a throw inside the mutator leaves
 * the stored record completely untouched.
 *
 * Mutating from inside a mutator is refused, not merely discouraged. A
 * mutator that writes to the store runs its writes either inline (memory
 * backend, before the outer write-back) or deferred (file backend, after
 * the outer write-back through the persist mutex); in both orders the
 * outer update's own write can silently discard or reorder the nested one.
 * Mutators must compute, not mutate — fail closed with STORE_VALIDATION.
 */
export function updateRecord(
  doc: StoreDocument,
  name: CollectionName,
  id: RecordId,
  mutate: (data: StoreRecord) => StoreRecord,
  expectedVersion?: ExpectedVersion | number,
): StoredRecord {
  const expected = requireExpectedVersionPair(expectedVersion);
  if (typeof mutate !== "function") {
    throw new StoreError("STORE_VALIDATION", "update mutator must be a function");
  }
  const col = collectionOf(doc, name);
  const existing = col.get(id);
  if (existing === undefined) {
    throw new StoreError("NOT_FOUND", `no ${name} record with id ${diagnose(id)}`);
  }
  if (expected !== undefined && (existing.gen !== expected.gen || existing.version !== expected.version)) {
    throw conflict(name, id, existing.version, expected, existing.gen);
  }
  let nextData: StoreRecord;
  MUTATOR_DEPTH += 1;
  try {
    const workingCopy = cloneValue(existing.data) as StoreRecord;
    // The snapshot the validator builds IS the stored payload: the mutator's
    // return value is read exactly once and never aliased into the store.
    nextData = requireRecordData(mutate(workingCopy));
  } finally {
    MUTATOR_DEPTH -= 1;
  }
  const stored: StoredRecord = {
    id,
    version: nextVersion(name, id, existing.version),
    data: nextData,
    gen: existing.gen,
  };
  col.set(id, stored);
  return cloneStored(stored);
}

/**
 * Depth counter for mutators currently running. While it is non-zero, EVERY
 * repository mutation is refused: a mutator that mutates the store (the same
 * record, or a different one) runs its writes either inline-before-writeback
 * or deferred-after-writeback depending on the backend, and in both cases the
 * outer update's own write can silently discard or reorder the nested one.
 * Mutators must compute, not mutate.
 */
let MUTATOR_DEPTH = 0;

/** Refuse mutations issued from inside an update mutator. */
export function requireNoMutatorActive(): void {
  if (MUTATOR_DEPTH > 0) {
    throw new StoreError(
      "STORE_VALIDATION",
      "cannot mutate the store from inside an update mutator: mutators must " +
        "compute the new payload and return it, not write to the store themselves",
    );
  }
}

/** Guarded delete; NOT_FOUND when absent; refused inside a mutator. */
export function deleteRecord(
  doc: StoreDocument,
  name: CollectionName,
  id: RecordId,
  expectedVersion?: ExpectedVersion | number,
): void {
  requireNoMutatorActive();
  const expected = requireExpectedVersionPair(expectedVersion);
  const col = collectionOf(doc, name);
  const existing = col.get(id);
  if (existing === undefined) {
    throw new StoreError("NOT_FOUND", `no ${name} record with id ${diagnose(id)}`);
  }
  if (expected !== undefined && (existing.gen !== expected.gen || existing.version !== expected.version)) {
    throw conflict(name, id, existing.version, expected, existing.gen);
  }
  // The record goes, but its GENERATION marker stays: the next put under
  // this id becomes gen+1, so a stale expectedVersion read from the deleted
  // record can never authorize a write to the replacement record.
  col.delete(id);
}

/** The single conflict error shape, so callers can match on it reliably. */
function conflict(
  name: CollectionName,
  id: RecordId,
  actualVersion: number,
  expected: ExpectedVersion | undefined,
  actualGen: number,
): StoreError {
  return new StoreError(
    "CONFLICT",
    `${name} record ${diagnose(id)} changed under you: stored (generation, version) ` +
      `(${actualGen}, ${actualVersion}), caller expected ` +
      (expected === undefined
        ? "a fresh insert"
        : `(${expected.gen}, ${expected.version})`),
  );
}

/** Count records in one collection. */
export function countRecords(doc: StoreDocument, name: CollectionName): number {
  return collectionOf(doc, name).size;
}

/**
 * First error code that is not one of the expected ones — used by the
 * backends' failure paths to rethrow only genuinely unexpected failures.
 */
export function unexpectedCode(err: unknown, allowed: readonly StoreErrorCode[]): StoreErrorCode | null {
  if (err instanceof StoreError && !allowed.includes(err.code)) {
    return err.code;
  }
  return null;
}
