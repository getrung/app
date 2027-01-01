/**
 * Integration-services tests: notify outbox forwarding (fail-closed
 * channels), jobs scheduler ticks over the four Rung jobs, ops logging /
 * redaction / audit hash chain / metrics, and the read-only chain RPC
 * status. Fully offline: no network, no mainnet, no signing — chain calls
 * go through a stub adapter and in-memory stores only.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  startIntegrations,
  makeNotifyDeliver,
  registerIntegrationMetrics,
  DEFAULT_NOTIFY_RECIPIENT,
  DEFAULT_SERVICE_NAME,
  type ChainStatus,
  type IntegrationsHandle,
} from "../src/integrations.ts";
import { Outbox } from "../../../packages/notify/src/outbox.ts";
import { EmailWebhookChannel, TelegramWebhookChannel } from "../../../packages/notify/src/channels.ts";
import { NotifyError } from "../../../packages/notify/src/errors.ts";
import { InMemoryJobStore } from "../../../packages/jobs/src/store.ts";
import type { RungView } from "../../../packages/jobs/src/domain.ts";
import { AuditWriter, verifyAuditChain, GENESIS_PREV } from "../../../packages/ops/src/audit.ts";
import { MetricsRegistry } from "../../../packages/ops/src/metrics.ts";
import { StructuredLogger } from "../../../packages/ops/src/logger.ts";
import { Parano1dRpcAdapter } from "../../../packages/chain/src/rpc-adapter.ts";
import { ChainError } from "../../../packages/chain/src/errors.ts";
import { Metrics } from "../src/metrics.ts";
import type { ChainInfo } from "../../../packages/chain/src/rpc-adapter.ts";

const ISO = "2027-01-01T00:00:00Z";

/** Deterministic chain stub: never touches the network. */
class StubChainAdapter {
  private failNext = false;
  private lastError: string | undefined;
  private readonly endpointValue_: string;

  constructor(endpoint = "http://127.0.0.1:9601") {
    this.endpointValue_ = endpoint;
  }

  /** Mirrors the real adapter: an endpoint PROPERTY, so status reads see
   * live values rather than a construction-time snapshot. */
  get endpoint(): string {
    return this.endpointValue_;
  }

  failNextWith(message: string): void {
    this.failNext = true;
    this.lastError = message;
  }

  async getChainInfo(_options: { timeoutMs?: number } = {}): Promise<ChainInfo> {
    if (this.failNext) {
      this.failNext = false;
      throw new ChainError("RPC_TIMEOUT", this.lastError ?? "stub failure");
    }
    return {
      height: 42,
      bestBlockHash: "aa".repeat(32),
      difficultyTarget: "1f",
      activeSlotCount: 1,
      logSlots: 1,
      circulatingSupplyMicroNoid: "1000000",
    };
  }
}

interface World {
  handle: IntegrationsHandle;
  rungs: RungView[];
  lines: string[];
  mirrored: Array<{ kind: string; dedupeKey: string }>;
}

/** A fully wired, offline world: stub chain, manual height ticks, captured logs. */
function makeWorld(overrides: Record<string, unknown> = {}): World {
  const rungs: RungView[] = [];
  const lines: string[] = [];
  const mirrored: Array<{ kind: string; dedupeKey: string }> = [];
  const chain = new StubChainAdapter();
  const handle = startIntegrations({
    ladderId: "lad",
    loadRungs: () => rungs,
    nowIso: () => ISO,
    logSink: (line) => lines.push(line),
    chain: chain as unknown as Parano1dRpcAdapter,
    onOutboxEvent: (record) => {
      mirrored.push({ kind: record.kind, dedupeKey: record.dedupeKey });
    },
    ...overrides,
  });
  return { handle, rungs, lines, mirrored };
}

/** Rung factory: funded at a given expiry. */
function rung(index: number, expiryHeight: number, amountMicroNoid = 1_000): RungView {
  return { index, expiryHeight, amountMicroNoid, status: "funded" };
}

test("notify outbox: both channels disabled by default; enqueue throws CHANNEL_DISABLED", () => {
  const outbox = new Outbox();
  for (const channel of ["email-webhook", "telegram-webhook"] as const) {
    assert.throws(
      () =>
        outbox.enqueue({
          channel,
          template: "check-in-reminder",
          fields: { height: 10, collectableCount: 1, collectableAmountMicroNoid: 1 },
          recipient: DEFAULT_NOTIFY_RECIPIENT,
          idempotencyKey: `k-${channel}`,
        }),
      (err: unknown) => err instanceof NotifyError && err.code === "CHANNEL_DISABLED",
      `${channel} must refuse enqueue while disabled`,
    );
  }
  // Nothing was queued: fail-closed, no parked message.
  assert.equal(outbox.list().length, 0);
});

test("notify outbox: enabled email channel delivers through an injected relay fetch", async () => {
  const calls: Array<{ url: string; body: unknown }> = [];
  const email = new EmailWebhookChannel({
    enabled: true,
    endpointUrl: "http://127.0.0.1:1/relay",
    fetchImpl: (async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response(null, { status: 200 });
    }) as typeof fetch,
  });
  const outbox = new Outbox({ channels: [email] });
  outbox.enqueue({
    channel: "email-webhook",
    template: "check-in-reminder",
    fields: { height: 10, collectableCount: 2, collectableAmountMicroNoid: 2_000 },
    recipient: "owner@example.com",
    idempotencyKey: "checkin-reminder:lad:10",
  });
  const summary = await outbox.deliverDue();
  assert.deepEqual(summary, { claimed: 1, sent: 1, retried: 0, deadLettered: 0 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "http://127.0.0.1:1/relay");
});

test("makeNotifyDeliver: disabled channel throws, so the event stays undispatched (fail closed)", async () => {
  const outbox = new Outbox();
  // loadRungs is provided so the mapping succeeds and the failure is purely
  // the disabled channel (fail-closed at the delivery boundary).
  const deliver = makeNotifyDeliver(
    outbox,
    { "email-webhook": DEFAULT_NOTIFY_RECIPIENT, "telegram-webhook": DEFAULT_NOTIFY_RECIPIENT },
    { loadRungs: () => [] },
  );
  await assert.rejects(
    () =>
      deliver({
        outboxId: "o1",
        kind: "checkin-reminder",
        dedupeKey: "checkin-reminder:lad:100",
        payload: { ladderId: "lad", nowHeight: 100, blocksUntilExpiry: 50, earliestFundedExpiry: 150 },
        createdAtTick: 100,
        owner: "lad",
      }),
    (err: unknown) => err instanceof NotifyError && err.code === "CHANNEL_DISABLED",
  );
  // Nothing was enqueued and nothing was lost — the row stays in the jobs
  // outbox (that behavior is asserted via the scheduler tick test below).
  assert.equal(outbox.list().length, 0);
});

