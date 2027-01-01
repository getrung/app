/**
 * File backend for the Rung store: durable JSON persistence with atomic
 * writes, schema migrations, corruption detection with backup recovery.
 *
 * Durability contract:
 *  - every mutation is persisted BEFORE the call returns (write-temp ->
 *    fsync file -> rename over the live file -> fsync the directory), so a
 *    crash mid-write leaves either the old file or the new file, never a
 *    half-written live file;
 *  - before every overwrite the current live file is copied to a rotating
 *    backup (`store.json.1` .. `store.json.BACKUP_COUNT`), so a live file
 *    found corrupt can be recovered from the last good generation;
 *  - a corrupt live file (unparseable JSON, wrong root shape, unknown
 *    schema version) is renamed aside and the newest intact backup is
 *    loaded instead; the corrupt bytes are never overwritten silently.
 *
 * Concurrency contract:
 *  - every mutation mutates the in-memory document and persists it under
 *    an internal mutex, so concurrent writers from one process serialize
 *    completely and no writer ever observes a torn file;
 *  - cross-instance safety: every mutation runs under an exclusive lock
 *    file (mkdir-based, held across reload -> version check -> commit), so
 *    two instances (or two processes) sharing one directory cannot both
 *    pass the same version check; the loser gets a typed CONFLICT. Locks
 *    are advisory and time-limited: a crashed holder's lock is taken over
 *    after STALE_LOCK_MS.
 *
 * Residual window (documented limitation): the ownership check and the
 * commit rename are two syscalls, and userspace has no atomic
 * check-and-rename. A process suspended EXACTLY between the two — for
 * longer than STALE_LOCK_MS — can publish its prepared file after a
 * takeover. The post-commit ownership re-check turns that into a LOUD
 * failure (typed CONFLICT + read-only store until reload) instead of a
 * silent overwrite, but it cannot restore the overwritten bytes; a
 * deployment that must close this window completely needs kernel fencing
 * (file leases or an equivalent) which Node's stable API does not expose.
 *
 * Zero dependencies: Node 24 built-ins only (node:fs/promises, node:path).
 */
import { mkdir, open, readFile, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, normalize, resolve, sep } from "node:path";
import { StoreError } from "./errors.ts";
import {
  CURRENT_SCHEMA_VERSION,
  collectionOf,
  emptyDocument,
  generationsOf,
  type CollectionName,
  type RecordId,
  type StoreDocument,
  type StoreRecord,
  type StoredRecord,
} from "./types.ts";
import { documentFromPlain } from "./migrations.ts";
import {
  countRecords,
  deleteRecord,
  getRecord,
  listRecords,
  putRecord,
  requireCollectionName,
  requireId,
  requireExpectedVersionPair,
  requireNoMutatorActive,
  requireRecord,
  requireRecordData,
  updateRecord,
  type ExpectedVersion,
} from "./repo-core.ts";

/** How many previous generations of the store file are kept as backups. */
export const BACKUP_COUNT = 3;

/** Default file name inside the store directory. */
const STORE_FILE_NAME = "store.json";

/** A file-backend directory layout, resolved once at construction. */
export interface FileStorePaths {
  readonly livePath: string;
  readonly backupPaths: readonly string[];
  /**
   * Prefix for per-attempt temp files: attempt N writes
   * `${tempPath}.${nonce}` where nonce is that acquisition's unique token.
   * A shared single temp path would let a displaced writer remove or rename
   * the CURRENT holder's prepared file; a per-attempt path binds creation,
   * publication and cleanup to one attempt's own inode.
   */
  readonly tempPath: string;
  readonly corruptPath: string;
  /** Directory created while a mutation holds the exclusive commit lock. */
  readonly lockPath: string;
}

export interface FileStoreOptions {
  /** Directory that holds the store file (created when missing). */
  readonly dir: string;
  /** Store file name inside `dir` (default "store.json"). */
  readonly fileName?: string;
  /** Backup generations to keep (default BACKUP_COUNT = 3). */
  readonly backupCount?: number;
}

/** Resolve the on-disk layout for a store directory. */
export function storePaths(dir: string, fileName = STORE_FILE_NAME, backupCount = BACKUP_COUNT): FileStorePaths {
  const livePath = join(dir, fileName);
  return {
    livePath,
    // Newest generation first: `.1` is the most recent pre-write snapshot,
    // `.2` the one before it, etc. Rotation shifts live -> .1 -> .2 -> ...
    backupPaths: Array.from(
      { length: backupCount },
      (_, i) => join(dir, `${fileName}.${i + 1}`),
    ),
    tempPath: join(dir, `${fileName}.tmp`),
    corruptPath: join(dir, `${fileName}.corrupt`),
    lockPath: join(dir, `${fileName}.lock`),
  };
}

/**
 * The durable file store. All async methods serialize through one internal
 * promise chain (the mutex), so a caller can fire mutations concurrently
 * and each still lands as a complete atomic write.
 */
export class FileStore {
  private doc: StoreDocument = emptyDocument();
  private readonly paths: FileStorePaths;
  private readonly dir: string;
  private queue: Promise<unknown> = Promise.resolve();
  /**
   * True after a persist reached the commit point (the rename) but the
   * final directory fsync failed. The on-disk document is AHEAD of every
   * caller's in-memory view of other instances, so mutations are refused
   * until a fresh load re-reads the committed state.
   */
  private degraded = false;
  /**
   * TEST SEAM ONLY (see {@link debugStaleLockMsForTest}): when set, the next
   * acquire/release cycle treats this as the stale-lock age threshold.
   */
  private staleLockMsForTest: number | undefined;
  /**
   * Ancestor directories whose ENTRY sync is still owed: this instance
   * created them (or adopted them after a failed sync) and a failure left
   * the containing-directory fsyncs undone. An existing directory is NOT
   * proof that its entry in the parent is durable (fsync(2)), so the list
   * is retained until every entry sync succeeds — and it holds ALL pending
   * ancestors, not just the store dir, because syncing a child does not
   * persist the child's own entry in its parent.
   */
  private pendingAncestorSyncs: string[] = [];
  /**
   * False until this instance's first acquire completed: the FIRST acquire
   * also syncs the whole ancestor chain even when the directories already
   * exist, because another instance may have created them and still have
   * its own (failed or unfinished) entry syncs outstanding — directory
   * existence is not durability, and only a containing-directory fsync
   * proves an entry. Once this instance has synced the chain itself, later
   * acquires rely on the per-created-directory rule above.
   */
  private firstAcquireSyncDone = false;
  /**
   * TEST SEAM ONLY (see {@link debugPinTempPathForTest}): when set, the next
   * acquisitions use this suffix instead of their own nonce for their temp
   * path, `remaining` times.
   */
  private pinnedTempSuffixForTest: { suffix: string; remaining: number } | undefined;


  constructor(options: FileStoreOptions) {
    if (typeof options?.dir !== "string" || options.dir.length === 0) {
      throw new StoreError("STORE_VALIDATION", "FileStore needs a non-empty dir");
    }
    if (options.fileName !== undefined && (typeof options.fileName !== "string" || options.fileName.length === 0)) {
      throw new StoreError("STORE_VALIDATION", "fileName must be a non-empty string when given");
    }
    if (options.fileName !== undefined) {
      // A fileName carrying directory components (../, /, separators)
      // would place the live file OUTSIDE this.dir, breaking the
      // per-directory durability contract: entries on the store's path
      // must be synced, and the layout is built from dir + fileName.
      const norm = normalize(options.fileName);
      if (norm.includes(sep) || norm === "." || norm === "..") {
        throw new StoreError(
          "STORE_VALIDATION",
          "fileName must be a plain file name with no directory components",
        );
      }
    }
    if (
      options.backupCount !== undefined &&
      (typeof options.backupCount !== "number" || !Number.isSafeInteger(options.backupCount) || options.backupCount < 1)
    ) {
      throw new StoreError("STORE_VALIDATION", "backupCount must be a positive integer when given");
    }
    // Resolve ONCE at construction: a relative dir resolved lazily would
    // follow later process.chdir() calls, silently re-pointing every
    // operation at a different directory (a second store on disk). All
    // paths are built from the same resolved absolute directory.
    this.dir = resolve(options.dir);
    this.paths = storePaths(this.dir, options.fileName, options.backupCount);
  }

