/**
 * File-backend durability: restart round-trips, atomic-write contract,
 * backup rotation, concurrent writers, and corrupt-file recovery.
 *
 * Every test runs on its own temp directory and cleans it up.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir, stat, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { FileStore, StoreError, resetStoreDir, storePaths } from "../src/index.ts";
import { mkTempDir } from "./helpers.ts";

/** Open a store on a fresh dir, run `seed`, close nothing (no lock to hold). */
async function seededStore(dir: string, seed: (store: FileStore) => Promise<void>): Promise<FileStore> {
  const store = new FileStore({ dir });
  await store.load();
  await seed(store);
  return store;
}

test("restart durability: a reopened store sees every committed record", async () => {
  const dir = await mkTempDir("durability");
  await seededStore(dir, async (store) => {
    await store.put("ladders", "L1", { owner: "o", heir: "h", rungs: 3 });
    await store.put("rungs", "R1", { ladderId: "L1", index: 0 });
    await store.update("ladders", "L1", (d) => ({ ...d, rungs: 5 }));
    await store.put("wallets", "W1", { balance: 5_000 });
    await store.delete("rungs", "R1");
  });
  const reopened = new FileStore({ dir });
  await reopened.load();
  const ladder = await reopened.getOrFail("ladders", "L1");
  assert.deepEqual(ladder.data, { owner: "o", heir: "h", rungs: 5 });
  assert.equal(ladder.version, 2, "the update's version bump must survive the restart");
  assert.equal(await reopened.get("rungs", "R1"), undefined, "the delete must survive the restart");
  assert.equal(await reopened.count("wallets"), 1);

  // Records written after the last mutation are read consistently, and the
  // version race restarts from the persisted versions.
  await reopened.put("ladders", "L1", { owner: "o", heir: "h", rungs: 6 }, 2);
  assert.equal((await reopened.getOrFail("ladders", "L1")).version, 3);
});

test("the on-disk document carries the schema version and the envelope shape", async () => {
  const dir = await mkTempDir("shape");
  await seededStore(dir, async (store) => {
    await store.put("audit", "A1", { kind: "checkin", height: 100 });
  });
  const raw = JSON.parse(await readFile(storePaths(dir).livePath, "utf8"));
  assert.equal(raw.schemaVersion, 3);
  assert.deepEqual(raw.collections.audit.A1, {
    id: "A1",
    version: 1,
    gen: 1,
    data: { kind: "checkin", height: 100 },
  });
  assert.deepEqual(raw.generations.audit, { A1: 1 }, "generation counters persist beside the records");
  for (const name of ["ladders", "rungs", "wallets", "outbox", "jobs", "audit"]) {
    assert.ok(raw.collections[name], `collection ${name} present on disk`);
  }
});

test("an intermediate write never leaves a torn live file: temp file is used and renamed", async () => {
  const dir = await mkTempDir("atomic");
  const store = await seededStore(dir, async (s) => {
    await s.put("jobs", "J1", { state: "queued" });
    await s.put("jobs", "J2", { state: "queued" });
  });
  const paths = storePaths(dir);
  // During normal operation no temp file lingers after a mutation.
  await store.put("jobs", "J3", { state: "queued" });
  const files = await readdir(dir);
  assert.ok(!files.some((f) => f.endsWith(".tmp")), `temp file lingered: ${files.join(", ")}`);
  // And the live file parses as complete JSON after every mutation.
  const raw = JSON.parse(await readFile(paths.livePath, "utf8"));
  assert.equal(Object.keys(raw.collections.jobs).length, 3);
});

test("the store directory is created when missing", async () => {
  const dir = await mkTempDir("mkdir");
  const nested = `${dir}/does/not/exist/yet`;
  const store = new FileStore({ dir: nested });
  await store.load();
  await store.put("wallets", "W1", { balance: 1 });
  assert.equal((await stat(storePaths(nested).livePath)).isFile(), true);
});

test("backup rotation keeps the last generations and the oldest drops off", async () => {
  const dir = await mkTempDir("rotation");
  const store = new FileStore({ dir });
  await store.load();
  // Writes 1..5 produce live + up to 3 backups, each a full document.
  for (let i = 1; i <= 5; i++) {
    await store.put("outbox", `N${i}`, { seq: i });
  }
  const paths = storePaths(dir);
  const backups = [];
  for (const p of paths.backupPaths) {
    try {
      backups.push(JSON.parse(await readFile(p, "utf8")));
    } catch {
      // A missing generation is possible before enough writes have happened.
    }
  }
  assert.equal(backups.length, 3, "exactly BACKUP_COUNT backups are kept");
  for (const backup of backups) {
    assert.equal(backup.schemaVersion, 3);
    assert.ok(Object.keys(backup.collections.outbox).length >= 2, "backups hold full documents");
  }
  // Generation .3 (oldest) is the 2nd write's state; .1 (newest) is the
  // state just before the 5th write.
  const newest = JSON.parse(await readFile(paths.backupPaths[0]!, "utf8"));
  assert.deepEqual(Object.keys(newest.collections.outbox).sort(), ["N1", "N2", "N3", "N4"]);
  const oldest = JSON.parse(await readFile(paths.backupPaths[paths.backupPaths.length - 1]!, "utf8"));
  assert.deepEqual(Object.keys(oldest.collections.outbox).sort(), ["N1", "N2"]);
});