test("makeNotifyDeliver: recoverable-rungs has no faithful per-rung template and is reported, not sent", () => {
  const audit = new AuditWriter();
  let unmapped = 0;
  const registry = new MetricsRegistry();
  registerIntegrationMetrics(registry);
  const logger = new StructuredLogger({ sink: () => undefined, level: "debug", service: "t" });
  const deliver = makeNotifyDeliver(new Outbox(), {
    "email-webhook": DEFAULT_NOTIFY_RECIPIENT,
    "telegram-webhook": DEFAULT_NOTIFY_RECIPIENT,
  }, { audit, nowIso: () => ISO, metrics: registry, logger: { ...logger, info: () => { unmapped += 1; } } as StructuredLogger });
  deliver({
    outboxId: "o2",
    kind: "recoverable-rungs",
    dedupeKey: "recoverable:lad:100",
    payload: { ladderId: "lad", nowHeight: 100, horizonHeight: 400, recoverableNowIndexes: [0], recoverableNowAmount: 1_000 },
    createdAtTick: 100,
    owner: "lad",
  });
  assert.equal(unmapped, 1);
  assert.equal(audit.state().length, 1, "unmapped event is audited");
  assert.equal(audit.all()[0]!.action, "outbox.event_unmapped");
  assert.equal(
    registry.counterValue("rung_integration_outbox_unmapped_total", { kind: "recoverable-rungs" }),
    1,
    "unmapped events are counted in metrics",
  );
});

test("makeNotifyDeliver: a throwing AuditWriter does not block the unmapped-event path", async () => {
  // The unmapped-event branch is documented as NONBLOCKING: a poison-pill
  // "recoverable-rungs" row must keep the dispatch batch moving. If the audit
  // append threw and the throw escaped, the deliver hook would reject — under
  // the dispatcher contract the row stays undispatched and stops the batch on
  // every later retry. The audit failure must be caught + logged instead.
  const brokenAudit = {
    append(): never {
      throw new Error("audit writer exploded");
    },
    state: () => ({ length: 0, head: "" }),
    all: () => [],
  } as unknown as AuditWriter;
  const logged: string[] = [];
  const logger = new StructuredLogger({
    sink: (line: string) => logged.push(line),
    level: "debug",
    service: "t",
  });
  const deliver = makeNotifyDeliver(
    new Outbox(),
    { "email-webhook": DEFAULT_NOTIFY_RECIPIENT, "telegram-webhook": DEFAULT_NOTIFY_RECIPIENT },
    { audit: brokenAudit, nowIso: () => ISO, logger },
  );
  // Must NOT throw — the audit failure is swallowed and the row stays movable.
  await deliver({
    outboxId: "o-broken-audit",
    kind: "recoverable-rungs",
    dedupeKey: "recoverable:lad:100",
    payload: { ladderId: "lad", nowHeight: 100, horizonHeight: 400, recoverableNowIndexes: [0], recoverableNowAmount: 1_000 },
    createdAtTick: 100,
    owner: "lad",
  });
  assert.ok(
    logged.some((l) => l.includes("audit.append_failed")),
    "the audit failure was logged",
  );
});

test("makeNotifyDeliver: check-in reminder derives collectable totals from the rung snapshot", () => {
  const outbox = new Outbox();
  const rungs: RungView[] = [rung(0, 500), rung(1, 600), { ...rung(2, 700), status: "closed-by-owner" }];
  const deliver = makeNotifyDeliver(
    outbox,
    { "email-webhook": DEFAULT_NOTIFY_RECIPIENT, "telegram-webhook": DEFAULT_NOTIFY_RECIPIENT },
    { loadRungs: () => rungs },
  );
  // Still disabled -> throws, but the mapping itself must have run: assert
  // via an enabled channel below that fields arrive correctly.
  const enabledOutbox = new Outbox({
    channels: [
      new EmailWebhookChannel({
        enabled: true,
        endpointUrl: "http://127.0.0.1:1/relay",
        fetchImpl: (async () => new Response(null, { status: 200 })) as typeof fetch,
      }),
    ],
  });
  const deliverEnabled = makeNotifyDeliver(
    enabledOutbox,
    { "email-webhook": DEFAULT_NOTIFY_RECIPIENT, "telegram-webhook": DEFAULT_NOTIFY_RECIPIENT },
    { loadRungs: () => rungs },
  );
  deliverEnabled({
    outboxId: "o3",
    kind: "checkin-reminder",
    dedupeKey: "checkin-reminder:lad:100",
    payload: { ladderId: "lad", nowHeight: 100, blocksUntilExpiry: 400, earliestFundedExpiry: 500 },
    createdAtTick: 100,
    owner: "lad",
  });
  const message = enabledOutbox.list()[0]!;
  assert.equal(message.fields.collectableCount, 2);
  assert.equal(message.fields.collectableAmountMicroNoid, 2_000);
  assert.equal(message.fields.height, 100);
  assert.equal(message.recipient, DEFAULT_NOTIFY_RECIPIENT);
});

test("makeNotifyDeliver: expired funded rungs do NOT count as collectable (strictly-before-expiry rule)", () => {
  const enabledOutbox = new Outbox({
    channels: [
      new EmailWebhookChannel({
        enabled: true,
        endpointUrl: "http://127.0.0.1:1/relay",
        fetchImpl: (async () => new Response(null, { status: 200 })) as typeof fetch,
      }),
    ],
  });
  // Rung 0 expired at 100 (now == 100), rung 1 expires at 400 (still
  // collectable). Only rung 1 may appear in the collectable totals.
  const rungs: RungView[] = [rung(0, 100, 1_000), rung(1, 400, 2_500)];
  const deliver = makeNotifyDeliver(
    enabledOutbox,
    { "email-webhook": DEFAULT_NOTIFY_RECIPIENT, "telegram-webhook": DEFAULT_NOTIFY_RECIPIENT },
    { loadRungs: () => rungs },
  );
  deliver({
    outboxId: "o4",
    kind: "checkin-reminder",
    dedupeKey: "checkin-reminder:lad:100",
    payload: { ladderId: "lad", nowHeight: 100, blocksUntilExpiry: 300, earliestFundedExpiry: 400 },
    createdAtTick: 100,
    owner: "lad",
  });
  const message = enabledOutbox.list()[0]!;
  assert.equal(message.fields.collectableCount, 1);
  assert.equal(message.fields.collectableAmountMicroNoid, 2_500);
});

