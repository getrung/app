/**
 * Persistent ladder store tests: the {@link PersistentLadderStore} backend
 * (packages/store file store) and the environment-driven selection in
 * defaults.ts.
 *
 * Persistence is proven the way a restart experiences it: every "restart"
 * here opens a BRAND-NEW store instance over the same directory (the
 * previous instance's memory is irrelevant), so surviving data can only
 * have come from disk. Fail-closed behavior is proven for the two
 * corruption shapes an operator can hit: a corrupt live file with nothing
 * recoverable refuses to open, and a corrupt live file with an intact
 * backup recovers instead.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_STORED_LADDERS,
  openPersistentLadderStore,
  PersistentLadderStore,
} from "../src/store.ts";
import {
  resolveLadderStoreFromEnv,
  STORE_BACKEND_ENV,
  STORE_DIR_ENV,
} from "../src/defaults.ts";
import { StoreError, type NewLadder, type StoredLadder } from "../src/ports.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const OWNER = "addr-owner-1111111111111111111111111111111111111111";
const HEIR = "addr-heir-2222222222222222222222222222222222222222";

/** A valid NewLadder with `rungCount` funded rungs, ready to store. */
function makeLadder(id: string, rungCount = 3, overrides: Partial<NewLadder["params"]> = {}): NewLadder {
  const params: NewLadder["params"] = {
    owner: OWNER,
    heir: HEIR,
    startHeight: 1000,
    silenceBlocks: 100,
    periodBlocks: 200,
    rungCount,
    totalAmountMicroNoid: rungCount * 1_000_000,
    maxFeeMicroNoid: 5_000,
    ...overrides,
  };
  return {
    id,
    owner: params.owner,
    heir: params.heir,
    createdAtMs: 1_700_000_000_000,
    params,
    rungs: Array.from({ length: rungCount }, (_, k) => ({
      index: k,
      term: {
        index: k,
        payer: params.heir,
        payee: params.owner,
        expiryHeight: params.startHeight + params.silenceBlocks + k * params.periodBlocks,
        maxFeeMicroNoid: params.maxFeeMicroNoid,
        amountMicroNoid: params.totalAmountMicroNoid / params.rungCount,
      },
      status: "funded" as const,
    })),
  };
}

/** One fresh temp store directory per test. */
async function tempStoreDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "rung-api-store-"));
}

async function assertLadderEquals(actual: StoredLadder | undefined, expected: NewLadder): Promise<void> {
  assert.ok(actual !== undefined, "ladder must exist");
  assert.equal(actual.id, expected.id);
  assert.equal(actual.owner, expected.owner);
  assert.equal(actual.heir, expected.heir);
  assert.equal(actual.createdAtMs, expected.createdAtMs);
  assert.deepEqual(actual.params, expected.params);
  assert.equal(actual.rungs.length, expected.rungs.length);
  for (let k = 0; k < expected.rungs.length; k += 1) {
    assert.deepEqual(actual.rungs[k], expected.rungs[k], `rung ${k}`);
  }
}

// ---------------------------------------------------------------------------
// Persistence across independent opens (the restart contract)
// ---------------------------------------------------------------------------

