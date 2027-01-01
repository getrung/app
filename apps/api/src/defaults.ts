/**
 * Default port implementations and environment-driven store selection.
 *
 * The notifier and job queue defaults are process-local and lossy by design:
 * they exist so the server runs standalone and tests can observe what was
 * emitted/enqueued. A real deployment injects implementations backed by an
 * actual sink/queue. The LADDER store, by contrast, is resolved from the
 * environment (see {@link resolveLadderStoreFromEnv}): real deployments get
 * the durable file-backed store, dev/test processes get in-memory only when
 * it is explicit (or they are running under the node:test runner).
 */
import type { JobQueue, LadderStore, NotifyEvent, Notifier, ScheduledJob } from "./ports.ts";
import { InMemoryLadderStore, openPersistentLadderStore } from "./store.ts";

/** Ring-buffer notifier: keeps the most recent `capacity` events. */
export class InMemoryNotifier implements Notifier {
  readonly events: NotifyEvent[] = [];
  private readonly capacity: number;

  constructor(capacity = 1_000) {
    if (!Number.isSafeInteger(capacity) || capacity <= 0) {
      throw new Error("notifier capacity must be a positive integer");
    }
    this.capacity = capacity;
  }

  async notify(event: NotifyEvent): Promise<void> {
    this.events.push(event);
    if (this.events.length > this.capacity) {
      this.events.shift();
    }
  }
}

/** Bounded in-memory job queue: schedule/cancel/list, no execution. */
export class InMemoryJobQueue implements JobQueue {
  private readonly jobs = new Map<string, ScheduledJob>();
  private readonly capacity: number;

  constructor(capacity = 10_000) {
    if (!Number.isSafeInteger(capacity) || capacity <= 0) {
      throw new Error("job queue capacity must be a positive integer");
    }
    this.capacity = capacity;
  }

  async schedule(job: ScheduledJob): Promise<void> {
    if (this.jobs.has(job.id)) {
      throw new Error(`job id already scheduled: ${job.id}`);
    }
    if (this.jobs.size >= this.capacity) {
      throw new Error("job queue is full");
    }
    this.jobs.set(job.id, { ...job, payload: job.payload ? { ...job.payload } : undefined });
  }

  async cancel(id: string): Promise<boolean> {
    return this.jobs.delete(id);
  }

  async pending(): Promise<readonly ScheduledJob[]> {
    return [...this.jobs.values()].sort((a, b) => a.runAtMs - b.runAtMs);
  }
}

// ---------------------------------------------------------------------------
// Store selection from the environment
// ---------------------------------------------------------------------------

/** Environment variable holding the persistent ladder-store directory. */
export const STORE_DIR_ENV = "RUNG_STORE_DIR";

/**
 * Environment variable forcing a backend. Values:
 *  - unset/blank: backend follows {@link STORE_DIR_ENV};
 *  - "memory": the process-local in-memory store regardless of
 *    {@link STORE_DIR_ENV} — the explicit dev/test escape hatch;
 *  - "file": the persistent store; requires {@link STORE_DIR_ENV};
 *  - anything else: startup fails (a typo must never silently downgrade
 *    durability).
 */
export const STORE_BACKEND_ENV = "RUNG_STORE_BACKEND";

/** The two backends {@link resolveLadderStoreFromEnv} can produce. */
export type LadderStoreKind = "persistent" | "memory";

/** The store chosen from an environment, plus the facts needed to log it. */
export interface ResolvedLadderStore {
  readonly store: LadderStore;
  readonly kind: LadderStoreKind;
  /** Store directory; undefined for the in-memory backend. */
  readonly dir?: string;
}

/**
 * True when the process runs under the node:test runner (the runner marks
 * its children with NODE_TEST_CONTEXT; no deployed process has it set).
 * Under the runner, an absent {@link STORE_DIR_ENV} legitimately means
 * "hermetic in-memory store": every repository test relies on it. See the
 * same ambient-state rule in apps/api/src/auth.ts for the auth posture.
 */
function isTestProcess(env: NodeJS.ProcessEnv): boolean {
  const testContext = env.NODE_TEST_CONTEXT;
  return typeof testContext === "string" && testContext.length > 0;
}

/**
 * Resolve the ladder store for this process from the environment.
 *
 *  - {@link STORE_DIR_ENV} set -> a {@link PersistentLadderStore} opened at
 *    that directory. Opening FAILS CLOSED: a corrupt store that no intact
 *    backup can recover (or any other load failure) rejects, so a process
 *    that would otherwise serve an empty ladder set never starts.
 *  - {@link STORE_BACKEND_ENV}=memory -> in-memory regardless of the dir
 *    (explicit dev/test choice; data dies with the process).
 *  - both unset -> in-memory under the node:test runner only; any other
 *    process REFUSES (throws), because silently running non-durable in a
 *    real deployment is the exact failure this wiring exists to prevent.
 *
 * The thrown/propagated errors carry the env names so an operator can act
 * without reading source.
 */
export async function resolveLadderStoreFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ResolvedLadderStore> {
  const rawBackend = env[STORE_BACKEND_ENV];
  const backend = typeof rawBackend === "string" ? rawBackend.trim().toLowerCase() : "";
  if (backend !== "" && backend !== "memory" && backend !== "file") {
    throw new Error(
      `${STORE_BACKEND_ENV} must be "memory" or "file" (or unset), ` +
        `got ${JSON.stringify(rawBackend).slice(0, 34)}`,
    );
  }
  if (backend === "memory") {
    return { kind: "memory", store: new InMemoryLadderStore() };
  }
  const rawDir = env[STORE_DIR_ENV];
  const dir = typeof rawDir === "string" ? rawDir.trim() : "";
  if (dir !== "") {
    try {
      const store = await openPersistentLadderStore(dir);
      return { kind: "persistent", dir, store };
    } catch (err) {
      throw new Error(
        `failed to open the persistent ladder store (${STORE_DIR_ENV}=${dir}): ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (backend === "file") {
    throw new Error(`${STORE_BACKEND_ENV}=file requires a non-empty ${STORE_DIR_ENV}`);
  }
  if (isTestProcess(env)) {
    return { kind: "memory", store: new InMemoryLadderStore() };
  }
  throw new Error(
    `${STORE_DIR_ENV} is not set and the process is not a test run: refusing to serve ` +
      "ladders from non-durable in-memory storage. Set " +
      `${STORE_DIR_ENV} to a directory for persistence, or set ` +
      `${STORE_BACKEND_ENV}=memory explicitly for a dev/test process.`,
  );
}