test("concurrent writers: parallel mutations all land, no torn file, versions distinct", async () => {
  const dir = await mkTempDir("concurrent");
  const store = new FileStore({ dir });
  await store.load();
  // 30 concurrent puts + updates + deletes from the SAME store handle.
  const writers = Array.from({ length: 30 }, (_, i) =>
    i % 3 === 0
      ? store.put("outbox", `N${i}`, { seq: i })
      : i % 3 === 1
        ? store.put("jobs", `J${i}`, { seq: i })
        : store.put("audit", `A${i}`, { seq: i }),
  );
  const results = await Promise.all(writers);
  assert.equal(results.length, 30);
  assert.equal(await store.count("outbox"), 10);
  assert.equal(await store.count("jobs"), 10);
  assert.equal(await store.count("audit"), 10);

  // The file after the storm is one complete valid document.
  const raw = JSON.parse(await readFile(storePaths(dir).livePath, "utf8"));
  assert.equal(Object.keys(raw.collections.outbox).length, 10);
  // And a fresh handle reading the same dir agrees.
  const reopened = new FileStore({ dir });
  await reopened.load();
  assert.equal(await reopened.count("audit"), 10);
  for (const stored of await reopened.list("outbox")) {
    assert.equal(stored.version, 1);
  }
});

test("concurrent guarded updates of the same record serialize; the loser conflicts", async () => {
  const dir = await mkTempDir("race");
  const store = new FileStore({ dir });
  await store.load();
  await store.put("jobs", "J1", { state: "queued", tries: 0 });
  // Two writers race to claim the same job from the same read version.
  const winner = store.update("jobs", "J1", (d) => ({ ...d, state: "claimed", tries: 1 }), 1);
  const loser = store
    .update("jobs", "J1", (d) => ({ ...d, state: "claimed-other", tries: 1 }), 1)
    .then(() => null, (err: unknown) => err);
  const [a, b] = await Promise.all([winner, loser]);
  const final = await store.getOrFail("jobs", "J1");
  assert.equal(final.version, 2);
  assert.ok(
    final.data.state === "claimed" || final.data.state === "claimed-other",
    "exactly one of the two writes landed",
  );
  const conflict = [a, b].find((r) => r instanceof StoreError) as StoreError | undefined;
  assert.ok(conflict, "one of the two racers must see a typed CONFLICT");
  assert.equal(conflict.code, "CONFLICT");
});

test("corrupt live file: newest intact backup is recovered, corrupt bytes parked aside", async () => {
  const dir = await mkTempDir("recover");
  const store = new FileStore({ dir });
  await store.load();
  for (let i = 1; i <= 4; i++) {
    await store.put("outbox", `N${i}`, { seq: i });
  }
  // State on disk now: live = 4 records, .1 = 3 records, .2 = 2, .3 = 1.
  const paths = storePaths(dir);
  const goodLive = await readFile(paths.livePath, "utf8");
  // Simulate a torn final write: the live file holds truncated JSON.
  await writeFileTruncated(paths.livePath, goodLive);

  const recovered = new FileStore({ dir });
  await recovered.load();
  // The newest intact backup (.1) held the 3-record state; recovery
  // restored it to the live path.
  const list = await recovered.list("outbox");
  assert.deepEqual(
    list.map((r) => r.id).sort(),
    ["N1", "N2", "N3"],
    "recovered the newest intact generation",
  );
  // The corrupt bytes were preserved for post-mortem, not destroyed.
  const parked = await readFile(paths.corruptPath, "utf8");
  assert.ok(parked.startsWith("{"), "the parked corrupt file keeps the raw bytes");
  assert.equal(parked.length, Math.floor(goodLive.length / 2));
  // And the store keeps working: the next mutation persists normally.
  await recovered.put("outbox", "N4", { seq: 4 });
  const reopened = new FileStore({ dir });
  await reopened.load();
  assert.deepEqual((await reopened.list("outbox")).map((r) => r.id).sort(), ["N1", "N2", "N3", "N4"]);
});

test("all backups corrupt and live corrupt: store starts empty rather than lying", async () => {
  const dir = await mkTempDir("allcorrupt");
  const store = new FileStore({ dir });
  await store.load();
  await store.put("jobs", "J1", { state: "queued" });
  const paths = storePaths(dir);
  const goodLive = await readFile(paths.livePath, "utf8");
  for (const p of [paths.livePath, ...paths.backupPaths]) {
    await writeFileTruncated(p, goodLive);
  }
  const recovered = new FileStore({ dir });
  await recovered.load();
  assert.equal(await recovered.count("jobs"), 0, "no fabrications: an unrecoverable store starts empty");
  // The corrupt live file is parked aside before anything overwrites it.
  const parked = await readFile(paths.corruptPath, "utf8");
  assert.ok(parked.length > 0);
});