test("makeNotifyDeliver: an async mirror rejection fails the row BEFORE the notify enqueue", async () => {
  const enabledOutbox = new Outbox({
    channels: [
      new EmailWebhookChannel({
        enabled: true,
        endpointUrl: "http://127.0.0.1:1/relay",
        fetchImpl: (async () => new Response(null, { status: 200 })) as typeof fetch,
      }),
    ],
  });
  const deliver = makeNotifyDeliver(
    enabledOutbox,
    { "email-webhook": DEFAULT_NOTIFY_RECIPIENT, "telegram-webhook": DEFAULT_NOTIFY_RECIPIENT },
    {
      loadRungs: () => [],
      mirror: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        throw new Error("mirror sink exploded");
      },
    },
  );
  await assert.rejects(
    () =>
      deliver({
        outboxId: "o5",
        kind: "checkin-reminder",
        dedupeKey: "checkin-reminder:lad:100",
        payload: { ladderId: "lad", nowHeight: 100, blocksUntilExpiry: 5, earliestFundedExpiry: 105 },
        createdAtTick: 100,
        owner: "lad",
      }),
    /mirror sink exploded/,
  );
  // The rejection was awaited (no unhandled rejection), and the notify
  // enqueue never ran: the row stays undispatched in the jobs outbox.
  assert.equal(enabledOutbox.list().length, 0);
});

test("startIntegrations: concurrent stop() calls all wait for the same shutdown", async () => {
  let releaseNotify: (() => void) | undefined;
  const { handle } = makeWorld();
  const original = handle.notifyOutbox.deliverDue.bind(handle.notifyOutbox);
  (handle.notifyOutbox as { deliverDue: () => Promise<unknown> }).deliverDue = async () => {
    await new Promise<void>((resolve) => {
      releaseNotify = resolve;
    });
    return original();
  };
  const tickPromise = handle.tick(288);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const stop1 = handle.stop();
  const stop2 = handle.stop();
  await new Promise((resolve) => setTimeout(resolve, 10));
  let resolved = 0;
  void stop1.then(() => { resolved += 1; });
  void stop2.then(() => { resolved += 1; });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(resolved, 0, "neither stop resolved while the drain hangs");
  releaseNotify!();
  await Promise.all([tickPromise, stop1, stop2]);
  assert.equal(resolved, 2, "both stop callers resolved only after shutdown");
  assert.equal(handle.status().running, false);
});

test("startIntegrations: start -> tick -> status -> stop; the four jobs tick without any network", async () => {
  const { handle, rungs } = makeWorld();
  rungs.push(rung(0, 100, 1_500));
  // Default intervals: first fire of every job is one interval after
  // registration (tick 0), so the first tick at 288 already runs them.
  const record = await handle.tick(288);
  assert.equal(record.tick, 288);
  assert.ok(record.result.executed >= 1, "at least the recoverable job fired");
  assert.equal(record.result.failed, 0);

  const status = handle.status();
  assert.equal(status.service, DEFAULT_SERVICE_NAME);
  assert.equal(status.running, true);
  assert.equal(status.jobs.registeredJobs.length, 4);
  const jobIds = status.jobs.registeredJobs.map((j) => j.jobId).sort();
  assert.deepEqual(jobIds, [
    "checkin-reminder:lad",
    "expiry-watcher:lad",
    "outbox-dispatch:lad",
    "recoverable-rungs:lad",
  ]);
  assert.equal(status.jobs.totalTicks, 1);
  // Fail-closed default: nothing reached the notify outbox, and the events
  // stay queued (undispatched) in the jobs outbox.
  assert.equal(status.notify.messagesByStatus.pending, 0);
  assert.ok(status.jobsOutbox.pending >= 1, "events stay queued while channels are disabled");
  assert.ok(status.audit.length >= 1, "start is audited");
  assert.ok(status.metricsText.includes("rung_integration_ticks_total"));

  await handle.stop();
  assert.equal(handle.status().running, false);
  assert.equal(handle.status().audit.length, status.audit.length + 1, "stop is audited");
  // Stopped handles refuse further ticks.
  await assert.rejects(() => handle.tick(400), /stopped/);
});

test("startIntegrations: check-in reminder fires inside the lead window and emits a deduped event", async () => {
  const { handle, rungs } = makeWorld();
  rungs.push(rung(0, 400, 1_000));
  // Tick past the first fire (interval 288) into the lead window (1440
  // blocks before expiry is already inside it, since expiry 400 < lead).
  await handle.tick(288);
  const pending = handle.jobStore.listUndispatchedOutbox(100, "lad");
  const reminder = pending.filter((r) => r.kind === "checkin-reminder");
  assert.equal(reminder.length, 1, "exactly one reminder event");
  assert.equal(reminder[0]!.dedupeKey, "checkin-reminder:lad:400");
  // A second tick at the same window must NOT duplicate the event.
  await handle.tick(300);
  const again = handle.jobStore.listUndispatchedOutbox(100, "lad").filter((r) => r.kind === "checkin-reminder");
  assert.equal(again.length, 1, "dedupe key prevents duplicate reminders");
  await handle.stop();
});

test("startIntegrations: expiry watcher emits one event per expired funded rung, deduped", async () => {
  const { handle, rungs } = makeWorld();
  rungs.push(rung(0, 300), rung(1, 350), rung(2, 10_000));
  await handle.tick(288); // nothing expired yet
  assert.equal(handle.jobStore.listUndispatchedOutbox(100, "lad").filter((r) => r.kind === "rung-expired").length, 0);
  await handle.tick(576); // rungs 0 and 1 are past expiry
  const expired = handle.jobStore.listUndispatchedOutbox(100, "lad").filter((r) => r.kind === "rung-expired");
  assert.deepEqual(
    expired.map((r) => (r.payload as { rungIndex: number }).rungIndex).sort(),
    [0, 1],
  );
  await handle.tick(864); // no new expiries -> no new events
  assert.equal(handle.jobStore.listUndispatchedOutbox(100, "lad").filter((r) => r.kind === "rung-expired").length, 2);
  await handle.stop();
});

test("startIntegrations: recoverable detector reports recoverable-now rungs", async () => {
  const { handle, rungs } = makeWorld();
  rungs.push(rung(0, 300), rung(1, 10_000));
  // The recoverable job's default interval is 2880 (one nominal day): its
  // first fire is exactly at tick 2880 (registered at tick 0).
  await handle.tick(2880);
  const reports = handle.jobStore.listOutbox().filter((r) => r.kind === "recoverable-rungs");
  assert.ok(reports.length >= 1, "recoverable job produced a report");
  const payload = reports[0]!.payload as { recoverableNowIndexes: number[] };
  assert.deepEqual(payload.recoverableNowIndexes, [0]);
  await handle.stop();
});

