/**
 * Outbox dispatcher hook.
 *
 * Job handlers write events into the store's outbox; a separate dispatcher
 * drains it and hands each event to the injected `deliver` hook. The pattern
 * gives at-least-once emission with per-event dedupe keys: delivery failures
 * leave the row undispatched so a later pass retries IN ORDER, and a
 * delivered row is marked with the tick it was dispatched at. Because the
 * dispatch mark is written AFTER the (possibly non-atomic) deliver hook ran,
 * the hook must tolerate a redelivery — downstream consumers should
 * deduplicate on the row's stable `dedupeKey`.
 *
 * Ordering: the batch stops at the first failure. Out-of-order delivery of
 * "rung expired" before "check-in reminder" would be worse than a delayed
 * retry, so the dispatcher never skips ahead.
 */
import { JobsError } from "./errors.ts";
import { requireTick } from "./clock.ts";
import type { JobStore, OutboxRecord } from "./store.ts";

/** A delivery hook: send one outbox event somewhere (webhook, queue, log). */
export type OutboxDeliver = (record: OutboxRecord) => Promise<void> | void;

/** Result of one dispatch pass. */
export interface OutboxDispatchResult {
  /** Events delivered and marked dispatched, in order. */
  readonly dispatched: number;
  /** Events whose deliver hook threw (batch stopped there). */
  readonly failed: number;
  /** Rows still undispatched after this pass. */
  readonly remaining: number;
  /** First-line error of the failure that stopped the batch, if any. */
  readonly lastError: string | undefined;
}

/** Options for {@link dispatchOutbox}. */
export interface DispatchOptions {
  /** Maximum events per pass; default 64. */
  readonly maxBatch?: number;
  /** Tick recorded on dispatched rows; pass the current clock tick. */
  readonly nowTick: number;
  /**
   * Deliver only rows tagged with this owner (e.g. the ladder id). Rows
   * tagged for someone else stay pending for their own dispatcher.
   */
  readonly owner?: string;
}

/**
 * Drain up to `maxBatch` undispatched outbox rows in insertion order,
 * delivering each to `deliver` and marking it dispatched on success.
 * On the first failure the pass stops (ordering is preserved); the failed
 * row stays undispatched for the next pass.
 */
export async function dispatchOutbox(
  store: JobStore,
  deliver: OutboxDeliver,
  options: DispatchOptions,
): Promise<OutboxDispatchResult> {
  if (typeof deliver !== "function") {
    throw new JobsError("INVALID_STATE", "deliver must be a function");
  }
  const nowTick = requireTick(options?.nowTick, "nowTick");
  const maxBatch =
    options.maxBatch === undefined ? 64 : requireTick(options.maxBatch, "maxBatch");
  if (maxBatch < 1) {
    throw new JobsError("INVALID_STATE", "maxBatch must be at least 1");
  }
  let owner: string | undefined;
  if (options.owner !== undefined) {
    if (typeof options.owner !== "string" || options.owner.length === 0) {
      throw new JobsError("INVALID_STATE", "owner must be a non-empty string");
    }
    owner = options.owner;
  }
  const batch = store.listUndispatchedOutbox(maxBatch, owner);
  let dispatched = 0;
  let failed = 0;
  let lastError: string | undefined;
  for (const record of batch) {
    try {
      await deliver(record);
    } catch (err) {
      // Conversion must never throw: a thrown null-prototype object has no
      // valueOf/Symbol.toPrimitive (String() raises TypeError), and
      // Error.message can be a non-string — both inside the guarded block.
      let text: string;
      try {
        text = String(err instanceof Error ? err.message : err);
      } catch {
        text = "deliver hook threw an unprintable value";
      }
      const newline = text.indexOf("\n");
      lastError = newline === -1 ? text : text.slice(0, newline);
      failed += 1;
      break;
    }
    store.markDispatched(record.outboxId, nowTick);
    dispatched += 1;
  }
  // The remaining count must respect the same scoping as the pass: a filtered
  // dispatcher reports ITS OWN backlog, not other producers' rows.
  const remaining = store.countUndispatchedOutbox(owner);
  return { dispatched, failed, remaining, lastError };
}