test("a corrupt live file with NO backups: empty start, bytes parked", async () => {
  const dir = await mkTempDir("nobackup");
  const store = new FileStore({ dir });
  await store.load();
  await store.put("jobs", "J1", { state: "queued" });
  const paths = storePaths(dir);
  await writeFileTruncated(paths.livePath, await readFile(paths.livePath, "utf8"));
  const recovered = new FileStore({ dir });
  await recovered.load();
  assert.equal(await recovered.count("jobs"), 0);
  assert.ok((await readFile(paths.corruptPath, "utf8")).length > 0);
});

test("unknown schema version fails closed and the file is not destroyed", async () => {
  const dir = await mkTempDir("futureversion");
  const store = new FileStore({ dir });
  await store.load();
  await store.put("jobs", "J1", { state: "queued" });
  const paths = storePaths(dir);
  const goodLive = await readFile(paths.livePath, "utf8");
  const future = { ...JSON.parse(goodLive), schemaVersion: 99 };
  // Intact bytes, wrong version: this is NOT the corruption path, so the
  // load must fail closed without parking or rewriting anything.
  await writeFileFull(paths.livePath, JSON.stringify(future, null, 2));

  const loader = new FileStore({ dir });
  await assert.rejects(() => loader.load(), (err: unknown) => {
    assert.ok(err instanceof StoreError);
    assert.equal((err as StoreError).code, "STORE_M_UNKNOWN_VERSION");
    return true;
  });
  // The future-version file must still be on disk byte-for-byte.
  assert.equal(await readFile(paths.livePath, "utf8"), JSON.stringify(future, null, 2));
});

test("a missing store file with no backups starts empty and persists on first write", async () => {
  const dir = await mkTempDir("first");
  const store = new FileStore({ dir });
  await store.load();
  assert.equal(await store.count("jobs"), 0);
  await store.put("jobs", "J1", { state: "queued" });
  const reopened = new FileStore({ dir });
  await reopened.load();
  assert.equal(await reopened.count("jobs"), 1);
});

test("invalid FileStore options are rejected before any IO", async () => {
  assert.throws(() => new FileStore({ dir: "" }), StoreError);
  assert.throws(() => new FileStore({ dir: "x", fileName: "" }), StoreError);
  assert.throws(() => new FileStore({ dir: "x", backupCount: 0 }), StoreError);
  assert.throws(() => new FileStore({ dir: "x", backupCount: 1.5 }), StoreError);
});

test("a failed persist rolls the in-memory change back (put/update/delete)", async () => {
  const dir = await mkTempDir("rollback");
  const store = new FileStore({ dir });
  await store.load();
  await store.put("jobs", "J1", { state: "queued" });
  const persistedBefore = store.debugSerialized();

  // Make every subsequent write to the directory fail: each persist writes
  // its OWN per-attempt temp file (nonce unpredictable by design), so the
  // injection pins the next mutation's temp path to a known name and parks
  // a directory there — open("wx") then fails at OS level for that attempt
  // (chmod-based tests do not work as root).
  const paths = storePaths(dir);
  const { mkdir: mkdirp, rmdir } = await import("node:fs/promises");
  const blockedPath = `${paths.tempPath}.pinned`;
  await mkdirp(blockedPath);
  const pin = () => store.debugPinTempPathForTest("pinned");
  try {
    pin();
    await assert.rejects(() => store.put("jobs", "J2", { state: "queued" }), (err: unknown) => {
      assert.ok(err instanceof StoreError, `expected StoreError, got ${String(err)}`);
      assert.equal((err as StoreError).code, "STORE_IO");
      return true;
    });
    pin();
    await assert.rejects(
      () => store.update("jobs", "J1", (d) => ({ ...d, state: "running" })),
      StoreError,
    );
    pin();
    await assert.rejects(() => store.delete("jobs", "J1"), StoreError);
  } finally {
    await rmdir(blockedPath);
  }

  // Memory must match the last SUCCESSFULLY persisted bytes exactly: the
  // failed J2 insert, the J1 update and the J1 delete are all rolled back.
  assert.equal(store.debugSerialized(), persistedBefore);
  assert.deepEqual((await store.getOrFail("jobs", "J1")).data, { state: "queued" });
  assert.equal(await store.get("jobs", "J2"), undefined);

  // After the IO problem is fixed, the store keeps working normally.
  await store.put("jobs", "J2", { state: "queued" });
  const reopened = new FileStore({ dir });
  await reopened.load();
  assert.equal(await reopened.count("jobs"), 2);
});

/** Truncate a JSON file mid-document to simulate a torn write. */
async function writeFileTruncated(path: string, content: string): Promise<void> {
  const cut = Math.floor(content.length / 2);
  const { writeFile } = await import("node:fs/promises");
  await writeFile(path, content.slice(0, cut), "utf8");
}