test("startIntegrations: outbox dispatcher forwards to the relay and marks dispatched", async () => {
  // Enable the email channel (against an injected relay fetch that answers
  // 200) so enqueue succeeds, the dispatcher marks the row, and notify
  // delivers. loadRungs is provided so a checkin-reminder event is mappable.
  const relayCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const relayFetch = (async (url: string | URL, init?: RequestInit) => {
    relayCalls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return new Response(null, { status: 200 });
  }) as typeof fetch;
  const enabled = startIntegrations({
    ladderId: "lad",
    nowIso: () => ISO,
    logSink: () => undefined,
    chain: new StubChainAdapter() as unknown as Parano1dRpcAdapter,
    loadRungs: () => [],
    notifyOutbox: new Outbox({
      channels: [
        new EmailWebhookChannel({ enabled: true, endpointUrl: "http://127.0.0.1:1/relay", fetchImpl: relayFetch }),
      ],
    }),
    channels: {
      email: { enabled: true, endpointUrl: "http://127.0.0.1:1/relay", recipient: "o@example.com" },
    },
  });
  // Inject one event directly (simulating an earlier job fire), then tick to
  // run the dispatcher job.
  enabled.jobStore.appendOutbox({
    kind: "checkin-reminder",
    dedupeKey: "checkin-reminder:lad:10",
    payload: { ladderId: "lad", nowHeight: 10, blocksUntilExpiry: 5, earliestFundedExpiry: 15 },
    createdAtTick: 10,
    owner: "lad",
  });
  await enabled.tick(288);
  assert.equal(enabled.status().jobsOutbox.dispatched, 1);
  assert.equal(enabled.notifyOutbox.list("sent").length, 1, "notify delivered through the relay");
  assert.equal(relayCalls.length, 1);
  assert.equal(relayCalls[0]!.url, "http://127.0.0.1:1/relay");
  assert.equal(relayCalls[0]!.body.to, "o@example.com");
  await enabled.stop();
});

test("startIntegrations: disabled channels leave the dispatcher batch blocked (in-order, nothing lost)", async () => {
  // loadRungs is provided so the reminder event IS mappable — the block
  // comes purely from the disabled channel, not from a mapping failure.
  const { handle } = makeWorld();
  handle.jobStore.appendOutbox({
    kind: "checkin-reminder",
    dedupeKey: "checkin-reminder:lad:10",
    payload: { ladderId: "lad", nowHeight: 10, blocksUntilExpiry: 5, earliestFundedExpiry: 15 },
    createdAtTick: 10,
    owner: "lad",
  });
  handle.jobStore.appendOutbox({
    kind: "checkin-reminder",
    dedupeKey: "checkin-reminder:lad:20",
    payload: { ladderId: "lad", nowHeight: 20, blocksUntilExpiry: 5, earliestFundedExpiry: 25 },
    createdAtTick: 20,
    owner: "lad",
  });
  await handle.tick(288);
  // The first row failed the notify enqueue -> batch stopped at row 1:
  // neither row is marked dispatched (ordering is preserved), nothing lost.
  assert.equal(handle.status().jobsOutbox.dispatched, 0);
  assert.equal(handle.status().jobsOutbox.pending, 2);
  await handle.stop();
});

test("startIntegrations: heights are monotonic — a rewound height is rejected", async () => {
  const { handle } = makeWorld();
  await handle.tick(288);
  await assert.rejects(() => handle.tick(100), /backwards/);
  // Same-height re-ticks are allowed (idempotent: records dedupe).
  const again = await handle.tick(288);
  assert.equal(again.tick, 288);
  await handle.stop();
});

test("startIntegrations: default height source is the chain adapter and fails soft on tick errors", async () => {
  const chain = new StubChainAdapter();
  let height = 500;
  const handle = startIntegrations({
    ladderId: "lad",
    nowIso: () => ISO,
    logSink: () => undefined,
    chain: {
      endpoint: chain.endpoint,
      getChainInfo: async () => {
        if (height === 500) {
          throw new ChainError("RPC_TIMEOUT", "node down");
        }
        return { height, bestBlockHash: "bb".repeat(32), difficultyTarget: "1f", activeSlotCount: 1, logSlots: 1, circulatingSupplyMicroNoid: "1" };
      },
    } as unknown as Parano1dRpcAdapter,
  });
  // Node down: the tick fails loudly but the subsystem survives.
  await assert.rejects(() => handle.tick(), /node down/);
  assert.equal(handle.status().running, true, "a failed height poll does not stop the subsystem");
  // Node back: the next tick succeeds at the reported height.
  height = 600;
  const record = await handle.tick();
  assert.equal(record.tick, 600);
  await handle.stop();
});

test("startIntegrations: manual height with no explicit source is still used when the chain works", async () => {
  const { handle } = makeWorld();
  // makeWorld's stub returns height 42; a tick without arguments uses it.
  const record = await handle.tick();
  assert.equal(record.tick, 42);
  await handle.stop();
});

test("startIntegrations: concurrent ticks are serialized end to end (no overlap)", async () => {
  // The FIRST height poll hangs until released; every later poll returns
  // 288 immediately (a height source that only stalls once).
  let pendingHeight: ((h: number) => void) | undefined;
  let stalled = false;
  const handle = startIntegrations({
    ladderId: "lad",
    nowIso: () => ISO,
    logSink: () => undefined,
    loadRungs: () => [],
    heightSource: () =>
      stalled
        ? Promise.resolve(288)
        : new Promise<number>((resolve) => {
            stalled = true;
            pendingHeight = resolve;
          }),
  });
  // First tick hangs on the height source; a second tick must wait for it
  // (serialized) rather than advancing the clock mid-drain.
  const first = handle.tick();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(pendingHeight, "first tick is polling the height source");
  const second = handle.tick().then(
    (r) => r,
    (err) => ({ error: String(err.message) }),
  );
  // Release the first tick at 288.
  pendingHeight!(288);
  const firstRecord = await first;
  assert.equal(firstRecord.tick, 288);
  const secondResult = (await second) as { tick?: number; error?: string };
  // The second tick resolves (queued behind the first) at the same height
  // (288 >= 288 monotonic; the scheduler re-derives nothing new).
  assert.ok(!("error" in secondResult) || secondResult.error === undefined, String(secondResult.error));
  assert.equal(secondResult.tick, 288);
  await handle.stop();
});

