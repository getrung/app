/**
 * Ports for the Rung API's side effects.
 *
 * The API owns ONLY the interfaces here (per the lane-6 brief); real
 * implementations (a persistent store, a real auth backend, a notifier, a
 * job runner) are wired in by the host via `startServer` options. Every port
 * ships with an in-memory default inside apps/api so the server runs
 * standalone with zero dependencies.
 *
 * All port methods are async so a real implementation (database, queue) can
 * be swapped in without changing call sites.
 */

/** A store record for one rung: its term plus the runtime lifecycle state. */
export interface StoredRung {
  readonly index: number;
  readonly term: {
    index: number;
    payer: string;
    payee: string;
    expiryHeight: number;
    maxFeeMicroNoid: number;
    amountMicroNoid: number;
  };
  /** "funded" | "closed-by-owner" | "closed-by-heir" (mirrors core state). */
  status: "funded" | "closed-by-owner" | "closed-by-heir";
  /** Height at which the rung was closed; undefined while funded. */
  closedAtHeight?: number;
}

/** Input for creating a stored ladder (already core-validated). */
export interface NewLadder {
  id: string;
  owner: string;
  heir: string;
  createdAtMs: number;
  params: {
    owner: string;
    heir: string;
    startHeight: number;
    rungCount: number;
    silenceBlocks: number;
    periodBlocks: number;
    totalAmountMicroNoid: number;
    maxFeeMicroNoid: number;
  };
  /** One per rung, ordered by index, all starting as "funded". */
  rungs: StoredRung[];
}

/** A stored ladder as the store returns it (read-only snapshot). */
export interface StoredLadder {
  readonly id: string;
  readonly owner: string;
  readonly heir: string;
  readonly createdAtMs: number;
  readonly params: NewLadder["params"];
  readonly rungs: readonly StoredRung[];
}

/** Patch applied to one stored rung when a close is recorded. */
export interface RungClosePatch {
  status: "closed-by-owner" | "closed-by-heir";
  closedAtHeight: number;
}

/**
 * Thrown by store implementations on failed lookups / conflicts so the API
 * can map them to typed error codes without knowing storage internals.
 */
export class StoreError extends Error {
  readonly code: "NOT_FOUND" | "CONFLICT";
  constructor(code: "NOT_FOUND" | "CONFLICT", message: string) {
    super(message);
    this.name = "StoreError";
    this.code = code;
  }
}

/** Port: durable(ish) ladder storage. */
export interface LadderStore {
  /** Persist a new ladder; the id is supplied by the caller. */
  create(input: NewLadder): Promise<StoredLadder>;
  /** Fetch one ladder by id, or undefined when absent. */
  get(id: string): Promise<StoredLadder | undefined>;
  /** List all ladders (any order; the API sorts). */
  list(): Promise<readonly StoredLadder[]>;
  /** Record a close on one rung; throws StoreError on lookup/conflict. */
  closeRung(id: string, index: number, patch: RungClosePatch): Promise<StoredLadder>;
  /** Readiness probe; resolves when the store is usable, rejects otherwise. */
  healthCheck(): Promise<void>;
}

/** Authenticated caller identity handed to handlers. */
export interface Principal {
  /** Stable caller id (e.g. key label from the auth backend). */
  id: string;
}

/** Port: request authentication. Implementations MUST fail closed. */
export interface Authenticator {
  /**
   * Return the principal for this request, or undefined when unauthenticated.
   * Throwing is allowed and is treated as "deny" (fail closed), never as
   * "allow".
   */
  authenticate(headers: Record<string, string | string[] | undefined>): Promise<Principal | undefined>;
}

/** One emitted notification (in-memory default keeps a bounded ring). */
export interface NotifyEvent {
  kind:
    | "ladder.created"
    | "checkin.recorded"
    | "rung.closed"
    | "rung.lost-detected";
  atMs: number;
  ladderId?: string;
  detail?: Record<string, string | number>;
}

/** Port: outbound notification sink. */
export interface Notifier {
  notify(event: NotifyEvent): Promise<void>;
}

/** A job enqueued for later execution by a real worker. */
export interface ScheduledJob {
  id: string;
  /** Kind tag for the real worker (e.g. "checkin-reminder"). */
  kind: string;
  /** Earliest time the job should run, epoch ms. */
  runAtMs: number;
  ladderId?: string;
  payload?: Record<string, string | number>;
}

/** Port: durable job queue (the API only enqueues; a worker executes). */
export interface JobQueue {
  schedule(job: ScheduledJob): Promise<void>;
  /** Cancel a pending job by id; resolves false when it was not pending. */
  cancel(id: string): Promise<boolean>;
  /** Pending jobs (for readiness introspection / tests). */
  pending(): Promise<readonly ScheduledJob[]>;
}

/**
 * Proof that a check-in authorization signature is valid, verified over the
 * exact check-in fields the server is about to act on.
 *
 * Port: check-in signature verification. Implementations MUST fail closed:
 * any thrown error denies the check-in, and a missing/absent signature when
 * the port is configured must be a denial too (apps/api's handler treats an
 * absent `mldsa` body field as a denial whenever this port is configured).
 *
 * Unconfigured (undefined in LadderDeps) means the layer is disabled and the
 * check-in flow behaves exactly as before — a deployment decision, never a
 * runtime fallback.
 */
export interface CheckinSignatureVerifier {
  /**
   * Verify the signature for one check-in. Throws (or rejects) on any
   * failure (missing key id, unregistered key, invalid signature); resolves
   * normally on success. `actor`/`index`/`height`/`ladderId` are the
   * already-validated body fields, so the verified payload is exactly the
   * acted-on state. Asynchronous implementations are supported: the caller
   * awaits this call, so a rejected promise denies the check-in.
   */
  verify(input: {
    ladderId: string;
    index: number;
    actor: "owner" | "heir";
    height: number;
    keyId: string;
    signatureBase64: string;
  }): void | Promise<void>;
}