/** Replace a file with complete (non-truncated) content. */
async function writeFileFull(path: string, content: string): Promise<void> {
  const { writeFile } = await import("node:fs/promises");
  await writeFile(path, content, "utf8");
}

test("each corrupt generation is archived separately, never overwritten", async () => {
  const dir = await mkTempDir("archive");
  const store = new FileStore({ dir });
  await store.load();
  for (let i = 1; i <= 2; i++) {
    await store.put("jobs", `J${i}`, { state: "queued" });
  }
  const paths = storePaths(dir);
  const goodLive = await readFile(paths.livePath, "utf8");

  // First corruption: recovery restores .1; the torn bytes are archived.
  await writeFileTruncated(paths.livePath, goodLive);
  const first = new FileStore({ dir });
  await first.load();
  assert.deepEqual((await first.list("jobs")).map((r) => r.id), ["J1"]);
  const firstArchive = await readFile(paths.corruptPath, "utf8");
  assert.ok(firstArchive.length < goodLive.length);

  // Second corruption: the FIRST archive must survive (shifted to slot .1,
  // not overwritten), and the new torn bytes take the base archive slot.
  // The live path now holds the recovered 1-record document; corrupt it.
  const recovered = await readFile(paths.livePath, "utf8");
  await writeFileTruncated(paths.livePath, recovered);
  const second = new FileStore({ dir });
  await second.load();
  const firstArchiveShifted = await readFile(`${paths.corruptPath}.1`, "utf8");
  assert.equal(firstArchiveShifted, firstArchive, "the first archive is preserved verbatim");
  const secondArchive = await readFile(paths.corruptPath, "utf8");
  assert.ok(secondArchive.length > 0, "the second corrupt generation got its own slot");
  assert.notEqual(secondArchive, firstArchive);
});

test("cross-instance guarded write: a stale instance conflicts instead of overwriting", async () => {
  const dir = await mkTempDir("twoinst");
  // Instance A and B both open the same directory.
  const a = new FileStore({ dir });
  await a.load();
  await a.put("jobs", "J1", { state: "queued" });
  const b = new FileStore({ dir });
  await b.load();
  const v1 = (await b.getOrFail("jobs", "J1")).version;

  // A commits a change; B still holds the pre-A copy.
  await a.update("jobs", "J1", (d) => ({ ...d, state: "running-a" }));

  // B's guarded update must now see A's committed version and CONFLICT —
  // not overwrite it from B's stale cached document.
  await assert.rejects(
    () => b.update("jobs", "J1", (d) => ({ ...d, state: "from-b" }), v1),
    (err: unknown) => err instanceof StoreError && err.code === "CONFLICT",
  );
  // Verify the winner through a FRESH handle that reads the file, not
  // through A's in-memory cache: the assertion must hold for what is
  // persisted, not for what A believes.
  const fromDisk = new FileStore({ dir });
  await fromDisk.load();
  const winner = await fromDisk.getOrFail("jobs", "J1");
  assert.deepEqual(winner.data, { state: "running-a" }, "A's committed write survives B's stale attempt");
  assert.equal(winner.version, 2);
});

test("a pre-commit persist failure keeps the store healthy and retryable", async () => {
  const dir = await mkTempDir("degraded");
  const store = new FileStore({ dir });
  await store.load();
  await store.put("jobs", "J1", { state: "queued" });

  const paths = storePaths(dir);
  const { mkdir, rmdir } = await import("node:fs/promises");
  // Pin the next mutation's per-attempt temp path to a known name and park
  // a directory there: open("wx") fails before the rename, which is the
  // injection point the pre-commit failure needs.
  const blockedPath = `${paths.tempPath}.pinned`;
  await mkdir(blockedPath);
  store.debugPinTempPathForTest("pinned");
  try {
    await assert.rejects(() => store.put("jobs", "J2", { state: "queued" }));
  } finally {
    await rmdir(blockedPath);
  }
  // This failure happened BEFORE the commit point: memory was rolled back,
  // so the store is healthy and the mutation can be retried immediately.
  await store.put("jobs", "J2", { state: "queued" });
  assert.equal(await store.count("jobs"), 2);
  const reopened = new FileStore({ dir });
  await reopened.load();
  assert.equal(await reopened.count("jobs"), 2);
});

