/**
 * LadderStore implementations.
 *
 * Two interchangeable backends behind the one {@link LadderStore} port:
 *  - {@link InMemoryLadderStore}: the process-local default so the API runs
 *    standalone and tests stay hermetic — data dies with the process;
 *  - {@link PersistentLadderStore}: durable ladders on disk, backed by the
 *    packages/store file store (atomic write-temp + fsync + rename + dir
 *    fsync, rotating backups, corruption detection). Opened through
 *    {@link openPersistentLadderStore}, which fails closed: a store
 *    directory whose data cannot be recovered refuses to open rather than
 *    silently starting empty.
 *
 * Nothing in the handlers touches either class directly, only the port; a
 * deployment picks the backend through `startServer({ store })`.
 */
import { stat as fsStat } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import { StoreError, type LadderStore, type NewLadder, type RungClosePatch, type StoredLadder } from "./ports.ts";
import {
  FileStore,
  isStoreError as isRepoStoreError,
  storePaths,
  type StoredRecord,
} from "../../../packages/store/src/index.ts";

/** Upper bound on stored ladders: create rejects beyond this (DoS guard). */
export const MAX_STORED_LADDERS = 10_000;

export class InMemoryLadderStore implements LadderStore {
  private readonly ladders = new Map<string, StoredLadder>();

  async create(input: NewLadder): Promise<StoredLadder> {
    if (this.ladders.has(input.id)) {
      throw new StoreError("CONFLICT", `ladder id already exists: ${input.id}`);
    }
    if (this.ladders.size >= MAX_STORED_LADDERS) {
      throw new StoreError("CONFLICT", "ladder store is full");
    }
    const stored: StoredLadder = {
      id: input.id,
      owner: input.owner,
      heir: input.heir,
      createdAtMs: input.createdAtMs,
      params: { ...input.params },
      rungs: input.rungs.map((r) => ({ ...r, term: { ...r.term } })),
    };
    this.ladders.set(stored.id, stored);
    return stored;
  }

  async get(id: string): Promise<StoredLadder | undefined> {
    return this.ladders.get(id);
  }

  async list(): Promise<readonly StoredLadder[]> {
    return [...this.ladders.values()];
  }

  async closeRung(id: string, index: number, patch: RungClosePatch): Promise<StoredLadder> {
    const ladder = this.ladders.get(id);
    if (ladder === undefined) {
      throw new StoreError("NOT_FOUND", `no ladder with id ${id}`);
    }
    const rung = ladder.rungs.find((r) => r.index === index);
    if (rung === undefined) {
      throw new StoreError("NOT_FOUND", `ladder ${id} has no rung index ${index}`);
    }
    if (rung.status !== "funded") {
      throw new StoreError("CONFLICT", `rung ${index} is already closed (${rung.status})`);
    }
    rung.status = patch.status;
    rung.closedAtHeight = patch.closedAtHeight;
    return ladder;
  }

  async healthCheck(): Promise<void> {
    // In-memory: healthy whenever the process is alive. The map access below
    // makes the check real (a corrupted store would throw) without pretending
    // there is a remote dependency to ping.
    const size = this.ladders.size;
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new StoreError("CONFLICT", "store is in an invalid state");
    }
  }
}

// ---------------------------------------------------------------------------
// Persistent backend (packages/store file store)
// ---------------------------------------------------------------------------

/**
 * The collection every ladder lives in inside the packages/store document.
 * One collection for the whole port: a ladder is stored as a single record
 * (params + rungs together), so a rung close is one atomic file write.
 */
const LADDERS_COLLECTION = "ladders" as const;

/** Alias for the store package's record shape, used by the read path below. */
type LadderRecord = StoredRecord;

/** On-disk record payload for one ladder (plain JSON, packages/store contract). */
interface LadderData {
  [key: string]: unknown;
  owner: string;
  heir: string;
  createdAtMs: number;
  params: NewLadder["params"];
  rungs: Array<{
    index: number;
    term: {
      index: number;
      payer: string;
      payee: string;
      expiryHeight: number;
      maxFeeMicroNoid: number;
      amountMicroNoid: number;
    };
    status: "funded" | "closed-by-owner" | "closed-by-heir";
    closedAtHeight?: number;
  }>;
}

/**
 * Options for {@link openPersistentLadderStore}.
 */