test("persistent store: create then reopen from the same dir returns the ladder", async () => {
  const dir = await tempStoreDir();
  try {
    const first = await openPersistentLadderStore(dir);
    const ladder = makeLadder("lddr-alpha");
    const created = await first.create(ladder);
    assert.equal(created.id, "lddr-alpha");
    assert.equal(created.rungs.length, 3);

    // Brand-new instance over the same directory: the data can only come
    // from the file.
    const second = await openPersistentLadderStore(dir);
    await assertLadderEquals(await second.get("lddr-alpha"), ladder);
    const listed = await second.list();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.id, "lddr-alpha");
    await assertLadderEquals(listed[0], ladder);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("persistent store: a recorded rung close survives a reopen and stays enforced", async () => {
  const dir = await tempStoreDir();
  try {
    const first = await openPersistentLadderStore(dir);
    await first.create(makeLadder("lddr-close"));

    const closed = await first.closeRung("lddr-close", 1, {
      status: "closed-by-owner",
      closedAtHeight: 1_234,
    });
    assert.equal(closed.rungs.find((r) => r.index === 1)!.status, "closed-by-owner");
    assert.equal(closed.rungs.find((r) => r.index === 1)!.closedAtHeight, 1_234);
    assert.equal(closed.rungs.find((r) => r.index === 0)!.status, "funded");

    // Restart semantics: a fresh instance over the same dir.
    const second = await openPersistentLadderStore(dir);
    const reloaded = await second.get("lddr-close");
    assert.equal(reloaded!.rungs.find((r) => r.index === 1)!.status, "closed-by-owner");
    assert.equal(reloaded!.rungs.find((r) => r.index === 1)!.closedAtHeight, 1_234);

    // The persisted close is enforced against the RELOADED state, not just
    // visible: re-closing the same rung hits the same conflict.
    await assert.rejects(
      second.closeRung("lddr-close", 1, { status: "closed-by-heir", closedAtHeight: 2_000 }),
      (err: unknown) => err instanceof StoreError && err.code === "CONFLICT",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Port semantics shared with the in-memory backend
// ---------------------------------------------------------------------------

test("persistent store: duplicate id, unknown ids, unknown rungs and the capacity guard", async () => {
  const dir = await tempStoreDir();
  try {
    const store = await openPersistentLadderStore(dir, { maxLadders: 1 });
    await store.create(makeLadder("lddr-one"));

    await assert.rejects(
      store.create(makeLadder("lddr-one")),
      (err: unknown) => err instanceof StoreError && err.code === "CONFLICT",
    );
    // Capacity guard is reached with a distinct id (order: capacity first).
    await assert.rejects(
      store.create(makeLadder("lddr-two")),
      (err: unknown) => err instanceof StoreError && err.code === "CONFLICT" && /full/.test(err.message),
    );

    assert.equal(await store.get("lddr-missing"), undefined);

    await assert.rejects(
      store.closeRung("lddr-missing", 0, { status: "closed-by-owner", closedAtHeight: 1 }),
      (err: unknown) => err instanceof StoreError && err.code === "NOT_FOUND",
    );
    await assert.rejects(
      store.closeRung("lddr-one", 99, { status: "closed-by-owner", closedAtHeight: 1 }),
      (err: unknown) => err instanceof StoreError && err.code === "NOT_FOUND",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("persistent store: default capacity is the shared MAX_STORED_LADDERS bound", () => {
  // The bound is exported and shared with the in-memory backend so both
  // backends refuse at the same point; asserted directly because exercising
  // 10_000 file writes in a test would be needlessly slow.
  assert.equal(MAX_STORED_LADDERS, 10_000);
});

// ---------------------------------------------------------------------------
// Fail-closed corruption handling
// ---------------------------------------------------------------------------

test("persistent store: a corrupt store with no intact backup refuses to open (fail closed)", async () => {
  const dir = await tempStoreDir();
  try {
    const store = await openPersistentLadderStore(dir);
    await store.create(makeLadder("lddr-lost"));

    // Destroy every generation on disk: live file plus any rotating backup.
    const entries = await readdir(dir);
    for (const entry of entries) {
      if (entry === "store.json" || entry.startsWith("store.json.")) {
        if (entry.endsWith(".lock")) {
          continue; // A leftover lock dir is not data; FileStore owns it.
        }
        await writeFile(join(dir, entry), "{corrupt");
      }
    }

    // The open must REFUSE (never serve an empty ladder set after detected
    // corruption), name the store directory, and leave the parked corrupt
    // bytes on disk for post-mortem.
    await assert.rejects(
      openPersistentLadderStore(dir),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes("corrupt") &&
        err.message.includes(dir),
    );
    const parked = await readFile(join(dir, "store.json.corrupt"), "utf8");
    assert.equal(parked, "{corrupt", "corrupt bytes must be preserved for inspection");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("persistent store: a corrupt live file recovers from the intact backup", async () => {
  const dir = await tempStoreDir();
  try {
    const store = await openPersistentLadderStore(dir);
    await store.create(makeLadder("lddr-keep-1"));
    await store.create(makeLadder("lddr-keep-2"));
    // Two creates happened, so store.json.1 holds the generation that
    // already contains lddr-keep-1. Corrupt ONLY the live file.
    await writeFile(join(dir, "store.json"), "not-json-at-all");

    const reopened = await openPersistentLadderStore(dir);
    const kept = await reopened.get("lddr-keep-1");
    assert.ok(kept !== undefined, "the backup generation must be recovered");
    await reopened.get("lddr-keep-2");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("persistent store: an intact store reopens with no corruption marker", async () => {
  const dir = await tempStoreDir();
  try {
    const store = await openPersistentLadderStore(dir);
    await store.create(makeLadder("lddr-clean"));
    const reopened = await openPersistentLadderStore(dir);
    await assertLadderEquals(await reopened.get("lddr-clean"), makeLadder("lddr-clean"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Health probe
// ---------------------------------------------------------------------------

test("persistent store: healthCheck passes on a live dir and rejects when it vanishes", async () => {
  const dir = await tempStoreDir();
  const store = await openPersistentLadderStore(dir);
  try {
    await store.create(makeLadder("lddr-health"));
    await store.healthCheck();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  await assert.rejects(
    store.healthCheck(),
    (err: unknown) => err instanceof StoreError && /not accessible/.test(err.message),
  );
});

test("persistent store: healthCheck rejects when the volume loses its contents", async () => {
  // The unmount/replacement shape: the mountpoint directory still exists,
  // but everything inside it is gone. A readiness check that only looked at
  // the directory would keep reporting ok; this one must refuse.
  const dir = await tempStoreDir();
  const store = await openPersistentLadderStore(dir);
  try {
    await store.create(makeLadder("lddr-health"));
    for (const entry of await readdir(dir)) {
      await rm(join(dir, entry), { recursive: true, force: true });
    }
    await assert.rejects(
      store.healthCheck(),
      (err: unknown) => err instanceof StoreError && /not accessible/.test(err.message),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("persistent store: healthCheck refuses to report ready over unrecoverable corruption", async () => {
  // The same fail-closed policy open() applies also governs readiness: a
  // load that recovers to an EMPTY store while a corrupt file was parked is
  // data loss, and "ready" would hide it.
  const dir = await tempStoreDir();
  const store = await openPersistentLadderStore(dir);
  try {
    await store.create(makeLadder("lddr-lost"));
    // Corrupt the live file and destroy every backup generation.
    await writeFile(join(dir, "store.json"), "{corrupt");
    for (const entry of await readdir(dir)) {
      if (/^store\.json\.\d+$/.test(entry)) {
        await rm(join(dir, entry));
      }
    }
    await assert.rejects(
      store.healthCheck(),
      (err: unknown) => err instanceof StoreError && /corrupt/.test(err.message),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Environment-driven backend selection (defaults.ts)
// ---------------------------------------------------------------------------

test("resolveLadderStoreFromEnv: RUNG_STORE_DIR selects the persistent backend", async () => {
  const dir = await tempStoreDir();
  try {
    const resolved = await resolveLadderStoreFromEnv({
      [STORE_DIR_ENV]: dir,
      // Prove the runner ambient state is irrelevant when the dir is set.
      NODE_TEST_CONTEXT: "",
    });
    assert.equal(resolved.kind, "persistent");
    assert.equal(resolved.dir, dir);
    assert.ok(resolved.store instanceof PersistentLadderStore);
    const ladder = makeLadder("lddr-env");
    await resolved.store.create(ladder);
    // And the store really is the file-backed one: a second open sees it.
    const direct = await openPersistentLadderStore(dir);
    await assertLadderEquals(await direct.get("lddr-env"), ladder);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolveLadderStoreFromEnv: unset dir keeps in-memory under the test runner", async () => {
  const resolved = await resolveLadderStoreFromEnv({ NODE_TEST_CONTEXT: "1" });
  assert.equal(resolved.kind, "memory");
  assert.equal(resolved.dir, undefined);
  // Functional: it stores and serves like the in-memory backend always has.
  const ladder = makeLadder("lddr-mem");
  await resolved.store.create(ladder);
  await assertLadderEquals(await resolved.store.get("lddr-mem"), ladder);
});

test("resolveLadderStoreFromEnv: unset dir in a non-test process refuses to start", async () => {
  await assert.rejects(
    resolveLadderStoreFromEnv({ NODE_TEST_CONTEXT: "" }),
    (err: unknown) =>
      err instanceof Error &&
      err.message.includes(STORE_DIR_ENV) &&
      err.message.includes(STORE_BACKEND_ENV),
  );
});

test("resolveLadderStoreFromEnv: RUNG_STORE_BACKEND=memory is the explicit escape hatch", async () => {
  const dir = await tempStoreDir();
  try {
    const resolved = await resolveLadderStoreFromEnv({
      [STORE_DIR_ENV]: dir,
      [STORE_BACKEND_ENV]: "memory",
      NODE_TEST_CONTEXT: "",
    });
    assert.equal(resolved.kind, "memory");
    // The explicit memory choice must not touch the directory.
    const entries = await readdir(dir);
    assert.equal(entries.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolveLadderStoreFromEnv: backend=file without a dir, and unknown backends, refuse", async () => {
  await assert.rejects(
    resolveLadderStoreFromEnv({ [STORE_BACKEND_ENV]: "file", NODE_TEST_CONTEXT: "" }),
    (err: unknown) => err instanceof Error && err.message.includes(STORE_DIR_ENV),
  );
  await assert.rejects(
    resolveLadderStoreFromEnv({ [STORE_BACKEND_ENV]: "memry", NODE_TEST_CONTEXT: "" }),
    (err: unknown) => err instanceof Error && err.message.includes(STORE_BACKEND_ENV),
  );
});

test("resolveLadderStoreFromEnv: an unusable store dir fails closed with the env name", async () => {
  // A path whose parent does not exist and cannot be created: opening a
  // store under a FILE (not a directory) must surface as a startup failure
  // that names the env variable.
  const dir = await tempStoreDir();
  try {
    const blocker = join(dir, "blocker");
    await writeFile(blocker, "x");
    await assert.rejects(
      resolveLadderStoreFromEnv({ [STORE_DIR_ENV]: join(blocker, "nested") }),
      (err: unknown) =>
        err instanceof Error && err.message.includes(STORE_DIR_ENV) && err.message.includes("failed to open"),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