test("a failed mutation runs exactly once; later queued mutations still run", async () => {
  const dir = await mkTempDir("queue");
  const store = new FileStore({ dir });
  await store.load();
  const paths = storePaths(dir);
  const { mkdir, rmdir } = await import("node:fs/promises");

  // Block the persist of BOTH seeded mutations: the mutations are enqueued
  // in order (A first, then B) and the pin covers the next TWO
  // acquisitions, so both A and B fail with STORE_IO while the directory
  // stays parked; M1 and M2 are both awaited BEFORE M3 is enqueued, so any
  // double-execution of a queued mutation shows up in the final list.
  const blockedPath = `${paths.tempPath}.pinned`;
  await mkdir(blockedPath);
  store.debugPinTempPathForTest("pinned");
  const m1 = store.put("jobs", "A", { n: 1 });
  const m2 = store.put("jobs", "B", { n: 2 });
  const m1Err = await m1.then(
    () => null,
    (err: unknown) => err,
  );
  const m2Err = await m2.then(
    () => null,
    (err: unknown) => err,
  );
  assert.ok(m1Err instanceof StoreError, `M1 must fail with a StoreError, got ${String(m1Err)}`);
  assert.ok(m2Err instanceof StoreError, `M2 must fail with a StoreError, got ${String(m2Err)}`);
  await rmdir(blockedPath);
  const m3 = store.put("jobs", "C", { n: 3 });
  await m3;

  // Both failed mutations were rolled back, so only the later successful
  // C is stored. A double-execution bug would re-run B or C through the
  // queue: C would still have the same id and data, but its VERSION would
  // be 2 after a duplicate execution — assert the version in memory AND
  // after reopening.
  assert.deepEqual(
    (await store.list("jobs")).map((r) => [r.id, r.data.n, r.version]),
    [["C", 3, 1]],
  );
  const reopened = new FileStore({ dir });
  await reopened.load();
  assert.deepEqual((await reopened.list("jobs")).map((r) => [r.id, r.version]), [["C", 1]]);
});

test("a degraded store refuses mutations until a successful load clears it", async () => {
  const dir = await mkTempDir("degraded2");
  const store = new FileStore({ dir });
  await store.load();
  await store.put("jobs", "J1", { state: "queued" });

  // Simulate the post-commit fsync failure state directly (a real fsync
  // failure is not injectable without mocking node:fs internals).
  (store as unknown as { degraded: boolean }).degraded = true;

  // While degraded: mutations refused with a typed IO error, reads work.
  await assert.rejects(
    () => store.put("jobs", "J2", { state: "queued" }),
    (err: unknown) => err instanceof StoreError && err.code === "STORE_IO",
  );
  assert.deepEqual((await store.getOrFail("jobs", "J1")).data, { state: "queued" });

  // A load on the SAME degraded instance clears the flag: the on-disk
  // document is authoritative again and this instance mutates immediately
  // (a fresh instance would pass trivially — it never had the flag).
  await store.load();
  await store.put("jobs", "J2", { state: "ok" });
  assert.equal(await store.count("jobs"), 2);
});

test("a stored array never aliases the input or the hand-out", async () => {
  const dir = await mkTempDir("alias");
  const store = new FileStore({ dir });
  await store.load();
  const tags = ["a"];
  await store.put("jobs", "J1", { tags });
  tags.push("mutated-after-put");
  const back = await store.getOrFail("jobs", "J1");
  assert.deepEqual(back.data, { tags: ["a"] }, "the stored array must not alias the input");
  const handedOut = (back.data as { tags: string[] }).tags;
  handedOut.push("mutated-after-get");
  const again = await store.getOrFail("jobs", "J1");
  assert.deepEqual(again.data, { tags: ["a"] }, "the stored array must not alias the hand-out");
});

test("resetStoreDir also clears a leftover lock directory", async () => {
  const dir = await mkTempDir("lockreset");
  const store = new FileStore({ dir });
  await store.load();
  const paths = storePaths(dir);
  await mkdir(paths.lockPath); // simulate a crashed holder
  await resetStoreDir(dir);
  await assert.rejects(() => stat(paths.lockPath), (err: unknown) =>
    (err as NodeJS.ErrnoException)?.code === "ENOENT");
  // The store works again immediately: no stale-lock wait.
  const fresh = new FileStore({ dir });
  await fresh.load();
  await fresh.put("jobs", "J1", { ok: true });
  assert.equal(await fresh.count("jobs"), 1);
});

test("resetStoreDir clears a crashed holder's lock WITH its owner token inside", async () => {
  const dir = await mkTempDir("lockreset2");
  const store = new FileStore({ dir });
  await store.load();
  const paths = storePaths(dir);
  // A crashed holder leaves a lock directory that still holds its owner
  // token: rmdir refuses a non-empty directory, so the reset must clear
  // the token first instead of failing (and leaving the live file and
  // backups ALREADY deleted from the earlier reset steps).
  const { writeFile: wf } = await import("node:fs/promises");
  await mkdir(paths.lockPath);
  await wf(join(paths.lockPath, "owner"), "12345:abc", "utf8");
  await resetStoreDir(dir);
  await assert.rejects(() => stat(paths.lockPath), (err: unknown) =>
    (err as NodeJS.ErrnoException)?.code === "ENOENT");
  const fresh = new FileStore({ dir });
  await fresh.load();
  await fresh.put("jobs", "J1", { ok: true });
  assert.equal(await fresh.count("jobs"), 1);
});