  /**
   * Load the store from disk: the live file when intact, else the newest
   * intact backup, else a fresh empty document (first run on this dir).
   * A corrupt live file is renamed aside before any recovery so its bytes
   * survive for post-mortem.
   *
   * Fail-closed rules:
   *  - an unknown schema version aborts the load with the file untouched
   *    (a newer build's state is never traded for an older backup);
   *  - a migration failure aborts the load with the source file preserved;
   *    recovery from backups is reserved for actual byte-level corruption;
   *  - an IO failure while RESTORING a recovered backup propagates (the
   *    recovered state is in memory, but the load reports the write loss).
   */
  async load(): Promise<void> {
    return this.runExclusive(() =>
      // A load that WRITES (empty start, backup restore) must not interleave
      // with another instance's commit: hold the same cross-instance commit
      // lock for the whole load. Read-only loads take the lock too — they
      // are cheap and the ordering keeps the recovery story simple.
      this.withCommitLock(async (verifyOwn, tempPath) => {
        await this.loadUnderLock(verifyOwn, tempPath);
      }));
  }

  /** Load body; runs under the commit lock and the instance mutex. */
  private async loadUnderLock(verifyOwn: () => Promise<void>, tempPath: string): Promise<void> {
    {
      let text: string | undefined;
      try {
        text = await readFile(this.paths.livePath, "utf8");
      } catch (err) {
        if (!isNotFound(err)) {
          throw wrapIo("read the store file", err);
        }
        // No live file: fall through to backups (a crash between the backup
        // rotation and the rename may leave backups ahead of the live file).
      }
      if (text !== undefined) {
        try {
          this.doc = this.parseDocument(text, this.paths.livePath);
          // A completed load proves the on-disk state: a degraded flag left
          // by an earlier failed directory fsync no longer describes reality.
          this.degraded = false;
          return;
        } catch (err) {
          if (!(err instanceof StoreError)) {
            throw err;
          }
          if (isHardStoreFailure(err)) {
            // A newer schema or a failed migration is not "corrupt": falling
            // through to backups (or an empty start) would silently discard
            // state. Fail closed and leave the file byte-for-byte intact.
            throw err;
          }
          // Live file unusable. Park it — but only after confirming BOTH
          // that this loader still holds the commit lock (a displaced
          // loader must never remove a NEWER holder's live file) and that
          // the file on disk is still the exact bytes we just parsed as
          // corrupt (a replacement holder may have restored a healthy file
          // under the same path while we stalled).
          await verifyOwn();
          const current = await readFile(this.paths.livePath, "utf8").catch(() => null);
          // The re-read must prove the live file is STILL the bytes we
          // judged corrupt. The parser strips a UTF-8 BOM, so a BOM the
          // editor added between our read and now does NOT count as a real
          // change — but a transition from non-BOM to BOM-only is still a
          // different (smaller) document, not the corrupt bytes we parsed.
          const stripBom = (t: string): string => (t.charCodeAt(0) === 0xfeff ? t.slice(1) : t);
          if (current === null || stripBom(current) !== stripBom(text)) {
            // The live path changed underneath us: our parse is stale
            // evidence. Restart the load body from scratch — the fresh
            // read either parses fine or re-runs this decision on the
            // current bytes.
            return this.loadUnderLock(verifyOwn, tempPath);
          }
          const parked = await parkCorrupt(this.paths.livePath, this.paths.corruptPath, verifyOwn, text);
          if (!parked) {
            // The live path changed underneath us (repaired, replaced, or
            // already gone): our parse is stale evidence. Restart the load
            // body from scratch — continuing to backups or an empty start
            // could persist older state over the new live bytes.
            return this.loadUnderLock(verifyOwn, tempPath);
          }
        }
      }
      for (const backupPath of this.paths.backupPaths) {
        let backupText: string | undefined;
        try {
          backupText = await readFile(backupPath, "utf8");
        } catch (err) {
          if (!isNotFound(err)) {
            throw wrapIo("read a store backup", err);
          }
          continue;
        }
        // Parse and validate ONLY: a persist failure below must not be
        // mistaken for "this backup is unusable" and walk to an older
        // generation (that would silently restore stale data).
        let recovered: StoreDocument;
        try {
          recovered = this.parseDocument(backupText, backupPath);
        } catch (err) {
          if (!(err instanceof StoreError)) {
            throw err;
          }
          if (isHardStoreFailure(err)) {
            throw err;
          }
          // This backup is unusable; try the next older generation.
          continue;
        }
        // Copy the intact recovery source aside FIRST: the restore below
        // must not be able to destroy the last good generation. If the
        // restore write fails afterwards, recovery can simply be retried.
        const sourceSnapshot = `${backupPath}.restore-src`;
        await copyFileIfPossible(backupPath, sourceSnapshot);
        try {
          this.doc = recovered;
          // Restore forward: write the recovered state to the live path
          // WITHOUT rotating backups — rotation must never run while the
          // live file is missing or corrupt, or it would overwrite the
          // intact generations with the broken live state. The ownership
          // check travels with the write: a loader whose lock was stolen
          // while it stalled must not publish its (older) recovery
          // snapshot over a newer holder's committed state.
          await this.persistLocked({ rotate: false, verifyOwn, tempPath });
        } finally {
          // The snapshot is best-effort post-mortem material only; remove it
          // once the restore completed so it does not accumulate.
          await unlinkBestEffort(sourceSnapshot);
        }
        this.degraded = false;
        return;
      }
      // Nothing readable anywhere: start empty. The corrupt live file (if
      // any) was already parked aside, so no data is silently overwritten.
      // The write carries the ownership check like every other persist.
      this.doc = emptyDocument();
      await this.persistLocked({ rotate: false, verifyOwn, tempPath });
      this.degraded = false;
    }
  }