export interface PersistentLadderStoreOptions {
  /**
   * Upper bound on stored ladders (default {@link MAX_STORED_LADDERS}).
   * Overridable so tests can exercise the guard without 10k fsyncs.
   */
  readonly maxLadders?: number;
}

/**
 * Validate one rung of an on-disk record. Every field is checked against the
 * port's shape so a damaged or hand-edited record fails the load path with a
 * typed message instead of flowing into the handlers as silent garbage.
 */
function parseRungData(value: unknown, where: string): LadderData["rungs"][number] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new StoreError("CONFLICT", `${where}: rung must be an object`);
  }
  const rung = value as Record<string, unknown>;
  const index = rung.index;
  if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) {
    throw new StoreError("CONFLICT", `${where}: rung index must be a non-negative integer`);
  }
  const term = rung.term;
  if (term === null || typeof term !== "object" || Array.isArray(term)) {
    throw new StoreError("CONFLICT", `${where}: rung ${index} term must be an object`);
  }
  const t = term as Record<string, unknown>;
  for (const key of ["payer", "payee"] as const) {
    if (typeof t[key] !== "string" || (t[key] as string).length === 0) {
      throw new StoreError("CONFLICT", `${where}: rung ${index} term.${key} must be a non-empty string`);
    }
  }
  for (const key of ["index", "expiryHeight", "maxFeeMicroNoid", "amountMicroNoid"] as const) {
    const v = t[key];
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) {
      throw new StoreError("CONFLICT", `${where}: rung ${index} term.${key} must be a non-negative integer`);
    }
  }
  if (t.index !== index) {
    throw new StoreError("CONFLICT", `${where}: rung ${index} term.index disagrees with the rung index`);
  }
  const status = rung.status;
  if (status !== "funded" && status !== "closed-by-owner" && status !== "closed-by-heir") {
    throw new StoreError("CONFLICT", `${where}: rung ${index} has an unknown status`);
  }
  let closedAtHeight: number | undefined;
  if (rung.closedAtHeight !== undefined) {
    if (typeof rung.closedAtHeight !== "number" || !Number.isSafeInteger(rung.closedAtHeight) || rung.closedAtHeight < 0) {
      throw new StoreError("CONFLICT", `${where}: rung ${index} closedAtHeight must be a non-negative integer`);
    }
    if (status === "funded") {
      throw new StoreError("CONFLICT", `${where}: rung ${index} is funded but carries closedAtHeight`);
    }
    closedAtHeight = rung.closedAtHeight;
  } else if (status !== "funded") {
    throw new StoreError("CONFLICT", `${where}: closed rung ${index} is missing closedAtHeight`);
  }
  return {
    index,
    term: {
      index: t.index,
      payer: t.payer as string,
      payee: t.payee as string,
      expiryHeight: t.expiryHeight as number,
      maxFeeMicroNoid: t.maxFeeMicroNoid as number,
      amountMicroNoid: t.amountMicroNoid as number,
    },
    status,
    ...(closedAtHeight !== undefined ? { closedAtHeight } : {}),
  };
}

/**
 * Validate a whole on-disk ladder record payload and return it as the port's
 * read-only {@link StoredLadder} snapshot. Used on every read path, so a
 * record written by a future/older shape is refused loudly instead of being
 * served half-validated.
 */