test("a version at the safe-integer ceiling cannot be incremented into an unloadable document", async () => {
  const dir = await mkTempDir("versionmax");
  const paths = storePaths(dir);
  const maxSafe = Number.MAX_SAFE_INTEGER;
  const raw = {
    schemaVersion: 2,
    collections: {
      ladders: {},
      rungs: {},
      wallets: {},
      outbox: {},
      jobs: { J1: { id: "J1", version: maxSafe, data: { state: "queued" } } },
      audit: {},
    },
  };
  const { writeFile: wf } = await import("node:fs/promises");
  await mkdir(dir, { recursive: true });
  await wf(paths.livePath, JSON.stringify(raw, null, 2), "utf8");
  const store = new FileStore({ dir });
  await store.load();
  assert.equal((await store.getOrFail("jobs", "J1")).version, maxSafe);

  // An increment would produce 2^53, which the loader rejects as a bad
  // version: the write must be refused INSTEAD of committed-then-unloadable
  // (a committed unsafe version would push the whole document into the
  // corrupt-file recovery path on the next load).
  await assert.rejects(() => store.put("jobs", "J1", { state: "next" }), (err: unknown) => {
    assert.ok(err instanceof StoreError);
    assert.equal((err as StoreError).code, "STORE_VALIDATION");
    return true;
  });
  await assert.rejects(() => store.update("jobs", "J1", (d) => ({ ...d, state: "next" })), StoreError);
  // The record is untouched and still loadable.
  assert.equal((await store.getOrFail("jobs", "J1")).version, maxSafe);
  const reopened = new FileStore({ dir });
  await reopened.load();
  assert.equal((await reopened.getOrFail("jobs", "J1")).version, maxSafe);
});

test("a stored payload the record contract rejects fails the load instead of being rewritten", async () => {
  const dir = await mkTempDir("badpayload");
  const paths = storePaths(dir);
  // JSON.parse turns 1e400 into Infinity; the store can never have written
  // that value (writes validate finiteness) and serializing it would
  // SILENTLY rewrite it to null on the next persist. The load must reject
  // it so recovery falls to an intact backup instead. The bytes are written
  // literally: going through JSON.stringify here would already collapse the
  // Infinity to null and the test would verify nothing.
  const rawText = `${JSON.stringify({
    schemaVersion: 2,
    collections: {
      ladders: {},
      rungs: {},
      wallets: {},
      outbox: {},
      jobs: { J1: { id: "J1", version: 1, data: { amount: "PLACEHOLDER" } } },
      audit: {},
    },
  }).replace('"PLACEHOLDER"', "1e400")}\n`;
  const { writeFile: wf } = await import("node:fs/promises");
  await mkdir(dir, { recursive: true });
  await wf(paths.livePath, rawText, "utf8");
  const store = new FileStore({ dir });
  await store.load();
  // STORE_INVARIANT is on the corruption-recovery path: no intact backup
  // exists here, so the store starts empty and the rejected bytes are
  // parked aside untouched for post-mortem.
  assert.equal(await store.count("jobs"), 0);
  const parked = await readFile(paths.corruptPath, "utf8");
  assert.ok(parked.includes("1e400"), "the rejected file is parked with its bytes intact");
});

test("a leftover temp file does not wedge the next persist", async () => {
  const dir = await mkTempDir("leftovertmp");
  const store = new FileStore({ dir });
  await store.load();
  await store.put("jobs", "J1", { state: "queued" });
  const paths = storePaths(dir);
  // A crashed writer can leave a temp file behind. The next persist must
  // clean it up and proceed, never commit the stale bytes.
  const { writeFile: wf } = await import("node:fs/promises");
  await wf(paths.tempPath, "half-written garbage", "utf8");
  await store.put("jobs", "J2", { state: "queued" });
  assert.equal(await store.count("jobs"), 2);
  const reopened = new FileStore({ dir });
  await reopened.load();
  assert.deepEqual((await reopened.getOrFail("jobs", "J2")).data, { state: "queued" });
});

test("a UTF-8 BOM-prefixed store file loads instead of being treated as corrupt", async () => {
  const dir = await mkTempDir("bom");
  const store = new FileStore({ dir });
  await store.load();
  await store.put("jobs", "J1", { state: "queued" });
  const paths = storePaths(dir);
  const good = await readFile(paths.livePath, "utf8");
  // A BOM-prefixed live file: an editor artifact, not corruption.
  await writeFileFull(paths.livePath, `\uFEFF${good}`);
  const reopened = new FileStore({ dir });
  await reopened.load();
  assert.deepEqual((await reopened.getOrFail("jobs", "J1")).data, { state: "queued" });
  assert.equal((await readFile(paths.corruptPath, "utf8").catch(() => "none")), "none",
    "a BOM is not corruption: nothing may be parked aside");
});