  /** Parse + migrate raw file text; throws typed StoreError on any problem. */
  private parseDocument(text: string, source: string): StoreDocument {
    if (text.trim().length === 0) {
      throw new StoreError("STORE_CORRUPT", `${source} is empty`);
    }
    // Strip a UTF-8 BOM: some editors write one, and JSON.parse rejects a
    // BOM-prefixed document even though the content is a valid store file.
    const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    let parsed: unknown;
    try {
      parsed = JSON.parse(clean);
    } catch (err) {
      throw new StoreError(
        "STORE_CORRUPT",
        `${source} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new StoreError("STORE_CORRUPT", `${source} is not a store document (root must be an object)`);
    }
    const doc = documentFromPlain(parsed as Record<string, unknown>);
    if (doc.schemaVersion !== CURRENT_SCHEMA_VERSION) {
      throw new StoreError(
        "STORE_INVARIANT",
        `${source} migrated to schema version ${doc.schemaVersion}, expected ${CURRENT_SCHEMA_VERSION}`,
      );
    }
    return doc;
  }

  /**
   * Persist the current document atomically: rotate backups, write a temp
   * file, fsync it, rename it over the live file, then fsync the directory
   * so the rename itself survives a power cut.
   *
   * The rename is the commit point. Failures BEFORE it leave the old live
   * file intact, so the caller can roll the in-memory change back and memory
   * matches disk. A failure AFTER the rename (the directory fsync) is
   * reported but must NOT be rolled back: the new document is already the
   * live file, and a restart would read it. In that state the store refuses
   * further mutations rather than letting memory silently diverge from disk.
   */
  private async persistLocked(
    options: { rotate?: boolean; verifyOwn?: () => Promise<void>; tempPath?: string } = {},
  ): Promise<void> {
    // The temp path is THIS attempt's own (see {@link withCommitLock}); a
    // caller that does not supply one gets the layout's base path, which is
    // still created exclusively and cleaned up on failure.
    const tempPath = options.tempPath ?? this.paths.tempPath;
    try {
      await mkdir(this.dir, { recursive: true });
      if (options.rotate !== false) {
        // Rotation runs BEFORE the ownership re-check, so it must be
        // takeover-safe: each backup generation is staged at a per-attempt
        // path and published by rename only after ownership is re-verified,
        // so a displaced writer can never truncate a NEWER holder's backup
        // history (a stale .1 would later win recovery over the real
        // newest state).
        await rotateBackups(this.paths, options.verifyOwn, tempPath);
      }
      const payload = serializeDocument(this.doc);
      // Create the temp file EXCLUSIVELY. On the attempt's own path a
      // leftover can only be a crashed writer's orphan of the SAME attempt
      // (impossible: a token is minted once) — so an EEXIST here is an
      // anomaly to clean, never a live concurrent write.
      const handle = await this.openTempExclusive(tempPath);
      try {
        await handle.writeFile(payload, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      // Own-or-abort: a stale-lock steal between the reload and this point
      // aborts the commit here, before anything is published. This final
      // check runs as close to the rename as the platform allows: the gap
      // between "the token read back as ours" and the rename cannot be made
      // atomic from userspace, but every awaited step between the two has
      // been removed, so the window is the syscall pair itself.
      if (options.verifyOwn !== undefined) {
        await options.verifyOwn();
      }
      await rename(tempPath, this.paths.livePath);
    } catch (err) {
      // A failed persist before the commit point is a typed STORE_IO failure
      // (never a bare ENOSPC / EACCES leaking up); the caller rolls the
      // mutation back — memory must never drift ahead of what is on disk.
      // THIS attempt's half-written temp file goes too: it is not a backup,
      // just this attempt's scratch space, and only this attempt may remove
      // it.
      await unlinkBestEffort(tempPath);
      throw wrapIo("persist the store file", err);
    }
    try {
      await syncDirectory(this.dir);
    } catch (err) {
      // The rename already happened: the mutation IS on disk. Rollback here
      // would make memory lie about a committed change, so the store locks
      // itself read-only until it is reloaded from the file it just wrote.
      this.degraded = true;
      throw wrapIo("fsync the store directory after commit", err);
    }
    // Post-commit ownership re-check. The pre-commit check and the rename
    // cannot be made atomic from userspace, so a holder displaced in that
    // exact window could publish an older document over a newer commit.
    // That must never be SILENT: when the lock is gone right after our
    // commit, the committed write may have overwritten a newer holder's
    // change — the store locks itself read-only (the caller's memory may no
    // longer match disk) and the caller is told the commit DID land and
    // that a reload + manual reconciliation is required.
    if (options.verifyOwn !== undefined) {
      try {
        await options.verifyOwn();
      } catch (err) {
        this.degraded = true;
        if (err instanceof StoreError) {
          throw new StoreError(
            "CONFLICT",
            "the commit was published but the commit lock was lost during " +
              "publication, so the change may have overwritten a newer " +
              "commit: reload the store (load()) and reconcile the affected " +
              `records manually (${err.message})`,
          );
        }
        throw err;
      }
    }
  }

  /**
   * Create this attempt's temp file with O_EXCL at the attempt's own path.
   * An existing file there is an orphan of a crashed writer under the same
   * nonce — never a live concurrent write — so it is removed and the
   * exclusive create retried once.
   */
  private async openTempExclusive(tempPath: string): Promise<Awaited<ReturnType<typeof open>>> {
    try {
      return await open(tempPath, "wx", 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
        throw err;
      }
      await unlink(tempPath).catch(() => undefined);
      return open(tempPath, "wx", 0o600);
    }
  }

  /** Serialize the runtime document into the canonical on-disk form. */
  private serializeDocumentForTest(): string {
    return serializeDocument(this.doc);
  }

  /**
   * Run one mutation under the store mutex. Mutations are queued in arrival
   * order; a failing mutation rejects its own caller only and the chain
   * keeps running for later callers. `this.queue` is always a FULFILLED
   * promise (the failure is absorbed when it is assigned below), so a plain
   * `.then(fn)` is enough — a `.then(fn, fn)` here would be ambiguous dead
   * code one refactor away from running a queued mutation on a rejection.
   */
  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  // ---------------------------------------------------------- repositories

  /** All records of one collection, id-ordered. */
  list(collection: CollectionName): Promise<StoredRecord[]> {
    requireCollectionName(collection);
    return this.runExclusive(async () => listRecords(this.doc, collection));
  }

  /** One record copy, or undefined. */
  get(collection: CollectionName, id: RecordId): Promise<StoredRecord | undefined> {
    requireCollectionName(collection);
    requireId(id);
    return this.runExclusive(async () => getRecord(this.doc, collection, id));
  }

  /** One record copy; NOT_FOUND when absent. */
  getOrFail(collection: CollectionName, id: RecordId): Promise<StoredRecord> {
    requireCollectionName(collection);
    requireId(id);
    return this.runExclusive(async () => requireRecord(this.doc, collection, id));
  }

  /**
   * Re-read the live file so a mutation validates against the AUTHORITATIVE
   * on-disk state, not this instance's cached copy. Two FileStore instances
   * (or two processes) share the file but never share memory; a guarded
   * write that checked a cached version could otherwise overwrite a change
   * another instance committed in between. Reloading first turns that into
   * the typed CONFLICT the version contract promises.
   */
  private async reloadLocked(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.paths.livePath, "utf8");
    } catch (err) {
      if (isNotFound(err)) {
        // No live file. "First run on this dir" and "a previous recovery
        // failed mid-way and the restore never happened" look identical
        // here, but they are NOT the same state: in the second case an
        // intact backup may still hold real records, and starting empty
        // would discard them on the next successful persist. Probe the
        // backups cheaply; any intact one means history exists and the
        // mutation must not proceed on an empty document — the caller
        // recovers through load(), which owns the backup-restore dance.
        for (const backupPath of this.paths.backupPaths) {
          let backupText: string | undefined;
          try {
            backupText = await readFile(backupPath, "utf8");
          } catch (backupErr) {
            if (!isNotFound(backupErr)) {
              throw wrapIo("read a store backup before a mutation", backupErr);
            }
            continue;
          }
          try {
            this.parseDocument(backupText, backupPath);
          } catch (parseErr) {
            if (parseErr instanceof StoreError && isHardStoreFailure(parseErr)) {
              throw parseErr;
            }
            continue; // This backup is unusable; a later one may not be.
          }
          throw new StoreError(
            "STORE_IO",
            "the store file is missing but a recoverable backup exists: run " +
              "load() to restore it before mutating (mutating now would " +
              "persist an empty document over the recoverable state)",
          );
        }
        // No live file and no intact backup: authoritative state is empty.
        this.doc = emptyDocument();
        return;
      }
      throw wrapIo("read the store file before a mutation", err);
    }
    // Fail closed: never mutate on top of a file we cannot parse. The
    // corruption-recovery dance belongs to load(), not to a mutation.
    this.doc = this.parseDocument(text, this.paths.livePath);
  }

  /** Refuse mutations once a committed-but-unconfirmed write was detected. */
  private requireHealthy(): void {
    if (this.degraded) {
      throw new StoreError(
        "STORE_IO",
        "store is read-only: the last commit reached the disk but its directory " +
          "fsync failed, so reload the store (call load()) before mutating again",
      );
    }
  }

  /**
   * Run one mutation while holding the directory's exclusive commit lock, so
   * the reload -> version check -> backup rotation -> rename sequence cannot
   * interleave with another instance's (or process's) mutation on the same
   * file. The lock is a mkdir-based flag directory: mkdir is atomic on every
   * supported filesystem, and a crashed holder's lock is reclaimed after
   * STALE_LOCK_MS so a crash cannot wedge the store forever.
   */
  private async withCommitLock<T>(
    fn: (verifyOwn: () => Promise<void>, tempPath: string) => Promise<T>,
  ): Promise<T> {
    const token = mintToken();
    // The lock directory lives INSIDE the store directory, so the store
    // directory must exist first. It is normally created by the first
    // persist, but that runs under the lock it would be created for — a
    // store opened on a path that does not exist yet (a first run that
    // starts empty) would otherwise fail its lock acquisition with ENOENT
    // before it ever got the chance to create its own directory.
    //
    // A NEWLY CREATED store directory also needs its ENTRY persisted in the
    // PARENT directory (fsyncing an inode does not make its directory entry
    // durable — see fsync(2)), or a power failure could remove the whole
    // directory after an acknowledged first write. The store dir's own
    // sync happens after every commit; the parent's sync happens here,
    // right after the mkdir that may have created it.
    // Directories needing an ancestor-entry sync in THIS pass: ancestors
    // missing before our mkdir (we created them), plus everything still
    // owed from a previous failed attempt. Declared OUTSIDE the try so the
    // catch can mark the whole pass as owed when any sync fails.
    const toSync: string[] = [...this.pendingAncestorSyncs];
    try {
      // Collect the chain of directories that DO NOT exist yet: recursive
      // mkdir creates each of them, and EVERY created entry needs its
      // containing directory synced (fsyncing a new inode never persists
      // its own entry — fsync(2)). The store dir's own sync happens after
      // every commit; the ancestors' syncs happen here, right after the
      // mkdir. Failures other than the platform-tolerated ones inside
      // syncDirectory propagate: an unconfirmed entry means an acknowledged
      // first write could vanish on a power cut.
      // On the FIRST acquire this instance also syncs the whole ancestor
      // chain even when everything already exists: another instance may
      // have created the directories with its own entry syncs still
      // outstanding, and existence is not durability (fsync(2)).
      let probe = this.dir;
      const includeAll = !this.firstAcquireSyncDone;
      for (;;) {
        const exists = await stat(probe).catch(() => false);
        if (!exists) {
          if (!toSync.includes(dirname(probe))) {
            toSync.push(dirname(probe));
          }
          const parent = dirname(probe);
          if (parent === probe) {
            break; // Reached the filesystem root.
          }
          probe = parent;
        } else {
          if (includeAll) {
            let walk = probe;
            while (true) {
              if (!toSync.includes(walk)) {
                toSync.push(walk);
              }
              const parent = dirname(walk);
              if (parent === walk) {
                break;
              }
              walk = parent;
            }
          }
          break;
        }
      }
      await mkdir(this.dir, { recursive: true });
      // Deepest-last: the entries closest to the root are synced first, so
      // the chain's durability builds top-down (a child's entry in its
      // parent is what each sync persists; every containing directory on
      // the path must be synced).
      toSync.reverse();
      for (const dir of toSync) {
        await syncDirectory(dir);
        // Done: drop it from the pending list.
        this.pendingAncestorSyncs = this.pendingAncestorSyncs.filter((p) => p !== dir);
      }
      this.firstAcquireSyncDone = true;
    } catch (err) {
      // A failure here leaves some entries unsynced while their directories
      // may already exist: retain EVERY ancestor this pass owed (the sync
      // list is rebuilt from `pendingAncestorSyncs` on the next acquire),
      // regardless of which layer reported the failure. Successful syncs
      // already removed themselves from the list.
      for (const dir of toSync) {
        if (!this.pendingAncestorSyncs.includes(dir)) {
          this.pendingAncestorSyncs.push(dir);
        }
      }
      throw wrapIo("create the store directory", err);
    }
    await acquireCommitLock(this.paths.lockPath, token, this.staleLockMsForTest ?? STALE_LOCK_MS);
    this.staleLockMsForTest = undefined;
    // The mutation verifies its own ownership right before the commit
    // rename: a stale-lock steal between reload and commit turns into a
    // typed CONFLICT instead of a lost update.
    const verifyOwn = (): Promise<void> => requireStillOwned(this.paths.lockPath, token);
    // Every persist inside this acquisition writes, publishes and cleans up
    // its OWN temp file: a shared temp path would bind the commit rename to
    // whichever inode last occupied it, so a displaced writer could rename
    // the CURRENT holder's half-prepared file (or the current holder could
    // publish a displaced writer's document). The nonce is unique per
    // acquisition, so two holders can never collide.
    const pinned = this.pinnedTempSuffixForTest;
    const tempPath = `${this.paths.tempPath}.${pinned !== undefined ? pinned.suffix : token.nonce}`;
    if (pinned !== undefined) {
      pinned.remaining -= 1;
      if (pinned.remaining <= 0) {
        this.pinnedTempSuffixForTest = undefined;
      }
    }
    let result: T;
    try {
      result = await fn(verifyOwn, tempPath);
    } finally {
      // Release in every outcome, but ONLY what is still ours: after a
      // stale-lock steal the lock belongs to the new holder, and removing
      // their owner token would let a third writer in while they work. The
      // release is best-effort — the lock is advisory and a stale one is
      // reclaimed after STALE_LOCK_MS, so a failed release must never mask
      // the mutation's own outcome.
      await releaseCommitLockIfOwned(this.paths.lockPath, token);
    }
    return result;
  }

  /**
   * Insert or guarded-overwrite one record and persist the change before
   * returning. `expectedVersion` makes the overwrite conditional; without
   * it an existing record is overwritten unconditionally (last-writer-wins,
   * validated against a fresh read of the file, never a cached copy).
   *
   * When the persist fails BEFORE the commit point (disk full, permission
   * loss, ...), the in-memory change is rolled back so memory and disk can
   * never disagree silently: the caller sees the STORE_IO failure and the
   * store stays exactly as it was before the rejected mutation.
   */
  put(
    collection: CollectionName,
    id: RecordId,
    data: StoreRecord,
    expectedVersion?: ExpectedVersion | number,
  ): Promise<StoredRecord> {
    requireCollectionName(collection);
    requireId(id);
    // Synchronous refusal for mutation-from-inside-a-mutator: in this
    // backend the nested mutation would be DEFERRED by the mutex and run
    // after the outer write-back, silently winning. Refuse at call time so
    // the file backend and the memory backend behave identically.
    requireNoMutatorActive();
    // Snapshot (and validate) BEFORE the mutation is queued: the queued body
    // runs after awaits, and a caller that does not await the put() promise
    // could mutate its object (or its expectedVersion token) in the meantime
    // — the memory backend acts on what was passed at call time, so the file
    // backend must too.
    const snapshot = requireRecordData(data);
    const token = requireExpectedVersionPair(expectedVersion);
    return this.runExclusive(() =>
      this.withCommitLock(async (verifyOwn, tempPath) => {
        this.requireHealthy();
        await this.reloadLocked();
        const previous = getRecord(this.doc, collection, id);
        const stored = putRecord(this.doc, collection, id, snapshot, token);
        try {
          await this.persistLocked({ verifyOwn, tempPath });
        } catch (err) {
          // Roll back ONLY pre-commit failures. A post-commit failure (the
          // rename already happened; persistLocked marked the store degraded)
          // must keep memory in the committed state, or reads would disagree
          // with the file a restart would load.
          if (!this.degraded) {
            this.restoreRecord(collection, id, previous);
          }
          throw err;
        }
        return stored;
      }));
  }

  /**
   * Guarded read-modify-write plus persist. The mutator runs on a copy; a
   * throw inside it leaves both the in-memory record and the file alone.
   * The version check runs against a fresh read of the file (see
   * {@link reloadLocked}); a persist failure rolls the record back.
   */
  update(
    collection: CollectionName,
    id: RecordId,
    mutate: (data: StoreRecord) => StoreRecord,
    expectedVersion?: ExpectedVersion | number,
  ): Promise<StoredRecord> {
    requireCollectionName(collection);
    requireId(id);
    // Same synchronous refusal as put/delete: a nested update issued from
    // inside a mutator would be queued past the outer write-back here.
    requireNoMutatorActive();
    // The token is snapshotted before queuing like the data (a caller may
    // mutate its token object before awaiting the update).
    const token = requireExpectedVersionPair(expectedVersion);
    return this.runExclusive(() =>
      this.withCommitLock(async (verifyOwn, tempPath) => {
        this.requireHealthy();
        await this.reloadLocked();
        const previous = getRecord(this.doc, collection, id);
        const stored = updateRecord(this.doc, collection, id, mutate, token);
        try {
          await this.persistLocked({ verifyOwn, tempPath });
        } catch (err) {
          if (!this.degraded) {
            this.restoreRecord(collection, id, previous);
          }
          throw err;
        }
        return stored;
      }));
  }

  /** Guarded delete plus persist; NOT_FOUND when absent; rollback on IO failure. */
  delete(collection: CollectionName, id: RecordId, expectedVersion?: ExpectedVersion | number): Promise<void> {
    requireCollectionName(collection);
    requireId(id);
    requireNoMutatorActive();
    const token = requireExpectedVersionPair(expectedVersion);
    return this.runExclusive(() =>
      this.withCommitLock(async (verifyOwn, tempPath) => {
        this.requireHealthy();
        await this.reloadLocked();
        const previous = getRecord(this.doc, collection, id);
        deleteRecord(this.doc, collection, id, token);
        try {
          await this.persistLocked({ verifyOwn, tempPath });
        } catch (err) {
          if (!this.degraded) {
            this.restoreRecord(collection, id, previous);
          }
          throw err;
        }
      }));
  }

  /**
   * Roll a single-record mutation back to `previous` (undefined = the
   * record was absent). Called only under the mutex, right after a failed
   * persist, so the in-memory document matches the bytes that are actually
   * on disk.
   */
  private restoreRecord(
    collection: CollectionName,
    id: RecordId,
    previous: StoredRecord | undefined,
  ): void {
    const col = collectionOf(this.doc, collection);
    if (previous === undefined) {
      col.delete(id);
    } else {
      col.set(id, previous);
    }
  }

  /** Number of records in one collection. */
  count(collection: CollectionName): Promise<number> {
    requireCollectionName(collection);
    return this.runExclusive(async () => countRecords(this.doc, collection));
  }

  /** Internal access for tests: the serialized document as it would be written. */
  debugSerialized(): string {
    return this.serializeDocumentForTest();
  }

  /**
   * TEST SEAM ONLY. Override the stale-lock age threshold for the NEXT
   * acquire/release cycle, so a test can exercise the abandoned-lock steal
   * deterministically (a directory's ctime cannot be backdated from
   * userspace, so a real 10-second wait is the only alternative).
   */
  debugStaleLockMsForTest(ms: number): void {
    this.staleLockMsForTest = ms;
  }

  /**
   * TEST SEAM ONLY. Pin the per-attempt temp path to a FIXED name for the
   * next TWO mutations, so a failure-injection test can park a directory
   * there and force deterministic pre-commit IO failures on two queued
   * mutations (the per-attempt nonce is intentionally unpredictable, which
   * makes the failure otherwise uninjectable from outside). The pin covers
   * the next two acquisitions because a single pin is consumed by whichever
   * queued mutation runs first.
   */
  debugPinTempPathForTest(suffix: string, count = 2): void {
    this.pinnedTempSuffixForTest = { suffix, remaining: count };
  }
}

/** Serialize the runtime document to a stable JSON string. */
function serializeDocument(doc: StoreDocument): string {
  const collections: Record<string, Record<string, unknown>> = {};
  const generations: Record<string, Record<string, number>> = {};
  for (const [name, col] of Object.entries(doc.collections)) {
    // Prototype-safe record maps: a plain `{}` object turns an assignment
    // to the key "__proto__" into a prototype write and the record would
    // vanish from the file. Record ids are validated against the reserved
    // keys anyway; this keeps the writer safe on its own.
    const records: Record<string, unknown> = Object.create(null);
    for (const id of [...col.keys()].sort()) {
      const stored = col.get(id)!;
      records[id] = { id: stored.id, version: stored.version, gen: stored.gen, data: stored.data };
    }
    collections[name] = records;
    // The generation counters are persisted alongside the records: a record
    // that was deleted survives only as its generation marker, and that
    // marker is what keeps the NEXT insert under the id in a fresh
    // generation no stale token can match.
    const gens: Record<string, number> = Object.create(null);
    for (const [id, gen] of [...generationsOf(doc, name as CollectionName).entries()].sort()) {
      gens[id] = gen;
    }
    generations[name] = gens;
  }
  return `${JSON.stringify({ schemaVersion: doc.schemaVersion, collections, generations }, null, 2)}\n`;
}

/**
 * Identity evidence for the stale lock directory, captured BEFORE the
 * quarantine rename: (device, inode). Timestamps are NOT identity — Linux
 * updates a directory's ctime on rename, so any ctime comparison across the
 * quarantine rename would reject the very directory that was just captured
 * and wedge acquisition forever (a crashed holder could then block startup
 * indefinitely). The (dev, ino) pair is what the rename preserves.
 *
 * The residual risk is inode REUSE: lockPath deleted and recreated by
 * another process between our stat and our rename, with the kernel handing
 * out the same inode number. That risk is closed by CONTENT, not
 * timestamps: the decision after the rename also compares the captured
 * directory's owner token against the one read at inspection time, and a
 * recreated directory necessarily belongs to a new acquisition whose token
 * differs (tokens are unique per acquisition). See {@link stealIfStale}.
 */
interface LockIdentity {
  readonly dev: number;
  readonly ino: number;
}

/** Capture the rename-stable identity of a lock directory. */
async function lockIdentity(lockPath: string): Promise<LockIdentity | undefined> {
  try {
    const s = await stat(lockPath);
    return { dev: s.dev, ino: s.ino };
  } catch {
    return undefined;
  }
}

/** Read the owner token text of a lock directory (undefined when absent). */
async function readOwnerText(lockPath: string): Promise<string | undefined> {
  try {
    const text = await readFile(join(lockPath, "owner"), "utf8");
    return parseTokenText(text) === undefined ? undefined : text;
  } catch {
    return undefined;
  }
}

/** True when the error is a plain ENOENT (file does not exist yet). */
function isNotFound(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === "ENOENT";
}

/** True when the error is EEXIST (the thing is already there). */
function isExists(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === "EEXIST";
}

/** How old a commit lock may be before it is considered abandoned (ms). */
export const STALE_LOCK_MS = 10_000;

/**
 * One acquisition of the commit lock. The token is written INSIDE the lock
 * directory at acquire time and read back before every commit, so a holder
 * that was silently dispossessed (stale-lock steal) can never complete its
 * mutation: its token no longer matches the lock on disk.
 */
interface LockToken {
  readonly pid: number;
  readonly nonce: string;
}

function tokenText(token: LockToken): string {
  return `${token.pid}:${token.nonce}`;
}

function parseTokenText(text: string): LockToken | undefined {
  const match = /^(\d+):([0-9a-f]+)$/.exec(text);
  return match === null ? undefined : { pid: Number(match[1]), nonce: match[2]! };
}

/**
 * Monotonic per-process counter, so two acquisitions from the SAME process
 * can never mint the same token: pid + timestamp + a collision from
 * Math.random alone would be possible within one millisecond, and two
 * holders sharing a token text could release each other's lock. The counter
 * makes token identity exact in-process; across processes the pid differs.
 */
let tokenCounter = 0;

/** Mint a token unique to this acquisition (pid + time + counter + random). */
function mintToken(): LockToken {
  tokenCounter = (tokenCounter + 1) % 0x10000;
  const nonce =
    Date.now().toString(16) +
    tokenCounter.toString(16).padStart(4, "0") +
    Math.floor(Math.random() * 0xffffffff).toString(16);
  return { pid: process.pid, nonce };
}

/** True when the on-disk owner token belongs to THIS acquisition. */
function isOwnToken(owner: LockToken | undefined, token: LockToken): boolean {
  return owner !== undefined && owner.pid === token.pid && owner.nonce === token.nonce;
}

/**
 * Acquire the commit lock by atomically creating its flag directory, then
 * writing this acquisition's token inside it. Polls while another holder is
 * inside its critical section; a lock older than STALE_LOCK_MS is reclaimed
 * via a token-checked steal, and the token verification in
 * {@link requireStillOwned} makes the takeover safe for the dispossessed
 * holder: its commit fails closed instead of writing after the new holder.
 */
async function acquireCommitLock(
  lockPath: string,
  token: LockToken,
  staleMs: number = STALE_LOCK_MS,
): Promise<void> {
  // The WAIT budget must cover at least one stale window plus one acquire:
  // a lock can be freshly created (by a crash seconds before our open) and
  // stays too young to steal for the whole stale window. If the deadline
  // equaled the stale age, a waiter would time out BEFORE reclamation was
  // even possible (or reclaim and immediately expire on the next iteration)
  // and the store would need an external retry to start. Double the stale
  // age gives steal-then-acquire a fair chance within one call.
  const deadline = Date.now() + 2 * staleMs;
  for (;;) {
    // The deadline is checked at the TOP of every iteration: every retry
    // path below (steal refused, directory gone between operations, a steal
    // that cannot complete on this filesystem) returns to this check, so no
    // path can spin past the promised timeout.
    if (Date.now() >= deadline) {
      throw new StoreError(
        "STORE_IO",
        "timed out waiting for the store commit lock (another instance or a " +
          `crashed process may hold ${lockPath})`,
      );
    }
    try {
      await mkdir(lockPath);
      // The token is part of the lock: write it before any work, and treat
      // a failure to persist it as a failed acquisition (release and
      // retry). The stamp is created EXCLUSIVELY: if an owner file already
      // exists here, the directory we just mkdir'd was reclaimed from under
      // us by another waiter's unstamped-lock steal — we never replace
      // their token (a path-based truncating write would).
      const stamped = await open(join(lockPath, "owner"), "wx", 0o600);
      try {
        await stamped.writeFile(tokenText(token), "utf8");
        return;
      } finally {
        await stamped.close();
      }
    } catch (err) {
      if (!isExists(err) && !isNotFound(err)) {
        throw wrapIo("acquire the store commit lock", err);
      }
      // EEXIST: someone else already owns this directory (another waiter's
      // mkdir won the race, or their unstamped-lock steal recreated it).
      // ENOENT: the directory vanished between our mkdir and the stamp.
      // Either way we abandon THIS attempt and fall THROUGH to the wait +
      // stale-check below — an EEXIST that skipped the wait/steal would
      // spin tight and never reclaim a stale lock (every later load or
      // mutation would poll to the deadline for nothing). We never touch
      // the existing owner file: a fresh-but-unstamped directory is some
      // acquisition's mkdir window and is reclaimed only by the age-checked
      // takeover path.
    }
    // Someone else holds the lock (or we lost the stamp race). Wait between
    // every attempt so a lock that cannot be stolen (for example on a
    // read-only filesystem) polls at a bounded rate instead of spinning,
    // then try a steal of a stale lock.
    await sleep(5);
    await stealIfStale(lockPath, token, staleMs);
  }
}

/**
 * Take over a lock whose holder looks abandoned (older than
 * STALE_LOCK_MS), without being able to delete a FRESH holder's lock.
 *
 * The steal moves the whole lock directory aside with ONE atomic rename and
 * only then decides whether the directory captured is the stale one that
 * was inspected. Identity is (dev, inode) — rename-stable — CONFIRMED BY
 * CONTENT: the owner token read after the quarantine must match the token
 * read before it. Timestamps cannot take part in this decision (a rename
 * updates ctime), and inode reuse is ruled out because a recreated
 * directory belongs to a new acquisition whose token differs. A
 * check-then-remove sequence on the live path cannot give this guarantee —
 * two waiting processes can both pass stat checks and then one would unlink
 * the OTHER's freshly acquired lock.
 *
 * If the captured directory turns out to belong to a newer holder, it is
 * renamed back into place. Should the path have been taken in the meantime,
 * the displaced holder is still safe: its ownership check runs before its
 * commit rename and fails closed when its token is gone.
 */
async function stealIfStale(
  lockPath: string,
  token: LockToken,
  stealStaleMs: number = STALE_LOCK_MS,
): Promise<void> {
  let inspected: Awaited<ReturnType<typeof stat>>;
  try {
    inspected = await stat(lockPath);
  } catch {
    // Released between our mkdir attempt and here: the next iteration's
    // mkdir wins. Nothing to steal.
    return;
  }
  if (Date.now() - inspected.ctimeMs <= stealStaleMs) {
    return; // Fresh lock with a live holder: keep waiting.
  }
  // Read the abandoned holder's token BEFORE moving the directory: it is
  // the content half of the identity check after the quarantine.
  const staleOwnerText = await readOwnerText(lockPath);
  if (staleOwnerText === undefined && inspected.nlink !== 2) {
    // No readable owner token, and the directory holds MORE than nothing
    // (nlink 2 = empty directory): not one of ours (an alien directory in
    // our path). Leave it alone; the deadline bounds the wait.
    return;
  }
  // staleOwnerText === undefined with an EMPTY directory is the crash
  // window between mkdir(lockPath) and the owner write: an abandoned
  // unstamped lock. It is reclaimable safely — it never belonged to a live
  // holder (a live holder stamps before any work), so identity + emptiness
  // is enough to finish the steal below (sameOwner compares undefined ===
  // undefined).
  const identity = { dev: inspected.dev, ino: inspected.ino };
  // Quarantine names are unique per attempt (token nonce), so two waiters
  // can never move each other's quarantine aside.
  const quarantine = `${lockPath}.${token.nonce}.steal`;
  try {
    await rename(lockPath, quarantine);
  } catch {
    // Released or re-created between the stat and the rename: retry.
    return;
  }
  const finishSteal = async (): Promise<void> => {
    // Confirmed: this IS the abandoned directory. A steal must remove the
    // holder's token WITH the directory — rmdir alone fails ENOTEMPTY and
    // the steal would spin forever.
    await unlink(join(quarantine, "owner")).catch(() => undefined);
    await rmdir(quarantine).catch(() => undefined);
  };
  const discardQuarantine = async (): Promise<void> => {
    await unlink(join(quarantine, "owner")).catch(() => undefined);
    await rmdir(quarantine).catch(() => undefined);
  };
  try {
    const captured = await stat(quarantine);
    const sameInode = captured.dev === identity.dev && captured.ino === identity.ino;
    const sameOwner = (await readOwnerText(quarantine)) === staleOwnerText;
    if (sameInode && sameOwner) {
      await finishSteal();
      return;
    }
    // A newer holder's directory slipped in before our rename (different
    // inode, or same inode reused with a different token). Put it back so
    // its owner can continue untouched.
    try {
      await rename(quarantine, lockPath);
      return;
    } catch {
      // The path was re-taken while we held the directory in quarantine:
      // the displaced holder fails closed on its own ownership check, so
      // discard the quarantine rather than leak the directory.
      await discardQuarantine();
    }
  } catch {
    // The quarantined directory vanished under us (another waiter's steal
    // of the same name is impossible — the nonce is ours — but the holder
    // itself may have removed files). Leave nothing behind.
    await discardQuarantine();
  }
}

/**
 * True while THIS acquisition still owns the lock. Called immediately
 * before the commit rename: if the lock was stolen (the holder was assumed
 * dead but later resumed), the on-disk owner token differs and the caller
 * must abort — it may no longer commit what it prepared under a lost lock.
 */
async function requireStillOwned(lockPath: string, token: LockToken): Promise<void> {
  let ownerText: string;
  try {
    ownerText = await readFile(join(lockPath, "owner"), "utf8");
  } catch (err) {
    if (isNotFound(err)) {
      throw new StoreError("CONFLICT", "the commit lock was lost before the commit: retry the mutation");
    }
    throw wrapIo("verify the store commit lock", err);
  }
  const owner = parseTokenText(ownerText);
  // pid AND nonce: token identity is per acquisition, so a holder refuses to
  // commit under a lock that is not exactly the one it acquired.
  if (!isOwnToken(owner, token)) {
    throw new StoreError(
      "CONFLICT",
      "the commit lock was taken over before the commit (the holder looked " +
        "stale): re-read the store and retry the mutation",
    );
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Release the commit lock: remove the owner token first, then the lock
 * directory itself. rmdir refuses a non-empty directory (ENOTEMPTY), so a
 * release that skipped the token would leave the lock behind forever — every
 * later acquisition would then wait out the stale-lock window (and a steal
 * that cannot empty the directory would spin without bound).
 */
async function releaseCommitLock(lockPath: string): Promise<void> {
  try {
    await unlink(join(lockPath, "owner"));
  } catch (err) {
    if (!isNotFound(err)) {
      throw wrapIo("release the store commit lock", err);
    }
  }
  try {
    await rmdir(lockPath);
  } catch (err) {
    if (!isNotFound(err)) {
      throw wrapIo("release the store commit lock", err);
    }
  }
}

/**
 * Release the commit lock ONLY when this acquisition still owns it. After a
 * stale-lock steal the lock belongs to the new holder: deleting their owner
 * token (or directory) would let a third writer in while the new holder is
 * still inside its critical section.
 *
 * The release must never MODIFY the lock in place: overwriting the owner
 * token cannot tell whose token it replaced, and a stalled releaser would
 * clobber a newer holder's stamp. Instead the WHOLE directory is moved
 * aside with one atomic rename (the same quarantine primitive the steal
 * uses), and the decision is made on the quarantined copy: if the captured
 * directory's owner token is ours, the release is done; if it is not (a
 * takeover slipped in between our read and our rename), the directory is
 * renamed BACK into place so the new holder keeps its lock. Should the path
 * have been taken meanwhile, the displaced holder fails closed on its own
 * ownership check — bounded harm, no data corruption, and the live lock
 * path is never overwritten by a releaser.
 */
async function releaseCommitLockIfOwned(lockPath: string, token: LockToken): Promise<void> {
  const ownerText = await readOwnerText(lockPath);
  if (ownerText === undefined || !isOwnToken(parseTokenText(ownerText), token)) {
    return;
  }
  const quarantine = `${lockPath}.release-${token.nonce}`;
  try {
    await rename(lockPath, quarantine);
  } catch {
    // Gone, or taken over between our read and our rename: nothing of ours
    // to release (or a new holder is live — never touch their lock).
    return;
  }
  const capturedOwner = await readOwnerText(quarantine);
  if (capturedOwner !== undefined && isOwnToken(parseTokenText(capturedOwner), token)) {
    // Confirmed ours: remove token WITH the directory (rmdir alone fails
    // ENOTEMPTY and would leave the lock stuck for the stale-lock window).
    await unlink(join(quarantine, "owner")).catch(() => undefined);
    await rmdir(quarantine).catch(() => undefined);
    return;
  }
  // Not ours anymore: put the (new holder's) directory back.
  try {
    await rename(quarantine, lockPath);
    return;
  } catch {
    // The path was re-taken meanwhile: the displaced holder fails closed on
    // its own ownership check; discard the quarantine rather than leak it.
    await unlink(join(quarantine, "owner")).catch(() => undefined);
    await rmdir(quarantine).catch(() => undefined);
  }
}

/** Best-effort release: never masks the mutation result it follows. */
async function releaseCommitLockBestEffort(lockPath: string): Promise<void> {
  try {
    await releaseCommitLock(lockPath);
  } catch {
    // The lock directory is reclaimable after STALE_LOCK_MS; a release
    // failure here must not override the mutation's own outcome.
  }
}

/** Best-effort removal; used for post-mortem snapshots, never for data. */
async function unlinkBestEffort(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    // Nothing depends on the snapshot existing.
  }
}

/**
 * Store failures that must never be absorbed by the recovery path: the file
 * is readable but its CONTENT is unusable in a way that implies the store
 * cannot safely substitute another generation (a newer schema version, or a
 * migration that failed mid-way). Byte-level corruption (STORE_CORRUPT /
 * STORE_INVARIANT) may fall through to backups; these may not.
 */
function isHardStoreFailure(err: StoreError): boolean {
  return (
    err.code === "STORE_M_UNKNOWN_VERSION" ||
    err.code === "STORE_M_BAD_MIGRATION" ||
    err.code === "STORE_M_FAILED" ||
    // A malformed generations root is not byte corruption: the document
    // parses, so recovery from a backup would silently drop its records
    // (and its deleted ids' generation history) while appearing to fix
    // something. Refuse the load with the file intact instead.
    err.code === "STORE_GENERATIONS_MALFORMED"
  );
}

/** Re-throw an OS error as a typed STORE_IO failure with the operation named. */
function wrapIo(operation: string, err: unknown): StoreError {
  if (err instanceof StoreError) {
    return err;
  }
  const code = (err as NodeJS.ErrnoException)?.code;
  return new StoreError(
    "STORE_IO",
    `failed to ${operation}${code === undefined ? "" : ` (${code})`}: ${err instanceof Error ? err.message : String(err)}`,
  );
}

/**
 * Move a corrupt live file aside before any recovery, so its bytes are
 * preserved exactly once and never overwritten silently.
 */
async function parkCorrupt(
  livePath: string,
  corruptPath: string,
  verifyOwn: () => Promise<void>,
  corruptText: string,
): Promise<boolean> {
  try {
    // Never overwrite a previous archive: every parked generation is
    // distinct evidence. Shift the existing chain (corrupt, corrupt.1, ...)
    // one slot down to the first free name, then move the new file into the
    // vacated base slot. The base slot only joins the chain when it exists
    // (an ENOENT there means there is nothing to shift, not a failure).
    const chain: string[] = [];
    if (await fileExists(corruptPath)) {
      chain.push(corruptPath);
    }
    for (let i = 1; ; i++) {
      const candidate = `${corruptPath}.${i}`;
      if (await fileExists(candidate)) {
        chain.push(candidate);
      } else {
        break;
      }
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      // Each archive shift is an awaited rename touching SHARED state:
      // re-verify ownership before every one, or a loader displaced mid-
      // shift would keep rearranging a NEWER holder's corrupt archive.
      await verifyOwn();
      await rename(chain[i]!, `${corruptPath}.${i + 1}`);
    }
    // The archive shifts above take several awaited operations: re-check
    // ownership and the live content IMMEDIATELY before the final rename,
    // or a loader displaced during the shift would move a NEWER holder's
    // healthy live file into the corrupt archive (its own later conflict
    // cannot undo that removal).
    await verifyOwn();
    const stripBom = (t: string): string => (t.charCodeAt(0) === 0xfeff ? t.slice(1) : t);
    const current = await readFile(livePath, "utf8").catch(() => null);
    // The content read above is awaited: re-verify ownership AFTER it and
    // BEFORE the rename, or a takeover during that read would let this
    // loader move a NEWER holder's healthy live file into the archive.
    await verifyOwn();
    if (current === null || (current !== corruptText && stripBom(current) !== stripBom(corruptText))) {
      // Not the bytes we judged corrupt: leave everything alone and tell
      // the caller to RESTART the load — continuing to backups or an empty
      // start could overwrite the (possibly repaired) live file with older
      // state, and the replacement bytes were never archived.
      return false;
    }
    await rename(livePath, corruptPath);
    return true;
  } catch (err) {
    if (!isNotFound(err)) {
      throw wrapIo("park the corrupt store file", err);
    }
    return false;
  }
}

/** True when the path exists and is readable (false only for ENOENT). */
async function fileExists(path: string): Promise<boolean> {
  try {
    await readFile(path);
    return true;
  } catch (err) {
    if (isNotFound(err)) {
      return false;
    }
    throw wrapIo(`probe ${path}`, err);
  }
}

/**
 * Rotate backups: live -> newest, newest -> older, oldest drops off.
 * Rotation copies (not renames) the live file: the live file must still be
 * there if the write that follows fails, so recovery always has a source.
 */
async function rotateBackups(
  paths: FileStorePaths,
  verifyOwn?: () => Promise<void>,
  attemptTempPath?: string,
): Promise<void> {
  // Shift oldest -> vacated first: .2 -> .3, then .1 -> .2, then the live
  // file becomes the new .1. Reading each source before anything shifts it
  // keeps every generation a distinct snapshot. Without an ownership check
  // (the load-recovery path, which runs under the lock it also verifies
  // elsewhere) the copies go straight to the shared paths.
  if (verifyOwn === undefined || attemptTempPath === undefined) {
    for (let i = paths.backupPaths.length - 1; i >= 1; i--) {
      await copyFileIfPossible(paths.backupPaths[i - 1]!, paths.backupPaths[i]!);
    }
    const newest = paths.backupPaths[0];
    if (newest !== undefined) {
      await copyFileIfPossible(paths.livePath, newest);
    }
    return;
  }
  // Takeover-safe rotation: stage EVERY shifted generation at a path unique
  // to this attempt, verify ownership, then publish all staged copies with
  // renames (each rename is atomic; the checks bound what can be replaced).
  const stage = (slot: string): string => `${slot}.staging-${attemptTempPath.split(".").pop()}`;
  const staged: Array<{ stagePath: string; target: string; bytes: Buffer | undefined }> = [];
  for (let i = paths.backupPaths.length - 1; i >= 1; i--) {
    const target = paths.backupPaths[i]!;
    staged.push({
      stagePath: stage(target),
      target,
      bytes: await readFileIfExists(paths.backupPaths[i - 1]!),
    });
  }
  const newest = paths.backupPaths[0];
  if (newest !== undefined) {
    staged.push({
      stagePath: stage(newest),
      target: newest,
      bytes: await readFileIfExists(paths.livePath),
    });
  }
  await verifyOwn();
  for (const item of staged) {
    try {
      if (item.bytes === undefined) {
        // No source (no live file yet, or an empty backup slot): the target
        // stays as it is — rotation never manufactures a generation.
        await unlinkBestEffort(item.stagePath);
        continue;
      }
      const handle = await open(item.stagePath, "wx", 0o600);
      try {
        await handle.writeFile(item.bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      // The staged writes above are awaited; re-verify ownership before
      // EACH publication so a takeover that slipped in during staging never
      // replaces the current holder's generation.
      if (verifyOwn !== undefined) {
        await verifyOwn();
      }
      await rename(item.stagePath, item.target);
    } catch (err) {
      await unlinkBestEffort(item.stagePath);
      throw wrapIo(`rotate the store backup ${item.target}`, err);
    }
  }
}

/** Read a file's bytes, or undefined when it does not exist. */
async function readFileIfExists(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path);
  } catch (err) {
    if (isNotFound(err)) {
      return undefined;
    }
    throw wrapIo(`read ${path} for backup rotation`, err);
  }
}

async function copyFileIfPossible(from: string, to: string): Promise<void> {
  try {
    const bytes = await readFile(from);
    // The backup copies go through the same fsync discipline as the live
    // file: recovery must be able to trust them after a power cut, so a
    // backup that exists but was never flushed is worse than none.
    const handle = await open(to, "w", 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (err) {
    if (!isNotFound(err)) {
      throw wrapIo(`rotate the store backup ${to}`, err);
    }
    // Missing source (no live file yet, or an empty backup slot): fine.
  }
}

/** fsync a directory so a completed rename survives a power cut. */
async function syncDirectory(dir: string): Promise<void> {
  let handle;
  try {
    handle = await open(dir, "r");
  } catch (err) {
    // Directory opens are unsupported on some platforms; the file fsync
    // already happened, so the data itself is durable either way.
    if ((err as NodeJS.ErrnoException)?.code === "EISDIR" || (err as NodeJS.ErrnoException)?.code === "EBADF") {
      return;
    }
    throw wrapIo("open the store directory for fsync", err);
  }
  try {
    await handle.sync();
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EINVAL") {
      // Some filesystems refuse directory fsync; treat as best-effort.
      return;
    }
    throw err;
  } finally {
    await handle.close();
  }
}

/**
 * Remove the store directory's files (used by tests to start clean).
 * Exposed so the failure-path tests can reset without knowing the layout.
 * Honors the configured backup count (and the corrupt-archive chain), so a
 * reset with a non-default configuration leaves no stale generations that a
 * reopen could accidentally restore.
 */
export async function resetStoreDir(
  dir: string,
  fileName = STORE_FILE_NAME,
  backupCount = BACKUP_COUNT,
): Promise<void> {
  if (
    typeof backupCount !== "number" ||
    !Number.isSafeInteger(backupCount) ||
    backupCount < 1
  ) {
    throw new StoreError("STORE_VALIDATION", "backupCount must be a positive integer");
  }
  const paths = storePaths(dir, fileName, backupCount);
  const targets = [
    paths.livePath,
    paths.tempPath,
    ...paths.backupPaths,
    // The corrupt archive chain is unbounded; walk it to its actual end
    // instead of a fixed prefix so a reset never leaves stale generations.
    paths.corruptPath,
    ...await listCorruptArchiveChain(paths.corruptPath),
  ];
  for (const path of targets) {
    try {
      await unlink(path);
    } catch (err) {
      if (!isNotFound(err)) {
        throw wrapIo(`remove ${path}`, err);
      }
    }
  }
  // A lock directory left behind (crashed holder) must also go, or the next
  // mutation would wait out the stale-lock window for nothing. It is a
  // DIRECTORY, so unlink would fail with EISDIR — remove it with rmdir. An
  // acquired lock still holds the holder's owner token, and rmdir refuses a
  // non-empty directory (ENOTEMPTY), so the token goes first (the same
  // order a normal lock release uses).
  await unlinkBestEffort(join(paths.lockPath, "owner"));
  await rmdirBestEffort(paths.lockPath);
  // The store directory is test/reset support: durability of the recreated
  // directory entry is owned by the next mutation's parent-sync (see
  // withCommitLock), so a plain mkdir is enough here.
  await mkdir(dirname(paths.livePath), { recursive: true });
}

/**
 * Enumerate the corrupt-archive chain (corrupt, corrupt.1, corrupt.2, ...)
 * up to the first missing slot. Bounded by the chain actually on disk, and
 * a hard cap guards against a pathologically long chain.
 */
async function listCorruptArchiveChain(corruptPath: string): Promise<string[]> {
  const chain: string[] = [];
  for (let i = 1; i <= 4096; i++) {
    const candidate = `${corruptPath}.${i}`;
    try {
      await readFile(candidate);
    } catch (err) {
      if (isNotFound(err)) {
        break;
      }
      throw wrapIo(`probe ${candidate}`, err);
    }
    chain.push(candidate);
  }
  return chain;
}

/** Remove a directory if present; missing is already gone. */
async function rmdirBestEffort(path: string): Promise<void> {
  try {
    await rmdir(path);
  } catch (err) {
    if (!isNotFound(err)) {
      throw wrapIo(`remove ${path}`, err);
    }
  }
}