function parseLadderRecord(record: LadderRecord): StoredLadder {
  const where = `ladder record ${JSON.stringify(record.id)}`;
  const data = record.data as unknown;
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new StoreError("CONFLICT", `${where}: payload must be an object`);
  }
  const d = data as Record<string, unknown>;
  for (const key of ["owner", "heir"] as const) {
    if (typeof d[key] !== "string" || (d[key] as string).length === 0) {
      throw new StoreError("CONFLICT", `${where}: ${key} must be a non-empty string`);
    }
  }
  if (typeof d.createdAtMs !== "number" || !Number.isSafeInteger(d.createdAtMs) || d.createdAtMs < 0) {
    throw new StoreError("CONFLICT", `${where}: createdAtMs must be a non-negative integer`);
  }
  const params = d.params;
  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    throw new StoreError("CONFLICT", `${where}: params must be an object`);
  }
  const p = params as Record<string, unknown>;
  const parsedParams: NewLadder["params"] = {
    owner: p.owner as string,
    heir: p.heir as string,
    startHeight: 0,
    silenceBlocks: 0,
    periodBlocks: 0,
    rungCount: 0,
    totalAmountMicroNoid: 0,
    maxFeeMicroNoid: 0,
  };
  for (const key of ["owner", "heir"] as const) {
    if (typeof p[key] !== "string" || (p[key] as string).length === 0) {
      throw new StoreError("CONFLICT", `${where}: params.${key} must be a non-empty string`);
    }
    parsedParams[key] = p[key] as string;
  }
  for (const key of [
    "startHeight",
    "silenceBlocks",
    "periodBlocks",
    "rungCount",
    "totalAmountMicroNoid",
    "maxFeeMicroNoid",
  ] as const) {
    const v = p[key];
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) {
      throw new StoreError("CONFLICT", `${where}: params.${key} must be a non-negative integer`);
    }
    parsedParams[key] = v;
  }
  if (!Array.isArray(d.rungs)) {
    throw new StoreError("CONFLICT", `${where}: rungs must be an array`);
  }
  if (d.rungs.length !== parsedParams.rungCount) {
    throw new StoreError(
      "CONFLICT",
      `${where}: ${d.rungs.length} rungs disagree with params.rungCount ${parsedParams.rungCount}`,
    );
  }
  const seen = new Set<number>();
  const rungs = d.rungs.map((raw, position) => {
    const rung = parseRungData(raw, `${where} rungs[${position}]`);
    if (seen.has(rung.index)) {
      throw new StoreError("CONFLICT", `${where}: duplicate rung index ${rung.index}`);
    }
    seen.add(rung.index);
    return rung;
  });
  return {
    id: record.id,
    owner: d.owner as string,
    heir: d.heir as string,
    createdAtMs: d.createdAtMs,
    params: parsedParams,
    rungs,
  };
}

/** Map a NewLadder onto the on-disk payload (plain JSON, own copy). */
function ladderData(input: NewLadder): LadderData {
  return {
    owner: input.owner,
    heir: input.heir,
    createdAtMs: input.createdAtMs,
    params: { ...input.params },
    rungs: input.rungs.map((r) => ({
      index: r.index,
      term: { ...r.term },
      status: r.status,
      ...(r.closedAtHeight !== undefined ? { closedAtHeight: r.closedAtHeight } : {}),
    })),
  };
}

/**
 * Map a store-package failure onto the port's {@link StoreError}. Only the
 * two normal-operation codes pass through faithfully (the HTTP layer maps
 * them to 404/409); storage-layer failures (IO, corruption, validation) are
 * rethrown as plain errors so they surface as 500 INTERNAL and their detail
 * reaches the server log instead of a client-shaped 409.
 */
function mapRepoError(err: unknown): unknown {
  if (!isRepoStoreError(err)) {
    return err;
  }
  if (err.code === "NOT_FOUND" || err.code === "CONFLICT") {
    return new StoreError(err.code, err.message);
  }
  return new Error(`ladder store failure (${err.code}): ${err.message}`);
}

/** Rethrow a mapped failure (mapRepoError keeps non-store errors untouched). */
async function mapRepo<T>(op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (err) {
    throw mapRepoError(err);
  }
}

/**
 * The durable {@link LadderStore}: ladders persisted as records of a
 * packages/store {@link FileStore}, so every mutation is on disk (atomic
 * write + fsync + rename + directory fsync) BEFORE the call returns, with
 * rotating pre-write backups and corruption detection underneath.
 *
 * Concurrency: single-writer semantics per record via the store's optimistic
 * (gen, version) tokens — a {@link closeRung} racing a close in another
 * process gets a typed CONFLICT, never a silent overwrite. A create that
 * races an identical-id create in another process is resolved
 * last-writer-wins at the file layer (documented residual race: no
 * insert-if-absent primitive exists in the store contract); the API never
 * does this — ids are per-request `crypto.randomUUID()` values.
 *
 * This instance serializes its own create mutations through one promise
 * chain: the capacity count, the duplicate-id check and the insert run as
 * one serialized step, so concurrent creates through THIS instance can
 * neither overfill the capacity nor both claim one id. Callers holding
 * several instances over one directory still race (each instance serializes
 * only itself); the shared-dir multi-instance deployment is a single server
 * process in practice, and the port's cross-instance guarantees come from
 * the per-record tokens.
 */