test("resetStoreDir clears a long corrupt-archive chain, not just a fixed prefix", async () => {
  const dir = await mkTempDir("longchain");
  const store = new FileStore({ dir });
  await store.load();
  const paths = storePaths(dir);
  // Simulate 40 archived corrupt generations.
  const { writeFile: wf } = await import("node:fs/promises");
  for (let i = 0; i < 40; i++) {
    const name = i === 0 ? paths.corruptPath : `${paths.corruptPath}.${i}`;
    await wf(name, `garbage-${i}`, "utf8");
  }
  await resetStoreDir(dir);
  const left = (await readdir(dir)).filter((f) => f.includes("corrupt"));
  assert.deepEqual(left, [], `no corrupt archive may survive a reset: ${left.join(", ")}`);
});

test("a missing live file with an intact backup refuses mutation until load() recovers", async () => {
  const dir = await mkTempDir("missinglive");
  const store = new FileStore({ dir });
  await store.load();
  await store.put("jobs", "J1", { state: "queued" });
  await store.put("jobs", "J2", { state: "queued" });
  const paths = storePaths(dir);
  const goodLive = await readFile(paths.livePath, "utf8");
  // Simulate the failed-restore state: live corrupt, recovery parked it,
  // and the restore write failed — leaving NO live file, but an intact .1.
  await writeFileTruncated(paths.livePath, goodLive);
  const loader = new FileStore({ dir });
  // Force the restore to fail: park a file where the restore's temp path
  // would be pinned... simplest deterministic way: pin a directory at the
  // attempt temp path for the load's restore write.
  await mkdir(`${paths.tempPath}.pinned`);
  loader.debugPinTempPathForTest("pinned", 1);
  try {
    await assert.rejects(() => loader.load(), StoreError);
  } finally {
    await rm(`${paths.tempPath}.pinned`, { recursive: true, force: true });
  }
  // State now: no live file (parked), intact .1 backup. A mutation on a
  // STALE instance must refuse instead of persisting an empty document
  // over the recoverable state.
  const stale = new FileStore({ dir });
  await stale.load();
  // Wait: load() here would succeed (it re-runs recovery). To hit the
  // reloadLocked() hole we need an instance whose doc is loaded but whose
  // live file disappears BEFORE the next mutation. Simulate exactly that:
  await rm(paths.livePath, { force: true });
  await assert.rejects(
    () => stale.put("jobs", "J3", { state: "new" }),
    (err: unknown) =>
      err instanceof StoreError &&
      err.code === "STORE_IO" &&
      /recoverable backup exists/.test(err.message),
  );
  // The recoverable state is untouched: .1 still holds the one record that
  // survived the failed restore (the newest generation), and load()
  // recovers it normally — one record, not an empty store.
  const backup = JSON.parse(await readFile(paths.backupPaths[0]!, "utf8"));
  assert.deepEqual(Object.keys(backup.collections.jobs).sort(), ["J1"], "the intact generation survives untouched");
  const recovered = new FileStore({ dir });
  await recovered.load();
  assert.equal(await recovered.count("jobs"), 1);
});

test("a malformed generations root fails the load WITHOUT backup substitution", async () => {
  const dir = await mkTempDir("badgenerations");
  const paths = storePaths(dir);
  const { writeFile: wf, mkdir: mk } = await import("node:fs/promises");
  await mk(dir, { recursive: true });
  for (const bad of [null, [], 3, "x"]) {
    const raw = {
      schemaVersion: 3,
      collections: {
        jobs: { J1: { id: "J1", version: 1, gen: 1, data: { n: 1 } } },
        ladders: {},
        rungs: {},
        wallets: {},
        outbox: {},
        audit: {},
      },
      generations: bad,
    };
    await wf(paths.livePath, JSON.stringify(raw), "utf8");
    const store = new FileStore({ dir });
    // HARD failure: the file parses, so "recovery" from an empty/older
    // backup would silently drop J1 and its generation history — exactly
    // what a malformed counter must never be traded for. The file stays
    // byte-for-byte on disk (no parking, no rewriting).
    await assert.rejects(
      () => store.load(),
      (err: unknown) =>
        err instanceof StoreError && err.code === "STORE_GENERATIONS_MALFORMED",
      `generations ${JSON.stringify(bad)} must be rejected`,
    );
    assert.equal(
      await readFile(paths.livePath, "utf8"),
      JSON.stringify(raw),
      "the rejected file stays untouched",
    );
    await resetStoreDir(dir);
  }
});