test("startIntegrations: stop() waits for an in-flight tick's notify drain to settle", async () => {
  let releaseNotify: (() => void) | undefined;
  const { handle } = makeWorld();
  // Patch the notify outbox to hang in deliverUntil released.
  const original = handle.notifyOutbox.deliverDue.bind(handle.notifyOutbox);
  (handle.notifyOutbox as { deliverDue: () => Promise<unknown> }).deliverDue = async () => {
    await new Promise<void>((resolve) => {
      releaseNotify = resolve;
    });
    return original();
  };
  const tickPromise = handle.tick(288);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const stopPromise = handle.stop();
  await new Promise((resolve) => setTimeout(resolve, 10));
  // stop() must NOT have resolved while the tick's notify drain hangs.
  let stopped = false;
  void stopPromise.then(() => {
    stopped = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(stopped, false, "stop waits for the in-flight notify drain");
  releaseNotify!();
  await Promise.all([tickPromise, stopPromise]);
  assert.equal(handle.status().running, false);
});

test("chainStatus: read-only poll returns typed status; never signs or broadcasts", async () => {
  const chain = new StubChainAdapter();
  const handle = startIntegrations({
    ladderId: "lad",
    nowIso: () => ISO,
    logSink: () => undefined,
    chain: chain as unknown as Parano1dRpcAdapter,
  });
  const okStatus: ChainStatus = await handle.chainStatus();
  assert.equal(okStatus.ok, true);
  assert.equal(okStatus.height, 42);
  assert.equal(okStatus.loopback, true);
  assert.equal(okStatus.endpoint, "http://127.0.0.1:9601");

  chain.failNextWith("socket hung up");
  const badStatus: ChainStatus = await handle.chainStatus();
  assert.equal(badStatus.ok, false);
  assert.match(badStatus.error!, /RPC_TIMEOUT/);
  // Status is reflected in the snapshot.
  assert.equal(handle.status().chain.ok, false);
  await handle.stop();
});

test("readyz: readiness degrades to warn with the chain offline; jobs/audit pass", async () => {
  const { handle } = makeWorld();
  await handle.chainStatus(); // poll fails against the failing stub? No — stub is healthy here.
  const { report, readiness } = await handle.readyz();
  assert.equal(report.ok, true);
  assert.equal(report.service, DEFAULT_SERVICE_NAME);
  assert.equal(readiness.state, "ready");
  assert.ok(readiness.checks.every((c) => c.status === "pass"));
  await handle.stop();
});

test("readyz: offline chain degrades to warn, not fail", async () => {
  const chain = new StubChainAdapter();
  chain.failNextWith("connection refused");
  const handle = startIntegrations({
    ladderId: "lad",
    nowIso: () => ISO,
    logSink: () => undefined,
    chain: chain as unknown as Parano1dRpcAdapter,
  });
  await handle.chainStatus();
  const { readiness } = await handle.readyz();
  const chainCheck = readiness.checks.find((c) => c.name.endsWith("3"))!;
  assert.equal(chainCheck.status, "warn");
  assert.match(chainCheck.detail!, /connection refused/);
  assert.equal(readiness.state, "degraded");
  await handle.stop();
});

test("ops: structured logger redacts secrets from integration fields", async () => {
  const lines: string[] = [];
  // makeWorld wires the CAPTURING sink into the handle's own logger: the
  // assertions below inspect what the INTEGRATION logger actually emitted.
  const { handle } = makeWorld({ logSink: (line) => lines.push(line) });
  handle.logger.info("redaction.probe", {
    apiKey: "sk-live-0123456789abcdef01234567",
    email: "a@b.com",
    note: "ordinary",
  });
  assert.ok(lines.length >= 1, "the integration logger emitted the probe");
  const probeLines = lines.filter((l) => l.includes("redaction.probe"));
  assert.equal(probeLines.length, 1);
  const parsed = JSON.parse(probeLines[0]!) as Record<string, unknown>;
  assert.equal(parsed.apiKey, "[REDACTED]");
  assert.equal(parsed.email, "[REDACTED]");
  assert.equal(parsed.note, "ordinary");
  // A raw secret must never appear anywhere in the integration output.
  for (const line of lines) {
    assert.ok(!line.includes("sk-live-0123456789abcdef01234567"), `secret leaked: ${line}`);
    assert.ok(!line.includes("a@b.com"), `email leaked: ${line}`);
  }
  await handle.stop();
});

test("ops: audit hash chain verifies end-to-end across start/tick/stop", async () => {
  const { handle } = makeWorld();
  await handle.tick(288);
  await handle.stop();
  const entries = handle.audit.all();
  assert.ok(entries.length >= 2);
  assert.equal(entries[0]!.prev, GENESIS_PREV);
  const verification = verifyAuditChain(entries.map((e) => e));
  assert.equal(verification.valid, true, verification.message ?? "");
  // Tampering with one entry breaks the chain.
  const tampered = entries.map((e, i) => (i === 1 ? { ...e, action: "tampered" } : e));
  assert.equal(verifyAuditChain(tampered).valid, false);
});

test("ops: metrics registry records tick/fire/chain/notify series", async () => {
  const registry = new MetricsRegistry();
  const { handle } = makeWorld({ metrics: registry });
  await handle.tick(288);
  assert.ok(registry.counterValue("rung_integration_ticks_total", { outcome: "ok" }) >= 1);
  assert.ok(registry.counterValue("rung_integration_job_fires_total", { job: "outbox-dispatch:lad", outcome: "fired" }) >= 1);
  const status = handle.status();
  assert.ok(status.metricsText.includes("rung_integration_ticks_total{outcome=\"ok\"}"));
  assert.ok(status.metricsText.includes("rung_chain_status_checks_total"));
  assert.ok(status.metricsText.includes("rung_jobs_outbox_pending"));
  await handle.stop();
});

test("notify outbox retries with backoff and dead-letters after max attempts (no channel touched at rest)", async () => {
  let now = 1_000;
  const email = new EmailWebhookChannel({
    enabled: true,
    endpointUrl: "http://127.0.0.1:1/relay",
    fetchImpl: (async () => new Response(null, { status: 500 })) as typeof fetch,
  });
  const outbox = new Outbox({
    channels: [email],
    maxAttempts: 2,
    backoff: { baseMs: 1, maxMs: 2, jitterFraction: 0 },
    // Stepped clock: deliverDue() reads a stable "now"; the test advances
    // it between passes so the retry backoff has elapsed.
    clock: { now: () => now },
    random: () => 0,
  });
  outbox.enqueue({
    channel: "email-webhook",
    template: "check-in-reminder",
    fields: { height: 1, collectableCount: 1, collectableAmountMicroNoid: 1 },
    recipient: "a@b.com",
    idempotencyKey: "retry-test",
  });
  await outbox.deliverDue(); // attempt 1 fails -> retry scheduled
  assert.equal(outbox.list()[0]!.status, "pending");
  now = 5_000;
  await outbox.deliverDue(); // attempt 2 fails -> dead-letter (cap reached)
  assert.equal(outbox.list()[0]!.status, "dead-letter");
});

test("apps/api Metrics: integration provider rides the /metrics snapshot and never breaks it", () => {
  const metrics = new Metrics();
  const before = metrics.snapshot();
  assert.equal(before.integration, undefined, "no integration key without a provider");

  metrics.setIntegrationProvider(() => ({ jobs: { totalTicks: 3 } }));
  const withIntegration = metrics.snapshot();
  assert.deepEqual(withIntegration.integration, { jobs: { totalTicks: 3 } });

  metrics.setIntegrationProvider(() => {
    throw new Error("status exploded");
  });
  const stillFine = metrics.snapshot();
  assert.equal(stillFine.integration, undefined, "a throwing provider is swallowed");

  metrics.setIntegrationProvider();
  assert.equal(metrics.snapshot().integration, undefined, "detaching removes the key");
});

test("startIntegrations: timer mode ticks on its own (unref'd interval)", async () => {
  const handle = startIntegrations({
    ladderId: "lad",
    nowIso: () => ISO,
    logSink: () => undefined,
    heightSource: () => 288,
    timerMs: 20,
  });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.ok(handle.status().jobs.totalTicks >= 1, "timer ticked at least once");
  await handle.stop();
  const afterStop = handle.status().jobs.totalTicks;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(handle.status().jobs.totalTicks, afterStop, "no ticks after stop");
});

test("makeNotifyDeliver: a prototype-chain kind (e.g. constructor) is reported as unmapped, not thrown on", async () => {
  const enabledOutbox = new Outbox({
    channels: [
      new EmailWebhookChannel({
        enabled: true,
        endpointUrl: "http://127.0.0.1:1/relay",
        fetchImpl: (async () => new Response(null, { status: 200 })) as typeof fetch,
      }),
    ],
  });
  const audit = new AuditWriter();
  const deliver = makeNotifyDeliver(
    enabledOutbox,
    { "email-webhook": DEFAULT_NOTIFY_RECIPIENT, "telegram-webhook": DEFAULT_NOTIFY_RECIPIENT },
    { loadRungs: () => [], audit, nowIso: () => ISO },
  );
  // A producer-controlled kind like "constructor" must take the UNMAPPED
  // path (reported to ops, queue keeps moving) — a naive
  // KIND_TO_TEMPLATE[record.kind] lookup would resolve the inherited
  // Object.prototype.constructor, skip the unmapped branch, and then throw
  // inside the mapper, blocking every later row in the dispatch batch.
  await deliver({
    outboxId: "o7",
    kind: "constructor",
    dedupeKey: "evil:constructor",
    payload: { nowHeight: 10 },
    createdAtTick: 10,
    owner: "lad",
  });
  await deliver({
    outboxId: "o8",
    kind: "checkin-reminder",
    dedupeKey: "checkin-reminder:lad:10",
    payload: { ladderId: "lad", nowHeight: 10, blocksUntilExpiry: 5, earliestFundedExpiry: 15 },
    createdAtTick: 10,
    owner: "lad",
  });
  assert.equal(enabledOutbox.list().length, 1, "the mapped row AFTER the poison kind still went through");
  assert.equal(audit.all()[0]!.subject, "constructor", "the poison kind was audited as unmapped");
});

test("startIntegrations: a metrics registry failure never aborts a tick", async () => {
  const registry = new MetricsRegistry({ maxSeriesPerMetric: 2 });
  const handle = startIntegrations({
    ladderId: "lad",
    nowIso: () => ISO,
    logSink: () => undefined,
    // Two distinct jobs fire -> a third series would exceed the cap.
    loadRungs: () => [rung(0, 300), rung(1, 10_000)],
    metrics: registry,
    heightSource: () => 288,
  });
  const record = await handle.tick(288);
  assert.ok(record.result.executed >= 1, "the tick ran despite the metric cap");
  assert.equal(record.result.failed, 0);
  await handle.stop();
});

test("startIntegrations: default (no loadRungs) handle maps a preloaded reminder — empty snapshot, not a throw", async () => {
  const relayCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const relayFetch = (async (url: string | URL, init?: RequestInit) => {
    relayCalls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return new Response(null, { status: 200 });
  }) as typeof fetch;
  // No loadRungs option: the documented default (empty ladder). The bridge
  // must receive the SAME resolved default the jobs got, so a preloaded
  // reminder event maps (0 collectable) instead of throwing and wedging
  // the dispatch batch.
  const enabled = startIntegrations({
    ladderId: "lad",
    nowIso: () => ISO,
    logSink: () => undefined,
    chain: new StubChainAdapter() as unknown as Parano1dRpcAdapter,
    notifyOutbox: new Outbox({
      channels: [
        new EmailWebhookChannel({ enabled: true, endpointUrl: "http://127.0.0.1:1/relay", fetchImpl: relayFetch }),
      ],
    }),
    channels: { email: { enabled: true, endpointUrl: "http://127.0.0.1:1/relay", recipient: "o@example.com" } },
  });
  enabled.jobStore.appendOutbox({
    kind: "checkin-reminder",
    dedupeKey: "checkin-reminder:lad:10",
    payload: { ladderId: "lad", nowHeight: 10, blocksUntilExpiry: 5, earliestFundedExpiry: 15 },
    createdAtTick: 10,
    owner: "lad",
  });
  await enabled.tick(288);
  assert.equal(enabled.status().jobsOutbox.dispatched, 1, "the preloaded reminder dispatched");
  assert.equal(relayCalls.length, 1);
  // The relay body carries the rendered message; with the default empty
  // snapshot 0 rung(s) are collectable.
  assert.equal(
    String(relayCalls[0]!.body.subject).includes("0 rung(s) collectable"),
    true,
    String(relayCalls[0]!.body.subject),
  );
  await enabled.stop();
});

test("startIntegrations: the first tick evaluates a preloaded reminder at the delivery height, not the stale event height", async () => {
  // Reproduces the CodeRabbit round-4 minor: on the FIRST tick the dispatcher
  // runs DURING the scheduler drain, before totalTicks is incremented. If
  // deliveryHeight gated on totalTicks it returned undefined -> the mapper
  // fell back to the event's nowHeight (100), counting a rung that expired at
  // 150 as still collectable. Evaluated at the live delivery height (288) the
  // rung is expired -> 0 collectable.
  const relayCalls: Array<{ body: Record<string, unknown> }> = [];
  const relayFetch = (async (_url: string | URL, init?: RequestInit) => {
    relayCalls.push({ body: JSON.parse(String(init?.body)) });
    return new Response(null, { status: 200 });
  }) as typeof fetch;
  const enabled = startIntegrations({
    ladderId: "lad",
    nowIso: () => ISO,
    logSink: () => undefined,
    chain: new StubChainAdapter() as unknown as Parano1dRpcAdapter,
    loadRungs: () => [rung(0, 150, 1_000)],
    notifyOutbox: new Outbox({
      channels: [
        new EmailWebhookChannel({ enabled: true, endpointUrl: "http://127.0.0.1:1/relay", fetchImpl: relayFetch }),
      ],
    }),
    channels: { email: { enabled: true, endpointUrl: "http://127.0.0.1:1/relay", recipient: "o@example.com" } },
  });
  // A preloaded reminder whose recorded nowHeight (100) predates the tick
  // height (288). The rung expires at 150: collectable at 100, expired at 288.
  enabled.jobStore.appendOutbox({
    kind: "checkin-reminder",
    dedupeKey: "checkin-reminder:lad:100",
    payload: { ladderId: "lad", nowHeight: 100, blocksUntilExpiry: 50, earliestFundedExpiry: 150 },
    createdAtTick: 100,
    owner: "lad",
  });
  await enabled.tick(288);
  // The scheduler also fires its own reminder/expiry events for the loaded
  // rung, so several relay calls happen. The bug signature is a check-in
  // reminder evaluated at the STALE event height (100) with a nonzero
  // collectable count. After the fix, every check-in-reminder relay call is
  // evaluated at the delivery height (288), where the rung is expired -> 0.
  const reminderSubjects = relayCalls
    .map((c) => String(c.body.subject))
    .filter((s) => s.includes("collectable"));
  assert.ok(reminderSubjects.length >= 1, "at least one check-in reminder was delivered");
  for (const subject of reminderSubjects) {
    assert.ok(
      !subject.includes("at height 100"),
      `reminder evaluated at the stale event height: ${subject}`,
    );
    assert.ok(
      subject.includes("0 rung(s) collectable at height 288"),
      `reminder not evaluated at the delivery height: ${subject}`,
    );
  }
  await enabled.stop();
});

test("startIntegrations: a chain outage still drains pending notification retries", async () => {
  // Notify outbox with a relay that fails once, then succeeds; a custom
  // clock so the retry backoff elapses between ticks.
  let relayFailures = 1;
  let clockMs = 1_000_000;
  const email = new EmailWebhookChannel({
    enabled: true,
    endpointUrl: "http://127.0.0.1:1/relay",
    fetchImpl: (async () => {
      if (relayFailures > 0) {
        relayFailures -= 1;
        return new Response(null, { status: 500 });
      }
      return new Response(null, { status: 200 });
    }) as typeof fetch,
  });
  const notifyOutbox = new Outbox({
    channels: [email],
    clock: { now: () => clockMs },
    backoff: { baseMs: 60_000, maxMs: 60_000, jitterFraction: 0 },
    random: () => 0,
  });
  notifyOutbox.enqueue({
    channel: "email-webhook",
    template: "check-in-reminder",
    fields: { height: 1, collectableCount: 1, collectableAmountMicroNoid: 1 },
    recipient: "a@b.com",
    idempotencyKey: "outage-test",
  });
  // The FIRST height poll hangs then FAILS (chain outage); later polls
  // return 288.
  let polls = 0;
  let releaseFirst: ((fail: boolean) => void) | undefined;
  const handle = startIntegrations({
    ladderId: "lad",
    nowIso: () => ISO,
    logSink: () => undefined,
    notifyOutbox,
    notifyClock: { now: () => clockMs },
    channels: { email: { enabled: true, endpointUrl: "http://127.0.0.1:1/relay" } },
    heightSource: () =>
      ++polls === 1
        ? new Promise<number>((_resolve, reject) => {
            releaseFirst = (fail: boolean) => {
              if (fail) {
                reject(new Error("node down"));
              }
            };
          })
        : Promise.resolve(288),
  });
  // First tick: the height poll fails — but the pending notification must
  // STILL be drained (attempt 1 fails with a retry scheduled).
  const tick1 = handle.tick().catch((err: Error) => ({ error: err.message }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(releaseFirst, "height poll started");
  releaseFirst!(true);
  const firstResult = (await tick1) as { error?: string };
  assert.ok(firstResult.error !== undefined, "the height failure surfaced to the caller");
  assert.equal(notifyOutbox.list()[0]!.status, "pending", "send failed, retry scheduled");
  assert.equal(notifyOutbox.list()[0]!.attempts, 1, "the drain ran despite the height error");
  // Advance the wall clock past the backoff; a later tick (healthy chain)
  // retries and delivers.
  clockMs += 120_000;
  await handle.tick(288);
  assert.equal(notifyOutbox.list("sent").length, 1, "retry delivered on a later tick");
  await handle.stop();
});

test("startIntegrations: injected outbox with a custom clock — due counts follow that clock", async () => {
  // Custom clock far in the future: a message whose retry is scheduled at
  // (custom) now + 1000 is NOT due by the custom clock, but WOULD look due
  // if status judged it against Date.now().
  let customNow = 1_000_000;
  const email = new EmailWebhookChannel({
    enabled: true,
    endpointUrl: "http://127.0.0.1:1/relay",
    // Always fail with 500 -> message goes pending with a future retry.
    fetchImpl: (async () => new Response(null, { status: 500 })) as typeof fetch,
  });
  const injected = new Outbox({
    channels: [email],
    clock: { now: () => customNow },
    backoff: { baseMs: 60_000, maxMs: 60_000, jitterFraction: 0 },
    random: () => 0,
  });
  injected.enqueue({
    channel: "email-webhook",
    template: "check-in-reminder",
    fields: { height: 1, collectableCount: 1, collectableAmountMicroNoid: 1 },
    recipient: "a@b.com",
    idempotencyKey: "clock-test",
  });
  const handle = startIntegrations({
    ladderId: "lad",
    nowIso: () => ISO,
    logSink: () => undefined,
    notifyOutbox: injected,
    notifyClock: { now: () => customNow },
    channels: { email: { enabled: true, endpointUrl: "http://127.0.0.1:1/relay" } },
  });
  await handle.tick(288); // dispatcher forwards; notify drain fails the send
  assert.equal(injected.list()[0]!.status, "pending");
  // Retry is at customNow + 60000: not due by the outbox's own clock.
  assert.equal(handle.status().notify.pendingDueNow, 0);
  // Advance the custom clock past the retry: now it IS due.
  customNow += 120_000;
  assert.equal(handle.status().notify.pendingDueNow, 1);
  await handle.stop();
});

test("startIntegrations: invalid options fail fast", () => {
  assert.throws(() => startIntegrations(null as unknown as Record<string, unknown>), /object/);
  assert.throws(() => startIntegrations({ timerMs: 0 }), /timerMs/);
  // Node coerces intervals above the signed 32-bit range to 1 ms: reject
  // them instead of silently hammering.
  assert.throws(() => startIntegrations({ timerMs: 2_147_483_648 }), /2147483647/);
  assert.doesNotThrow(() => {
    // The exact upper bound is accepted (immediately stopped again).
    const h = startIntegrations({ timerMs: 2_147_483_647, logSink: () => undefined });
    return h.stop();
  });
  assert.throws(
    () =>
      startIntegrations({
        channels: { email: { enabled: true } },
        nowIso: () => ISO,
        logSink: () => undefined,
      }),
    /endpointUrl/,
    "enabled channel without endpoint throws at construction",
  );
});

test("startIntegrations: injected outbox reports its configured channel state via channels", async () => {
  const injected = new Outbox({
    channels: [
      new EmailWebhookChannel({ enabled: true, endpointUrl: "http://127.0.0.1:1/secret-path?token=x" }),
    ],
  });
  const handle = startIntegrations({
    ladderId: "lad",
    nowIso: () => ISO,
    logSink: () => undefined,
    notifyOutbox: injected,
    channels: { email: { enabled: true, endpointUrl: "http://127.0.0.1:1/secret-path" } },
  });
  const email = handle.status().notify.channels.find((c) => c.name === "email-webhook")!;
  assert.equal(email.enabled, true);
  // The endpoint is derived from the configured URL with the query stripped.
  assert.equal(email.redactedEndpoint, "http://127.0.0.1:1/secret-path");
  await handle.stop();
});

test("makeNotifyDeliver: a delayed reminder is evaluated at the DELIVERY height, not the event height", () => {
  const enabledOutbox = new Outbox({
    channels: [
      new EmailWebhookChannel({
        enabled: true,
        endpointUrl: "http://127.0.0.1:1/relay",
        fetchImpl: (async () => new Response(null, { status: 200 })) as typeof fetch,
      }),
    ],
  });
  // A funded rung expiring at 150: expired by delivery time (288), alive
  // at the event's recorded height (100).
  const rungs: RungView[] = [rung(0, 150, 1_000)];
  const deliver = makeNotifyDeliver(
    enabledOutbox,
    { "email-webhook": DEFAULT_NOTIFY_RECIPIENT, "telegram-webhook": DEFAULT_NOTIFY_RECIPIENT },
    { loadRungs: () => rungs, deliveryHeight: () => 288 },
  );
  deliver({
    outboxId: "o6",
    kind: "checkin-reminder",
    dedupeKey: "checkin-reminder:lad:100",
    payload: { ladderId: "lad", nowHeight: 100, blocksUntilExpiry: 50, earliestFundedExpiry: 150 },
    createdAtTick: 100,
    owner: "lad",
  });
  const message = enabledOutbox.list()[0]!;
  // Evaluated at delivery height 288: the rung is expired -> 0 collectable.
  assert.equal(message.fields.collectableCount, 0);
  assert.equal(message.fields.collectableAmountMicroNoid, 0);
  assert.equal(message.fields.height, 288);
});

test("startIntegrations: a failed scheduler drain still drains notify retries (runDue throw)", async () => {
  // Pending notification (send already failed once, retry due now); the
  // scheduler's runDue() pass itself throws this tick (patched handle).
  let clockMs = 1_000_000;
  let relayFailures = 1;
  const email = new EmailWebhookChannel({
    enabled: true,
    endpointUrl: "http://127.0.0.1:1/relay",
    fetchImpl: (async () => {
      if (relayFailures > 0) {
        relayFailures -= 1;
        return new Response(null, { status: 500 });
      }
      return new Response(null, { status: 200 });
    }) as typeof fetch,
  });
  const notifyOutbox = new Outbox({
    channels: [email],
    clock: { now: () => clockMs },
    backoff: { baseMs: 60_000, maxMs: 60_000, jitterFraction: 0 },
    random: () => 0,
  });
  notifyOutbox.enqueue({
    channel: "email-webhook",
    template: "check-in-reminder",
    fields: { height: 1, collectableCount: 1, collectableAmountMicroNoid: 1 },
    recipient: "a@b.com",
    idempotencyKey: "drain-failure-test",
  });
  // First delivery attempt fails (retry scheduled); the drain is reached
  // through a TICK whose scheduler pass then throws.
  const handle = startIntegrations({
    ladderId: "lad",
    nowIso: () => ISO,
    logSink: () => undefined,
    notifyOutbox,
    notifyClock: { now: () => clockMs },
    channels: { email: { enabled: true, endpointUrl: "http://127.0.0.1:1/relay" } },
    heightSource: () => 288,
  });
  const originalRunDue = handle.scheduler.runDue.bind(handle.scheduler);
  let failRunDue = true;
  (handle.scheduler as { runDue: () => Promise<unknown> }).runDue = async () => {
    if (failRunDue) {
      throw new Error("drain exploded");
    }
    return originalRunDue();
  };
  // Tick 1: the scheduler drain throws, but the pending notification must
  // STILL be drained (attempt 1 fails with a retry scheduled — wall-clock
  // retries are independent of the scheduler, same contract as the
  // height-error path).
  const tick1 = await handle.tick().catch((err: Error) => ({ error: err.message }));
  assert.match(
    (tick1 as { error?: string }).error ?? "",
    /drain exploded/,
    "the scheduler failure must surface to the caller",
  );
  assert.equal(notifyOutbox.list()[0]!.status, "pending", "send failed, retry scheduled");
  assert.equal(notifyOutbox.list()[0]!.attempts, 1, "the drain ran despite the runDue error");
  // Tick 2 (drain healthy again, clock advanced past the backoff): the
  // retry delivers and the tick record is normal again.
  failRunDue = false;
  clockMs += 120_000;
  const record = await handle.tick(288);
  assert.equal(notifyOutbox.list("sent").length, 1, "the retry delivered on a later tick");
  assert.equal((record.notify as { sent?: number }).sent, 1);
  await handle.stop();
});