export class PersistentLadderStore implements LadderStore {
  private readonly fs: FileStore;
  private readonly maxLadders: number;
  /** Directory the store was opened from (for the health probe). */
  private readonly dir: string;
  /** Serializes create flows (count -> dup check -> insert) per instance. */
  private createQueue: Promise<unknown> = Promise.resolve();

  private constructor(fs: FileStore, dir: string, maxLadders: number) {
    this.fs = fs;
    this.dir = dir;
    this.maxLadders = maxLadders;
  }

  /**
   * Open (or create) a persistent ladder store at `dir` and load its
   * contents. FAILS CLOSED:
   *  - a live store file that cannot be parsed and whose rotating backups
   *    are all unusable makes packages/store start empty — this class
   *    refuses instead, because serving an empty ladder set after detected
   *    corruption silently hides data loss. The corrupt bytes stay parked
   *    on disk (`store.json.corrupt`) for post-mortem; after confirming
   *    nothing is recoverable an operator removes the parked file and
   *    restarts to begin fresh;
   *  - a load that fails outright (unknown schema version, failed
   *    migration, IO error) propagates as a typed error and the file is
   *    left byte-for-byte intact.
   */
  static async open(
    dir: string,
    options: PersistentLadderStoreOptions = {},
  ): Promise<PersistentLadderStore> {
    if (typeof dir !== "string" || dir.trim().length === 0) {
      throw new Error("persistent ladder store requires a non-empty directory");
    }
    const resolvedDir = resolvePath(dir);
    const maxLadders = options.maxLadders ?? MAX_STORED_LADDERS;
    if (!Number.isSafeInteger(maxLadders) || maxLadders < 0) {
      throw new Error("maxLadders must be a non-negative integer");
    }
    const fs = new FileStore({ dir: resolvedDir });
    await fs.load();
    // Fail-closed policy over the package's recovery behavior (shared with
    // healthCheck below): a parked corrupt file proves bytes were damaged;
    // if the loaded document holds no ladders, nothing survived, and
    // starting an empty store would hide the loss. (A recovered backup with
    // data passes: count > 0.)
    await PersistentLadderStore.rejectUnrecoverableCorruption(
      fs,
      resolvedDir,
      await fs.count(LADDERS_COLLECTION),
      "refusing to start empty",
    );
    return new PersistentLadderStore(fs, resolvedDir, maxLadders);
  }

  /**
   * The fail-closed corruption policy, applied wherever a load result would
   * otherwise be accepted silently ({@link open} and {@link healthCheck}):
   * when a corrupt file was parked during the load AND the loaded document
   * holds no ladders, no generation survived and the loss must be loud, not
   * served as an empty store. `context` says which decision is being
   * refused ("start" vs "report ready"). Documented false-positive edge: a
   * legitimately EMPTY store whose (empty) backup was recovered after
   * corruption also lands here and refuses — the operator path in
   * deploy/README.md §6.1 covers it.
   */
  private static async rejectUnrecoverableCorruption(
    fs: FileStore,
    dir: string,
    ladderCount: number,
    context: string,
  ): Promise<void> {
    const corruptPath = storePaths(dir).corruptPath;
    let corrupted = false;
    try {
      await fsStat(corruptPath);
      corrupted = true;
    } catch {
      corrupted = false;
    }
    if (corrupted && ladderCount === 0) {
      throw new StoreError(
        "CONFLICT",
        `ladder store at ${dir} is corrupt and no intact backup could be recovered; ` +
          `${context} (corrupt bytes kept at ${corruptPath} for inspection)`,
      );
    }
  }

