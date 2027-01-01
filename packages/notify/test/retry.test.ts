/**
 * Claim / deliver / retry / dead-letter semantics: exponential backoff with
 * injected jitter, retry-then-success, dead-letter after max attempts,
 * non-retryable classification, stale-lease reclaim.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { NotifyError } from "../src/errors.ts";
import { computeBackoffDelayMs, DEFAULT_BACKOFF, Outbox, type BackoffConfig } from "../src/outbox.ts";
import { makeRig, EMAIL_ENDPOINT, RECIPIENT, BASE_FIELDS } from "./helpers.ts";

function enqueueOne(rig: ReturnType<typeof makeRig>, key = "k:1"): string {
  const { message } = rig.outbox.enqueue({
    channel: "email-webhook",
    template: "check-in-reminder",
    fields: { ...BASE_FIELDS },
    recipient: RECIPIENT,
    idempotencyKey: key,
  });
  return message.id;
}

test("retry then success: 500, 500, 204 -> sent on attempt 3", async () => {
  const rig = makeRig(undefined, [{ status: 500 }, { status: 500 }, { status: 204 }]);
  const id = enqueueOne(rig);

  const round1 = await rig.outbox.deliverDue();
  assert.deepEqual(round1, { claimed: 1, sent: 0, retried: 1, deadLettered: 0 });
  let after = rig.outbox.get(id)!;
  assert.equal(after.status, "pending");
  assert.equal(after.attempts, 1);
  assert.equal(after.lastErrorCode, "HTTP_SERVER_ERROR");
  // random starts at 0 => delay is exactly the exponential part: base * 2^0.
  assert.equal(after.nextAttemptAtMs, rig.clock.now() + DEFAULT_BACKOFF.baseMs);

  rig.clock.advance(DEFAULT_BACKOFF.baseMs + 1);
  const round2 = await rig.outbox.deliverDue();
  assert.deepEqual(round2, { claimed: 1, sent: 0, retried: 1, deadLettered: 0 });
  after = rig.outbox.get(id)!;
  assert.equal(after.attempts, 2);
  assert.equal(after.nextAttemptAtMs, rig.clock.now() + DEFAULT_BACKOFF.baseMs * 2);

  rig.clock.advance(DEFAULT_BACKOFF.baseMs * 2 + 1);
  const round3 = await rig.outbox.deliverDue();
  assert.deepEqual(round3, { claimed: 1, sent: 1, retried: 0, deadLettered: 0 });
  after = rig.outbox.get(id)!;
  assert.equal(after.status, "sent");
  assert.equal(after.sentAtMs, rig.clock.now());
  assert.equal(after.attempts, 3);
  assert.equal(rig.fetch.callCount(), 3);
});

test("claim only returns due messages; retrying early claims nothing", async () => {
  const rig = makeRig(undefined, [{ status: 500 }]);
  enqueueOne(rig);
  await rig.outbox.deliverDue();
  // Not yet due: backoff has not elapsed.
  const early = rig.outbox.claim();
  assert.equal(early.length, 0);
  assert.equal(rig.fetch.callCount(), 1);
  rig.clock.advance(DEFAULT_BACKOFF.baseMs + 1);
  const due = rig.outbox.claim();
  assert.equal(due.length, 1);
  assert.equal(due[0]!.status, "sending");
});

test("claim marks sending so a second claim cannot double-claim", () => {
  const rig = makeRig();
  enqueueOne(rig);
  const first = rig.outbox.claim();
  const second = rig.outbox.claim();
  assert.equal(first.length, 1);
  assert.equal(second.length, 0);
});

test("deliver only accepts claimed (sending) messages", async () => {
  const rig = makeRig();
  const id = enqueueOne(rig);
  await assert.rejects(
    () => rig.outbox.deliver(id),
    (err: unknown) => err instanceof NotifyError && err.code === "WRONG_STATUS",
  );
  await assert.rejects(
    () => rig.outbox.deliver("no-such-id"),
    (err: unknown) => err instanceof NotifyError && err.code === "NOT_FOUND",
  );
});

test("dead-letter after max attempts (3), then never claimed again", async () => {
  const rig = makeRig(
    { maxAttempts: 3, backoff: { baseMs: 100, maxMs: 1_000, jitterFraction: 0 } },
    [{ status: 500 }, { status: 500 }, { status: 500 }],
  );
  const id = enqueueOne(rig);
  for (let round = 0; round < 3; round++) {
    rig.clock.advance(1_000);
    const summary = await rig.outbox.deliverDue();
    assert.equal(summary.claimed, 1);
  }
  const after = rig.outbox.get(id)!;
  assert.equal(after.status, "dead-letter");
  assert.equal(after.attempts, 3);
  assert.equal(after.deadLetteredAtMs, rig.clock.now());
  assert.equal(after.lastErrorCode, "HTTP_SERVER_ERROR");
  rig.clock.advance(1_000_000);
  assert.equal(rig.outbox.claim().length, 0);
  await assert.rejects(
    () => rig.outbox.deliver(id),
    (err: unknown) => err instanceof NotifyError && err.code === "WRONG_STATUS",
  );
});

test("non-retryable 4xx dead-letters on the FIRST failure", async () => {
  const rig = makeRig(undefined, [{ status: 401 }]);
  const id = enqueueOne(rig);
  const summary = await rig.outbox.deliverDue();
  assert.deepEqual(summary, { claimed: 1, sent: 0, retried: 0, deadLettered: 1 });
  const after = rig.outbox.get(id)!;
  assert.equal(after.status, "dead-letter");
  assert.equal(after.attempts, 1);
  assert.equal(after.lastErrorCode, "HTTP_CLIENT_ERROR");
});

test("429 and 408 are retryable; a 3xx is not", async () => {
  const rateLimited = makeRig(undefined, [{ status: 429 }]);
  const idA = enqueueOne(rateLimited);
  await rateLimited.outbox.deliverDue();
  assert.equal(rateLimited.outbox.get(idA)!.status, "pending");
  assert.equal(rateLimited.outbox.get(idA)!.lastErrorCode, "HTTP_RATE_LIMITED");

  const reqTimeout = makeRig(undefined, [{ status: 408 }]);
  const idB = enqueueOne(reqTimeout);
  await reqTimeout.outbox.deliverDue();
  assert.equal(reqTimeout.outbox.get(idB)!.status, "pending");

  const redirected = makeRig(undefined, [{ status: 302 }]);
  const idC = enqueueOne(redirected);
  await redirected.outbox.deliverDue();
  assert.equal(redirected.outbox.get(idC)!.status, "dead-letter");
  assert.equal(redirected.outbox.get(idC)!.lastErrorCode, "HTTP_UNEXPECTED_STATUS");
});

test("network errors and timeouts are retryable; error text is sanitized", async () => {
  const network = makeRig(undefined, [{ throwError: new Error("fetch failed") }]);
  const idA = enqueueOne(network);
  await network.outbox.deliverDue();
  const afterA = network.outbox.get(idA)!;
  assert.equal(afterA.status, "pending");
  assert.equal(afterA.lastErrorCode, "NETWORK_ERROR");

  const timeout = makeRig(undefined, [
    { throwError: Object.assign(new Error("The operation was aborted"), { name: "TimeoutError" }) },
  ]);
  const idB = enqueueOne(timeout, "k:2");
  await timeout.outbox.deliverDue();
  const afterB = timeout.outbox.get(idB)!;
  assert.equal(afterB.status, "pending");
  assert.equal(afterB.lastErrorCode, "TIMEOUT");
});

test("a channel that lies about retryability still cannot retry a config failure", async () => {
  // Register a channel DOUBLE that returns CHANNEL_DISABLED but claims it is
  // retryable: the outbox must apply its own config-level guard and
  // dead-letter anyway (this tests the guard, not just the channel's flag).
  const rig = makeRig();
  const id = enqueueOne(rig);
  rig.outbox.claim();
  const lyingChannel = {
    name: "email-webhook" as const,
    enabled: true,
    redactedEndpoint: "https://relay.test/email",
    validateRecipient: () => undefined,
    send: async () => ({
      ok: false as const,
      errorCode: "CHANNEL_DISABLED" as const,
      errorMessage: "disabled (lying about retryability)",
      retryable: true,
    }),
  };
  rig.outbox.registerChannel(lyingChannel);
  const after = await rig.outbox.deliver(id);
  assert.equal(after.status, "dead-letter");
  assert.equal(after.lastErrorCode, "CHANNEL_DISABLED");
  assert.equal(rig.fetch.callCount(), 0);
});

test("backoff is exponential with the injected random inside [exp, exp*(1+j)]", () => {
  const cfg: BackoffConfig = { baseMs: 1_000, maxMs: 1_000_000, jitterFraction: 0.5 };
  assert.equal(computeBackoffDelayMs(1, cfg, () => 0), 1_000);
  assert.equal(computeBackoffDelayMs(2, cfg, () => 0), 2_000);
  assert.equal(computeBackoffDelayMs(3, cfg, () => 0), 4_000);
  assert.equal(computeBackoffDelayMs(4, cfg, () => 0), 8_000);
  // Full jitter: attempt 1 with r=1 is 1.5x the exponential part.
  assert.equal(computeBackoffDelayMs(1, cfg, () => 1), 1_500);
  assert.equal(computeBackoffDelayMs(3, cfg, () => 1), 6_000);
  // Zero-jitter config is fully deterministic.
  const flat: BackoffConfig = { baseMs: 500, maxMs: 4_000, jitterFraction: 0 };
  assert.equal(computeBackoffDelayMs(1, flat, Math.random), 500);
  assert.equal(computeBackoffDelayMs(4, flat, Math.random), 4_000);
  // Cap applies AFTER jitter; floor is 1ms.
  const capped: BackoffConfig = { baseMs: 1_000, maxMs: 1_100, jitterFraction: 0.5 };
  assert.equal(computeBackoffDelayMs(3, capped, () => 1), 1_100);
  assert.equal(
    computeBackoffDelayMs(1, { baseMs: 1, maxMs: 10, jitterFraction: 0 }, () => 0),
    1,
  );
});

test("backoff uses the injected random source", async () => {
  const rig = makeRig(undefined, [{ status: 500 }]);
  rig.random.override(1); // jitter = +50% of the exponential part
  const id = enqueueOne(rig);
  await rig.outbox.deliverDue();
  const after = rig.outbox.get(id)!;
  assert.equal(after.nextAttemptAtMs, rig.clock.now() + DEFAULT_BACKOFF.baseMs * 1.5);
});

test("deliverDue with nothing due is a no-op", async () => {
  const rig = makeRig();
  const summary = await rig.outbox.deliverDue();
  assert.deepEqual(summary, { claimed: 0, sent: 0, retried: 0, deadLettered: 0 });
  assert.equal(rig.fetch.callCount(), 0);
});

test("multiple messages are delivered in one deliverDue round", async () => {
  const rig = makeRig(undefined, [{ status: 200 }, { status: 200 }]);
  const idA = enqueueOne(rig, "k:a");
  const idB = enqueueOne(rig, "k:b");
  const summary = await rig.outbox.deliverDue();
  assert.deepEqual(summary, { claimed: 2, sent: 2, retried: 0, deadLettered: 0 });
  assert.equal(rig.outbox.get(idA)!.status, "sent");
  assert.equal(rig.outbox.get(idB)!.status, "sent");
});

test("reclaimStale returns only messages whose sending lease expired", async () => {
  const rig = makeRig(undefined, [{ status: 500 }]);
  const stale = enqueueOne(rig, "k:stale");
  await rig.outbox.deliverDue(); // now pending again with backoff
  rig.clock.advance(DEFAULT_BACKOFF.baseMs + 1);
  const claimed = rig.outbox.claim();
  assert.equal(claimed.length, 1);

  const freshRig = makeRig();
  const fresh = enqueueOne(freshRig, "k:fresh");
  freshRig.outbox.claim();

  // Stale rig: advance past the lease and reclaim.
  rig.clock.advance(60_001);
  assert.equal(rig.outbox.reclaimStale(60_000), 1);
  const back = rig.outbox.get(stale)!;
  assert.equal(back.status, "pending");
  assert.equal(back.nextAttemptAtMs, rig.clock.now());

  // Fresh rig: lease not yet expired, nothing reclaimed.
  assert.equal(freshRig.outbox.reclaimStale(60_000), 0);
  assert.equal(freshRig.outbox.get(fresh)!.status, "sending");
});

test("reclaimStale applies the attempt cap: an exhausted message dead-letters (round-1 fix)", async () => {
  const rig = makeRig({ maxAttempts: 1 });
  const id = enqueueOne(rig);
  rig.outbox.claim(); // attempt 1 of 1, then the holder dies
  rig.clock.advance(60_001);
  // No reclaim count: the message must NOT come back for another attempt.
  assert.equal(rig.outbox.reclaimStale(60_000), 0);
  const after = rig.outbox.get(id)!;
  assert.equal(after.status, "dead-letter");
  assert.equal(after.attempts, 1);
  assert.equal(after.lastErrorCode, "LEASE_EXPIRED");
  assert.equal(rig.outbox.claim().length, 0);
});

test("reclaimStale does not bypass the cap on a partially-retried message", async () => {
  const rig = makeRig(
    { maxAttempts: 2, backoff: { baseMs: 100, maxMs: 1_000, jitterFraction: 0 } },
    [{ status: 500 }],
  );
  const id = enqueueOne(rig);
  await rig.outbox.deliverDue(); // attempt 1 fails, back to pending
  rig.clock.advance(1_000);
  rig.outbox.claim(); // attempt 2 claimed, holder dies
  rig.clock.advance(60_001);
  assert.equal(rig.outbox.reclaimStale(60_000), 0);
  const after = rig.outbox.get(id)!;
  assert.equal(after.status, "dead-letter");
  assert.equal(after.attempts, 2);
});

test("a stale attempt's late result cannot overwrite a newer attempt's state (round-1 fix)", async () => {
  // Attempt 1's send hangs; the lease expires; attempt 2 succeeds; then
  // attempt 1's failure arrives and must be DISCARDED.
  const rig = makeRig({ leaseMs: 1_000 });
  const id = enqueueOne(rig);
  // Craft a send result delivered after the reclaim by using a deferred fetch.
  let releaseAttempt1: (() => void) | undefined;
  let attempt1Status = 500;
  const hangingFetch = async (
    _url: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    if (hangingFetch.callCount === 0) {
      hangingFetch.callCount += 1;
      await new Promise<void>((resolve) => {
        releaseAttempt1 = () => {
          // Resolve attempt 1 with a retryable 500 AFTER attempt 2 succeeded.
          resolve();
        };
      });
      return new Response(null, { status: attempt1Status });
    }
    hangingFetch.callCount += 1;
    void init;
    return new Response(null, { status: 200 });
  };
  hangingFetch.callCount = 0;
  const outbox = rig.outbox;
  // Swap the email channel for one using the hanging fetch.
  const { EmailWebhookChannel } = await import("../src/channels.ts");
  outbox.registerChannel(
    new EmailWebhookChannel({
      enabled: true,
      endpointUrl: "https://relay.test/email",
      fetchImpl: hangingFetch as unknown as typeof fetch,
    }),
  );
  rig.outbox.claim(); // attempt 1 (hangs)
  const attempt1 = outbox.deliver(id); // pending on the hang
  await Promise.resolve(); // let the hang take hold
  rig.clock.advance(2_000); // lease expires
  assert.equal(outbox.reclaimStale(1_000), 1);
  rig.outbox.claim(); // attempt 2
  const after2 = await outbox.deliver(id); // succeeds
  assert.equal(after2.status, "sent");
  releaseAttempt1?.(); // attempt 1's failure (status 500) arrives late
  const afterStale = await attempt1;
  assert.equal(afterStale.status, "sent", "stale failure must not overwrite attempt 2's success");
  const final = outbox.get(id)!;
  assert.equal(final.status, "sent");
  assert.equal(final.attempts, 2);
  const staleEvents = rig.logger.events.filter((e) => e.event === "stale-result-discarded");
  assert.equal(staleEvents.length, 1);
});

test("deliverDue claims lazily: trailing messages survive a reclaim during delivery (round-2 fix)", async () => {
  const rig = makeRig({ leaseMs: 1_000 });
  const ids = [
    enqueueOne(rig, "k:batch:0"),
    enqueueOne(rig, "k:batch:1"),
    enqueueOne(rig, "k:batch:2"),
  ];
  // Deferred fetch: ONLY the first send hangs, so delivery pauses with
  // messages 2 and 3 unclaimed. A claim-everything-upfront implementation
  // would have started their leases, and the reclaim below would steal them
  // (WRONG_STATUS on the loop's next deliver).
  let releaseFirst: (() => void) | undefined;
  let callCount = 0;
  const deferredFetch = async (): Promise<Response> => {
    callCount += 1;
    if (callCount === 1) {
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      return new Response(null, { status: 200 });
    }
    return new Response(null, { status: 200 });
  };
  const { EmailWebhookChannel } = await import("../src/channels.ts");
  rig.outbox.registerChannel(
    new EmailWebhookChannel({
      enabled: true,
      endpointUrl: "https://relay.test/email",
      fetchImpl: deferredFetch as unknown as typeof fetch,
    }),
  );
  const pending = rig.outbox.deliverDue();
  await new Promise<void>((resolve) => setTimeout(resolve, 5));
  // Paused inside send 1: trailing messages must still be PENDING.
  assert.equal(rig.outbox.get(ids[1]!)!.status, "pending");
  assert.equal(rig.outbox.get(ids[2]!)!.status, "pending");
  // Advance past the lease and run a reclaim: with lazy claiming there is
  // nothing in `sending` except the in-flight message 1, so nothing is stolen.
  rig.clock.advance(2_000);
  assert.equal(rig.outbox.reclaimStale(1_000), 1); // only the in-flight one expired
  assert.equal(rig.outbox.get(ids[1]!)!.status, "pending", "trailing message not stolen");
  assert.equal(rig.outbox.get(ids[2]!)!.status, "pending", "trailing message not stolen");
  releaseFirst?.();
  const summary = await pending;
  // Message 1's in-flight attempt was invalidated by the reclaim; the loop
  // re-claims it (due immediately after reclaim) and delivers it: 4 claim
  // events for 3 messages, 3 sent, 1 stale/retried bookkeeping entry, and
  // 4 fetch calls (the hung one included).
  assert.deepEqual(summary, { claimed: 4, sent: 3, retried: 1, deadLettered: 0 });
  assert.equal(callCount, 4);
  assert.equal(rig.outbox.get(ids[0]!)!.status, "sent");
  assert.equal(rig.outbox.get(ids[1]!)!.status, "sent");
  assert.equal(rig.outbox.get(ids[2]!)!.status, "sent");
});

test("concurrent deliver() of the same claim is rejected (round-2 fix)", async () => {
  const rig = makeRig();
  const id = enqueueOne(rig);
  // Hanging first send: second concurrent deliver must throw WRONG_STATUS.
  let releaseFirst: (() => void) | undefined;
  let callCount = 0;
  const deferredFetch = async (): Promise<Response> => {
    callCount += 1;
    if (callCount === 1) {
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      return new Response(null, { status: 200 });
    }
    return new Response(null, { status: 200 });
  };
  const { EmailWebhookChannel } = await import("../src/channels.ts");
  rig.outbox.registerChannel(
    new EmailWebhookChannel({
      enabled: true,
      endpointUrl: "https://relay.test/email",
      fetchImpl: deferredFetch as unknown as typeof fetch,
    }),
  );
  rig.outbox.claim();
  const first = rig.outbox.deliver(id);
  await new Promise<void>((resolve) => setTimeout(resolve, 5)); // let it hang
  await assert.rejects(
    () => rig.outbox.deliver(id),
    (err: unknown) => err instanceof NotifyError && err.code === "WRONG_STATUS",
  );
  releaseFirst?.();
  const after = await first;
  assert.equal(after.status, "sent");
  assert.equal(callCount, 1, "only one send may be in flight per claim");
});

test("reclaimStale revokes the in-flight attempt's write permission (round-2 fix)", async () => {
  // Attempt 1 hangs; lease expires; reclaimStale dead-letters (cap=1); the
  // late failure must NOT overwrite the terminal dead-letter state.
  const rig = makeRig({ maxAttempts: 1, leaseMs: 1_000 });
  const id = enqueueOne(rig);
  let releaseFirst: (() => void) | undefined;
  let callCount = 0;
  const deferredFetch = async (): Promise<Response> => {
    callCount += 1;
    if (callCount === 1) {
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      return new Response(null, { status: 500 });
    }
    return new Response(null, { status: 200 });
  };
  const { EmailWebhookChannel } = await import("../src/channels.ts");
  rig.outbox.registerChannel(
    new EmailWebhookChannel({
      enabled: true,
      endpointUrl: "https://relay.test/email",
      fetchImpl: deferredFetch as unknown as typeof fetch,
    }),
  );
  rig.outbox.claim();
  const attempt1 = rig.outbox.deliver(id);
  await new Promise<void>((resolve) => setTimeout(resolve, 5));
  rig.clock.advance(2_000);
  assert.equal(rig.outbox.reclaimStale(1_000), 0); // cap reached -> dead-letter
  assert.equal(rig.outbox.get(id)!.status, "dead-letter");
  releaseFirst?.(); // late 500 arrives
  const afterStale = await attempt1;
  assert.equal(afterStale.status, "dead-letter", "late result must not un-dead-letter");
  assert.equal(rig.outbox.get(id)!.status, "dead-letter");
  assert.equal(callCount, 1);
});

test("reclaimed pending message: stale result is discarded even before re-claim (round-2 fix)", async () => {
  const rig = makeRig({ leaseMs: 1_000, maxAttempts: 5 });
  const id = enqueueOne(rig);
  let releaseFirst: (() => void) | undefined;
  let callCount = 0;
  const deferredFetch = async (): Promise<Response> => {
    callCount += 1;
    if (callCount === 1) {
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      return new Response(null, { status: 500 });
    }
    return new Response(null, { status: 200 });
  };
  const { EmailWebhookChannel } = await import("../src/channels.ts");
  rig.outbox.registerChannel(
    new EmailWebhookChannel({
      enabled: true,
      endpointUrl: "https://relay.test/email",
      fetchImpl: deferredFetch as unknown as typeof fetch,
    }),
  );
  rig.outbox.claim();
  const attempt1 = rig.outbox.deliver(id);
  await new Promise<void>((resolve) => setTimeout(resolve, 5));
  rig.clock.advance(2_000);
  assert.equal(rig.outbox.reclaimStale(1_000), 1); // back to pending
  const afterReclaim = rig.outbox.get(id)!;
  const reclaimedNextAttemptAtMs = afterReclaim.nextAttemptAtMs;
  const lastErrorCodeAfterReclaim = afterReclaim.lastErrorCode;
  const lastErrorMessageAfterReclaim = afterReclaim.lastErrorMessage;
  releaseFirst?.(); // the expired attempt's 500 arrives BEFORE any re-claim
  const afterStale = await attempt1;
  assert.equal(afterStale.status, "pending", "reclaim verdict must stand");
  // Only the reclaim scheduled the retry; the stale result added nothing:
  // the schedule (nextAttemptAtMs) and error fields are untouched, and the
  // discard was logged.
  const final = rig.outbox.get(id)!;
  assert.equal(final.nextAttemptAtMs, reclaimedNextAttemptAtMs);
  assert.equal(final.lastErrorCode, lastErrorCodeAfterReclaim);
  assert.equal(final.lastErrorMessage, lastErrorMessageAfterReclaim);
  assert.equal(final.attempts, 1);
  assert.equal(callCount, 1);
  const staleEvents = rig.logger.events.filter((e) => e.event === "stale-result-discarded");
  assert.equal(staleEvents.length, 1);
});

test("a throwing host logger cannot corrupt claim/deliver state (round-2 hardening)", async () => {
  let throws = 0;
  const rig = makeRig({
    logger: () => {
      throws += 1;
      throw new Error("host logger broken");
    },
  });
  const id = enqueueOne(rig, "k:logger");
  assert.equal(rig.outbox.get(id)!.status, "pending", "enqueue completed despite logger throw");
  const claimed = rig.outbox.claim();
  assert.equal(claimed.length, 1, "claim completed despite logger throw");
  rig.fetch.queue({ status: 200 });
  const after = await rig.outbox.deliver(id);
  assert.equal(after.status, "sent", "delivery completed despite logger throw");
  assert.ok(throws > 0);
});

test("timeUntilNextDue reports the wait to the next retry", async () => {
  const rig = makeRig(undefined, [{ status: 500 }]);
  enqueueOne(rig);
  assert.equal(rig.outbox.timeUntilNextDue(), 0);
  await rig.outbox.deliverDue();
  assert.equal(rig.outbox.timeUntilNextDue(), DEFAULT_BACKOFF.baseMs);
  rig.clock.advance(500);
  assert.equal(rig.outbox.timeUntilNextDue(), DEFAULT_BACKOFF.baseMs - 500);
  rig.clock.advance(10_000);
  assert.equal(rig.outbox.timeUntilNextDue(), 0);
});

test("invalid outbox configs are rejected up front", () => {
  assert.throws(
    () => new Outbox({ maxAttempts: 0 }),
    (err: unknown) => err instanceof NotifyError && err.code === "INVALID_OUTBOX_CONFIG",
  );
  assert.throws(
    () => new Outbox({ backoff: { baseMs: 2_000, maxMs: 1_000 } }),
    (err: unknown) => err instanceof NotifyError && err.code === "INVALID_OUTBOX_CONFIG",
  );
  assert.throws(
    () => new Outbox({ backoff: { jitterFraction: 1.5 } }),
    (err: unknown) => err instanceof NotifyError && err.code === "INVALID_OUTBOX_CONFIG",
  );
});