test("a malformed per-collection generations map fails the load WITHOUT backup substitution", async () => {
  // A null/array/number per-collection map is the same damage class as a
  // missing map and a malformed root: the generations structure is broken, so
  // recovery from an older backup would silently drop records and their
  // generation history. The load must fail closed with the file untouched,
  // even when an intact (but older) backup exists.
  const dir = await mkTempDir("badcolmap");
  const paths = storePaths(dir);
  const { writeFile: wf, mkdir: mk } = await import("node:fs/promises");
  await mk(dir, { recursive: true });
  // Seed two records, so backup .1 (one record) is an OLDER generation that
  // recovery would otherwise restore, silently dropping J2.
  const store = new FileStore({ dir });
  await store.load();
  await store.put("jobs", "J1", { n: 1 });
  await store.put("jobs", "J2", { n: 2 });
  // .1 now holds the one-record state. Corrupt the live file's per-collection
  // generations map in place: structure broken, but every record intact.
  const live = JSON.parse(await readFile(paths.livePath, "utf8"));
  for (const bad of [null, [], 3, "x"]) {
    const damaged = structuredClone(live);
    damaged.generations.jobs = bad;
    await wf(paths.livePath, JSON.stringify(damaged), "utf8");
    const loader = new FileStore({ dir });
    await assert.rejects(
      () => loader.load(),
      (err: unknown) =>
        err instanceof StoreError && err.code === "STORE_GENERATIONS_MALFORMED",
      `per-collection generations ${JSON.stringify(bad)} must be rejected`,
    );
    // The damaged live file is untouched: NO parking, NO backup substitution.
    assert.equal(
      await readFile(paths.livePath, "utf8"),
      JSON.stringify(damaged),
      "the rejected file stays untouched with no backup substitution",
    );
    assert.equal(
      await readFile(paths.corruptPath, "utf8").catch(() => "none"),
      "none",
      "a malformed map is not corruption: nothing is parked",
    );
    // The older backup survives too, for a later repair.
    const backup = JSON.parse(await readFile(paths.backupPaths[0]!, "utf8"));
    assert.deepEqual(Object.keys(backup.collections.jobs).sort(), ["J1"],
      "the older backup is untouched");
  }
});

test("a malformed per-collection generations counter fails the load WITHOUT backup substitution", async () => {
  // A counter value that is non-number, non-integer, or < 1 is structural
  // damage to the generations map: recovery from an older backup would
  // rewrite the affected id's generation history. Fail closed with the file
  // untouched, even when an older intact backup exists.
  const dir = await mkTempDir("badcounter");
  const paths = storePaths(dir);
  const { writeFile: wf, mkdir: mk } = await import("node:fs/promises");
  await mk(dir, { recursive: true });
  const store = new FileStore({ dir });
  await store.load();
  await store.put("jobs", "J1", { n: 1 });
  await store.put("jobs", "J2", { n: 2 });
  const live = JSON.parse(await readFile(paths.livePath, "utf8"));
  for (const bad of ["1", 0, -1, 1.5]) {
    const damaged = structuredClone(live);
    damaged.generations.jobs.J1 = bad;
    await wf(paths.livePath, JSON.stringify(damaged), "utf8");
    const loader = new FileStore({ dir });
    await assert.rejects(
      () => loader.load(),
      (err: unknown) =>
        err instanceof StoreError && err.code === "STORE_GENERATIONS_MALFORMED",
      `generation counter ${JSON.stringify(bad)} must be rejected`,
    );
    assert.equal(
      await readFile(paths.livePath, "utf8"),
      JSON.stringify(damaged),
      "the rejected file stays untouched with no backup substitution",
    );
    assert.equal(
      await readFile(paths.corruptPath, "utf8").catch(() => "none"),
      "none",
      "a bad counter is not corruption: nothing is parked",
    );
  }
});

test("a token object mutated after the call cannot change the version check", async () => {
  const dir = await mkTempDir("tokensnap");
  const store = new FileStore({ dir });
  await store.load();
  await store.put("jobs", "J1", { n: 1 });
  const token = { gen: 1, version: 1 };
  const done = store.put("jobs", "J1", { n: 2 }, token);
  token.version = 2; // would defeat the guard if read after the queue wait
  await done;
  assert.deepEqual((await store.getOrFail("jobs", "J1")).data, { n: 2 });
  assert.equal((await store.getOrFail("jobs", "J1")).version, 2);
});

test("an abandoned unstamped lock (crash between mkdir and the owner write) is reclaimed", async () => {
  const dir = await mkTempDir("unstampedlock");
  const store = new FileStore({ dir });
  await store.load();
  await store.put("jobs", "J1", { state: "queued" });
  const paths = storePaths(dir);
  // Simulate the crash window: a lock directory exists but holds NO owner
  // token (the holder died between mkdir and the stamp). Before the fix
  // every later load/mutation waited out the deadline and then timed out
  // forever — an unrecoverable wedge.
  await mkdir(paths.lockPath);
  const fresh = new FileStore({ dir });
  // A ctime cannot be backdated from userspace, so shrink the stale
  // threshold for this acquire cycle instead of sleeping 10 seconds — and
  // give the parked lock a moment to actually AGE past the threshold.
  fresh.debugStaleLockMsForTest(30);
  await new Promise((resolve) => setTimeout(resolve, 50));
  await fresh.load();
  await fresh.put("jobs", "J2", { state: "queued" });
  assert.equal(await fresh.count("jobs"), 2);
  const reopened = new FileStore({ dir });
  await reopened.load();
  assert.equal(await reopened.count("jobs"), 2);
});