  async create(input: NewLadder): Promise<StoredLadder> {
    // Serialize the whole create flow on this instance (see the class docs):
    // the next queued create starts only after this one's count/check/insert
    // completed OR failed — a failure just settles the chain, it never wedges
    // it (the chain continues on rejection, FileStore mutex semantics apart).
    const next = this.createQueue.then(() => this.createLocked(input));
    // The chain follows both fulfillment and rejection: every later create
    // runs after this one's file effects are done, whatever the outcome.
    this.createQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** Create body; runs serialized against other creates on this instance. */
  private async createLocked(input: NewLadder): Promise<StoredLadder> {
    return mapRepo(async () => {
      const count = await this.fs.count(LADDERS_COLLECTION);
      if (count >= this.maxLadders) {
        throw new StoreError("CONFLICT", "ladder store is full");
      }
      const existing = await this.fs.get(LADDERS_COLLECTION, input.id);
      if (existing !== undefined) {
        throw new StoreError("CONFLICT", `ladder id already exists: ${input.id}`);
      }
      const stored = await this.fs.put(LADDERS_COLLECTION, input.id, ladderData(input));
      return parseLadderRecord(stored);
    });
  }

  async get(id: string): Promise<StoredLadder | undefined> {
    return mapRepo(async () => {
      const record = await this.fs.get(LADDERS_COLLECTION, id);
      return record === undefined ? undefined : parseLadderRecord(record);
    });
  }

  async list(): Promise<readonly StoredLadder[]> {
    return mapRepo(async () => {
      const records = await this.fs.list(LADDERS_COLLECTION);
      return records.map(parseLadderRecord);
    });
  }

  async closeRung(id: string, index: number, patch: RungClosePatch): Promise<StoredLadder> {
    return mapRepo(async () => {
      const current = await this.fs.get(LADDERS_COLLECTION, id);
      if (current === undefined) {
        throw new StoreError("NOT_FOUND", `no ladder with id ${id}`);
      }
      const ladder = parseLadderRecord(current);
      const rung = ladder.rungs.find((r) => r.index === index);
      if (rung === undefined) {
        throw new StoreError("NOT_FOUND", `ladder ${id} has no rung index ${index}`);
      }
      if (rung.status !== "funded") {
        throw new StoreError("CONFLICT", `rung ${index} is already closed (${rung.status})`);
      }
      // Guarded read-modify-write: the token pins THIS read, so a concurrent
      // close in another process (or a rewritten record) fails the update
      // with a typed CONFLICT instead of clobbering it.
      const updated = await this.fs.update(
        LADDERS_COLLECTION,
        id,
        (draft) => {
          const data = draft as unknown as LadderData;
          const target = data.rungs.find((r) => r.index === index);
          if (target === undefined || target.status !== "funded") {
            // Unreachable when the token matched, but a mutator must never
            // widen the pre-checked state on its own copy.
            throw new StoreError("CONFLICT", `rung ${index} changed concurrently`);
          }
          target.status = patch.status;
          target.closedAtHeight = patch.closedAtHeight;
          return data;
        },
        { gen: current.gen, version: current.version },
      );
      return parseLadderRecord(updated);
    });
  }

  /**
   * Readiness probe with real disk round-trips — the store must answer from
   * the FILE, not from memory:
   *  1. the live store file must still exist. After a successful open it
   *     always does (load persists it), so a missing file means the volume
   *     content was destroyed or removed out-of-band (an unmounted volume
   *     leaves the mountpoint directory behind, which a bare directory
   *     check would wrongly accept). A replacement volume starts empty and
   *     must go through the restore procedure, not silently report ready;
   *  2. the file must still PARSE through the store's own load path — the
   *     same read every mutation performs — so on-disk corruption, an
   *     unreadable disk, or a short read reject instead of reporting ready.
   *     This also clears the store's read-only "degraded" latch when the
   *     disk has recovered.
   */
  async healthCheck(): Promise<void> {
    const livePath = storePaths(this.dir).livePath;
    try {
      await fsStat(livePath);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      throw new StoreError(
        "CONFLICT",
        `ladder store file ${livePath} is not accessible ` +
          `(volume unmounted or store file removed?): ${why}`,
      );
    }
    try {
      await this.fs.load();
    } catch (err) {
      throw new StoreError(
        "CONFLICT",
        `ladder store failed to read its file: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const ladderCount = await mapRepo(() => this.fs.count(LADDERS_COLLECTION));
    // Same policy as open(): a load that ended empty over detected
    // corruption is data loss, not readiness.
    await PersistentLadderStore.rejectUnrecoverableCorruption(
      this.fs,
      this.dir,
      ladderCount,
      "refusing to report ready",
    );
  }
}

/**
 * Open a {@link PersistentLadderStore} (fail-closed; see the class docs).
 * Standalone function so callers that only need the port never reference
 * the class by name.
 */
export function openPersistentLadderStore(
  dir: string,
  options: PersistentLadderStoreOptions = {},
): Promise<PersistentLadderStore> {
  return PersistentLadderStore.open(dir, options);
}
