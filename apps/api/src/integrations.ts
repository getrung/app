/**
 * Integration services for the Rung API: the start/stop wiring that turns
 * the lane packages into one running subsystem the server can import.
 *
 * Four subsystems behind a single handle:
 *
 *  - JOBS: a deterministic {@link Scheduler} (packages/jobs) running the
 *    four Rung jobs for one ladder — check-in reminder, expiry watcher,
 *    recoverable-rung detector and outbox dispatcher. The scheduler clock
 *    ticks are BLOCK HEIGHTS fed by the configured height source (never a
 *    wall clock), so driving the handle is deterministic and testable.
 *  - NOTIFY: a packages/notify {@link Outbox} that jobs-outbox events are
 *    forwarded into by the dispatcher's deliver hook. Both webhook
 *    channels are DISABLED BY DEFAULT and fail closed: an enqueue against
 *    a disabled channel throws, the dispatcher leaves the row
 *    undispatched and stops the batch (in-order retry on a later tick) —
 *    no event is dropped and nothing is ever sent unconfigured.
 *  - OPS: a {@link StructuredLogger} (secret/PII redaction before the
 *    sink), an {@link AuditWriter} hash-chained audit log recording the
 *    lifecycle (start/stop, failed fires, unmapped events), and a
 *    {@link MetricsRegistry} with a Prometheus text export.
 *  - CHAIN: a read-only {@link Parano1dRpcAdapter} used ONLY for status:
 *    the default height source, the chain readiness probe and the metrics
 *    snapshot. The loopback-only policy lives inside the adapter; no spend
 *    intent is ever built and this module has no broadcast path at all.
 *
 * Everything is injectable so tests run fully offline: no network, no
 * mainnet, no signing. The default chain adapter points at the loopback
 * node endpoint and fails SOFT on connection errors — the status reports
 * the error and the rest of the subsystem keeps ticking.
 */
import { ManualClock } from "../../../packages/jobs/src/clock.ts";
import { InMemoryJobStore, type JobStore } from "../../../packages/jobs/src/store.ts";
import { Scheduler, type RunDueResult } from "../../../packages/jobs/src/scheduler.ts";
import {
  createRungJobs,
  type RungJobPorts,
  type RungJobsOptions,
} from "../../../packages/jobs/src/jobs.ts";
import type { OutboxDeliver } from "../../../packages/jobs/src/outbox.ts";
import type { OutboxRecord } from "../../../packages/jobs/src/store.ts";
import type { RungView } from "../../../packages/jobs/src/domain.ts";
import {
  EmailWebhookChannel,
  TelegramWebhookChannel,
  type Channel,
  type ChannelName,
} from "../../../packages/notify/src/channels.ts";
import {
  Outbox,
  type DeliverDueSummary,
  type MessageStatus,
} from "../../../packages/notify/src/outbox.ts";
import { AuditWriter } from "../../../packages/ops/src/audit.ts";
import { MetricsRegistry } from "../../../packages/ops/src/metrics.ts";
import { StructuredLogger } from "../../../packages/ops/src/logger.ts";
import { redactValue } from "../../../packages/ops/src/redact.ts";
import {
  buildHealthReport,
  runReadinessChecks,
  type HealthReport,
  type ReadinessAggregate,
} from "../../../packages/ops/src/health.ts";
import {
  Parano1dRpcAdapter,
  isLoopbackHost,
  type ChainInfo,
} from "../../../packages/chain/src/rpc-adapter.ts";
import { ChainError } from "../../../packages/chain/src/errors.ts";

/** Recipient used for a channel when the caller does not configure one. */
export const DEFAULT_NOTIFY_RECIPIENT = "owner@rung.local";

/** Default ops service name stamped on every log line and audit entry. */
export const DEFAULT_SERVICE_NAME = "rung-api";

/**
 * Kinds the default mapper forwards into the notify outbox, with the
 * (channel, template) they map onto. Only FAITHFUL mappings are listed:
 * notify templates validate every field and reject undeclared ones, so an
 * event kind whose payload cannot fill a template without guessing is NOT
 * forwarded — it is reported to ops instead (see KIND_TO_TEMPLATE).
 */
const KIND_TO_TEMPLATE: Record<string, { channel: ChannelName; template: string }> = {
  "checkin-reminder": { channel: "email-webhook", template: "check-in-reminder" },
  "rung-expired": { channel: "email-webhook", template: "rung-expiring" },
};

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** Configuration for one notify channel. */
export interface NotifyChannelOptions {
  /** Default false: the channel stays disabled and rejects every enqueue. */
  readonly enabled?: boolean;
  /** Relay endpoint; REQUIRED when enabled is true (validated fail-closed). */
  readonly endpointUrl?: string;
  /** Recipient used for events forwarded to this channel. */
  readonly recipient?: string;
}

/** Configuration for {@link startIntegrations}. Every field is optional. */
export interface IntegrationsOptions {
  /** Ladder id the four jobs are registered for. Default "default". */
  readonly ladderId?: string;
  /** Rung snapshot source the jobs evaluate. Default: an empty ladder. */
  readonly loadRungs?: () => readonly RungView[];
  /** Job store port. Default: in-memory (process-local). */
  readonly jobStore?: JobStore;
  /**
   * Height source for scheduler ticks (block heights). Default: the chain
   * adapter's read-only getChainInfo; pass a plain function for offline
   * tests. A source that moves backwards or returns a non-height fails the
   * tick (fail closed — it can never rewind the schedule).
   */
  readonly heightSource?: () => Promise<number> | number;
  /** Chain adapter override (tests inject a stub). Default: loopback RPC. */
  readonly chain?: Parano1dRpcAdapter;
  /**
   * Notify outbox override. Default: built from `channels` below. When
   * injecting an outbox, keep `channels` in sync with its actual channel
   * configuration — the Outbox exposes no channel map, so status reports
   * are derived from `channels` for the injected case. If the injected
   * outbox runs a CUSTOM clock, pass the same clock as `notifyClock` so
   * status "due now" counts are judged by the outbox's own time.
   */
  readonly notifyOutbox?: Outbox;
  /**
   * Clock shared with an injected notify outbox (ms domain). Default: the
   * built outbox's system clock semantics (Date.now()).
   */
  readonly notifyClock?: { now(): number };
  /**
   * Notify channel configuration. Default: both channels disabled
   * (fail-closed; forwarded events stay queued in the jobs outbox until
   * delivery is configured). Enabling a channel REQUIRES an endpointUrl —
   * the channel constructor throws otherwise.
   */
  readonly channels?: { email?: NotifyChannelOptions; telegram?: NotifyChannelOptions };
  /** Recipient for events when a channel does not set one. */
  readonly notifyRecipient?: string;
  /**
   * Extra delivery hook run BEFORE the notify forward for every event
   * (mapped and unmapped kinds alike). Throwing blocks the row (fail
   * closed). Use to mirror events into test doubles or other sinks.
   */
  readonly onOutboxEvent?: OutboxDeliver;
  /** Structured logger override. Default: redacting logger on stdout. */
  readonly logger?: StructuredLogger;
  /** Log sink override for the default logger (tests capture lines). */
  readonly logSink?: (line: string) => void;
  /** Minimum log level. Default "info". */
  readonly logLevel?: "debug" | "info" | "warn" | "error";
  /** Audit writer override. Default: a fresh in-memory hash chain. */
  readonly audit?: AuditWriter;
  /** ISO-UTC timestamp source for audit/health (tests pin it). */
  readonly nowIso?: () => string;
  /** Metrics registry override. Default: fresh registry, pre-registered. */
  readonly metrics?: MetricsRegistry;
  /** Service name for logs/health/audit actor. Default "rung-api". */
  readonly service?: string;
  /** Job fire intervals in ticks (blocks); see createRungJobs defaults. */
  readonly intervals?: RungJobsOptions["intervals"];
  /** Reminder lead window in blocks. Default 1440. */
  readonly leadBlocks?: number;
  /** Recoverable detector horizon in blocks. Default 2880. */
  readonly recoverableHorizonBlocks?: number;
  /** Max events per dispatch pass. Default 64. */
  readonly outboxMaxBatch?: number;
  /**
   * Wall-clock timer interval in ms. Default: NONE — fully manual driving
   * via {@link IntegrationsHandle.tick}. The timer only triggers ticks;
   * heights still come from the height source.
   */
  readonly timerMs?: number;
  /** Per-call chain RPC timeout for the default height source (ms). */
  readonly chainTimeoutMs?: number;
}

// ---------------------------------------------------------------------------
// Status shapes
// ---------------------------------------------------------------------------

/** Per-channel view for status. */
export interface NotifyChannelStatus {
  readonly name: ChannelName;
  readonly enabled: boolean;
  readonly recipient: string;
  /** Origin + path only (query stripped); null when unconfigured. */
  readonly redactedEndpoint: string | null;
}

/** Notify outbox status. */
export interface NotifyStatus {
  readonly channels: readonly NotifyChannelStatus[];
  readonly messagesByStatus: Record<MessageStatus, number>;
  /** Pending messages claimable right now (nextAttemptAtMs <= now). */
  readonly pendingDueNow: number;
}

/** One registered scheduler job's snapshot. */
export interface SchedulerJobStatus {
  readonly jobId: string;
  readonly nextDueAt: number | null;
}

/** Jobs subsystem status. */
export interface JobsStatus {
  /** Current tick (block height) the scheduler has been advanced to. */
  readonly tick: number;
  readonly registeredJobs: readonly SchedulerJobStatus[];
  readonly lastTick: TickRecord | undefined;
  readonly totalTicks: number;
  readonly executedFires: number;
  readonly failedFires: number;
}

/** Chain status (read-only; the adapter cannot sign, spend or broadcast). */
export interface ChainStatus {
  /** Endpoint the adapter talks to (loopback-only policy enforced inside). */
  readonly endpoint: string;
  /** True when the endpoint host is loopback. */
  readonly loopback: boolean;
  /** True when the LAST poll succeeded. */
  readonly ok: boolean;
  readonly height: number | undefined;
  readonly error: string | undefined;
}

/** Aggregate status of every integration subsystem. */
export interface IntegrationsStatus {
  readonly service: string;
  readonly running: boolean;
  readonly uptimeMs: number;
  readonly jobs: JobsStatus;
  readonly notify: NotifyStatus;
  /** The jobs outbox (event records, distinct from the notify outbox). */
  readonly jobsOutbox: { pending: number; dispatched: number };
  readonly chain: ChainStatus;
  readonly audit: { length: number; head: string };
  /** Prometheus text export of the integration metrics. */
  readonly metricsText: string;
}

/** Record of the most recent completed tick. */
export interface TickRecord {
  readonly tick: number;
  readonly ranAtMs: number;
  readonly result: {
    executed: number;
    failed: number;
    contended: number;
    aborted: number;
  };
  /** Notify drain outcome for this tick. */
  readonly notify: DeliverDueSummary | { error: string };
}

// ---------------------------------------------------------------------------
// Metrics (Prometheus text via packages/ops)
// ---------------------------------------------------------------------------

const METRIC_DEFS = [
  {
    name: "rung_integration_ticks_total",
    kind: "counter" as const,
    help: "Integration scheduler ticks by outcome",
    labels: ["outcome"],
  },
  {
    name: "rung_integration_job_fires_total",
    kind: "counter" as const,
    help: "Scheduler job fires by job id and outcome",
    labels: ["job", "outcome"],
  },
  {
    name: "rung_jobs_outbox_pending",
    kind: "gauge" as const,
    help: "Undispatched rows in the jobs outbox",
    labels: ["owner"],
  },
  {
    name: "rung_notify_messages",
    kind: "gauge" as const,
    help: "Notify outbox messages by status",
    labels: ["status"],
  },
  {
    name: "rung_integration_outbox_unmapped_total",
    kind: "counter" as const,
    help: "Outbox events reported to ops instead of notify (no faithful template)",
    labels: ["kind"],
  },
  {
    name: "rung_chain_status_checks_total",
    kind: "counter" as const,
    help: "Read-only chain status polls by outcome",
    labels: ["outcome"],
  },
  {
    name: "rung_chain_height",
    kind: "gauge" as const,
    help: "Last known chain height from the read-only status poll",
    labels: [],
  },
] as const;

/** Register every integration metric on a registry (idempotent). */
export function registerIntegrationMetrics(registry: MetricsRegistry): void {
  for (const def of METRIC_DEFS) {
    registry.register({ ...def });
  }
}

// ---------------------------------------------------------------------------
// Fail-closed notify bridge
// ---------------------------------------------------------------------------

/** Behavior knobs for {@link makeNotifyDeliver}. */
export interface NotifyDeliverOptions {
  /**
   * Rung snapshot source used to derive the check-in reminder's template
   * fields (collectable count/amount) at delivery time — the jobs outbox
   * payload carries only the earliest expiry, not the full totals.
   */
  readonly loadRungs?: () => readonly RungView[];
  /** Audit writer for lifecycle notes on unmapped events. */
  readonly audit?: AuditWriter;
  /** ISO-UTC source for audit entries. */
  readonly nowIso?: () => string;
  /** Structured logger for delivery outcomes. */
  readonly logger?: StructuredLogger;
  /** Metrics registry; the unmapped-event counter is incremented here. */
  readonly metrics?: MetricsRegistry;
  /**
   * Current block height at delivery time. Used for the collectable
   * calculation so a DELAYED reminder is evaluated against the height the
   * delivery happens at, never the stale height recorded in the event
   * payload (which could count an expired rung as still collectable).
   * When omitted, the mapper falls back to the event's recorded height.
   */
  readonly deliveryHeight?: () => number | undefined;
  /**
   * Extra hook run FIRST for every event (mapped and unmapped alike).
   * Throwing here blocks the row, same as a failed enqueue.
   */
  readonly mirror?: OutboxDeliver;
}

/**
 * Build the dispatcher deliver hook that forwards jobs-outbox events into
 * the notify outbox.
 *
 * Fail-closed contract:
 *  - a mapped kind whose enqueue throws (DISABLED channel, invalid
 *    recipient, bad fields) propagates the throw — the dispatcher leaves
 *    the row undispatched and stops the batch, so the event retries in
 *    order on a later tick and NOTHING is sent or dropped;
 *  - a kind with NO faithful template mapping (default: only
 *    "recoverable-rungs", whose aggregate payload cannot fill a per-rung
 *    template) is delivered to ops instead: audited, counted in metrics
 *    and (when provided) mirrored to `mirror`. It does NOT block the
 *    queue — a poison-pill row that can never be delivered would wedge
 *    every later event behind it.
 */
export function makeNotifyDeliver(
  outbox: Outbox,
  recipients: Readonly<Record<ChannelName, string>>,
  options: NotifyDeliverOptions = {},
): OutboxDeliver {
  return async (record: OutboxRecord): Promise<void> => {
    if (options.mirror !== undefined) {
      // The mirror is awaited: OutboxDeliver permits async hooks, and a
      // rejected mirror promise must fail the row (fail closed) BEFORE the
      // notify enqueue — not surface later as an unhandled rejection while
      // the dispatcher has already marked the row dispatched.
      await options.mirror(record);
    }
    // Own-property lookup ONLY: a naive KIND_TO_TEMPLATE[record.kind]
    // follows the prototype chain, so a producer-controlled kind like
    // "constructor" or "toString" would resolve to an inherited function,
    // bypass the unmapped-event branch, and then throw inside the mapper —
    // blocking every later row in the dispatch batch.
    const mapping = Object.prototype.hasOwnProperty.call(KIND_TO_TEMPLATE, record.kind)
      ? KIND_TO_TEMPLATE[record.kind]
      : undefined;
    if (mapping === undefined) {
      // Unmapped kind: report to ops, keep the queue moving. The audit append
      // is guarded: a broken AuditWriter must NOT reject this hook — under the
      // dispatcher contract a rejected deliver hook leaves the row undispatched
      // and stops the batch, so an audit failure here would wedge every later
      // row behind a "recoverable-rungs" event on every retry, defeating the
      // nonblocking unmapped-event path. The metrics increment is guarded for
      // the same reason; the logger is best-effort by construction.
      try {
        options.audit?.append({
          ts: (options.nowIso ?? defaultNowIso)(),
          kind: "lifecycle",
          actor: "integrations",
          action: "outbox.event_unmapped",
          subject: record.kind,
          outcome: "ok",
        });
      } catch (auditErr) {
        options.logger?.errorFrom("audit.append_failed", auditErr, {
          action: "outbox.event_unmapped",
          kind: record.kind,
        });
      }
      options.logger?.info("notify.event_unmapped", { kind: record.kind });
      try {
        options.metrics?.increment("rung_integration_outbox_unmapped_total", { kind: record.kind });
      } catch {
        // Metric series-cap exhaustion must not break the delivery path.
      }
      return;
    }
    const fields = mapTemplateFields(
      record,
      mapping.template,
      options.loadRungs,
      options.deliveryHeight?.(),
    );
    outbox.enqueue({
      channel: mapping.channel,
      template: mapping.template as Parameters<Outbox["enqueue"]>[0]["template"],
      fields,
      recipient: recipients[mapping.channel],
      idempotencyKey: record.dedupeKey,
    });
  };
}

/**
 * Map one outbox record's payload onto the template's EXACT declared
 * fields. Templates reject undeclared fields, so only the fields a
 * template accepts are picked, and only scalar (number/string) payload
 * values qualify — a missing required field throws (fail closed), it is
 * never guessed.
 */
function mapTemplateFields(
  record: OutboxRecord,
  template: string,
  loadRungs: (() => readonly RungView[]) | undefined,
  deliveryHeight: number | undefined,
): Record<string, number | string> {
  const p = record.payload;
  const scalar = (key: string): number | string | undefined => {
    const value = p[key];
    return typeof value === "number" || typeof value === "string" ? value : undefined;
  };
  if (template === "check-in-reminder") {
    // Derive the collectable totals from the CURRENT rung snapshot: the
    // reminder payload only carries the earliest expiry. A missing source
    // fails the row (fail closed) rather than sending a fabricated count.
    if (loadRungs === undefined) {
      throw new Error(
        "check-in-reminder cannot be mapped without a rung snapshot source (loadRungs)",
      );
    }
    const rungs = loadRungs();
    // The height of record is the delivery-time height (the tick the
    // dispatcher ran at), NOT the event's recorded nowHeight: a delayed
    // delivery must not pair a fresh snapshot with a stale height — that
    // would count an already-expired rung as still collectable. When the
    // caller supplies no delivery height (direct factory use), fall back
    // to the event's recorded height.
    const height =
      deliveryHeight !== undefined ? deliveryHeight : scalar("nowHeight");
    if (height === undefined || typeof height !== "number") {
      throw new Error(`outbox event ${record.kind} has no numeric height`);
    }
    // "Collectable" mirrors the check-in plan's rule (apps/api checkin.ts,
    // packages/core): the owner may collect a funded rung strictly BEFORE
    // its expiry; at/after expiry it is lost to the heir, so an expired
    // funded rung must NOT inflate the collectable totals.
    let count = 0;
    let amount = 0;
    for (const rung of rungs) {
      if (rung.status === "funded" && rung.expiryHeight > height) {
        count += 1;
        amount += rung.amountMicroNoid;
      }
    }
    // The label must be a STRING (the template's label kind rejects other
    // JsonValues); fall back through the owner tag, then a string-valued
    // ladderId, then empty — never a raw payload value.
    const ladderIdLabel = p.ladderId;
    const label =
      record.owner ??
      (typeof ladderIdLabel === "string" ? ladderIdLabel : "");
    return {
      height,
      collectableCount: count,
      collectableAmountMicroNoid: amount,
      label,
    };
  }
  if (template === "rung-expiring") {
    const height = scalar("nowHeight");
    const rungIndex = scalar("rungIndex");
    const expiryHeight = scalar("expiryHeight");
    const amount = scalar("amountMicroNoid");
    if (height === undefined || rungIndex === undefined || expiryHeight === undefined || amount === undefined) {
      throw new Error(`outbox event ${record.kind} payload does not satisfy the ${template} template`);
    }
    return { height, rungIndex, expiryHeight, amountMicroNoid: amount };
  }
  throw new Error(`no field mapper for template ${JSON.stringify(template)}`);
}

// ---------------------------------------------------------------------------
// The handle
// ---------------------------------------------------------------------------

/** A running integration subsystem. Create with {@link startIntegrations}. */
export interface IntegrationsHandle {
  /**
   * Advance to a block height and run everything due. Without an argument
   * the height comes from the configured height source. Heights must be
   * monotonic; a rewind throws (fail closed).
   */
  tick(height?: number): Promise<TickRecord>;
  /** Read-only chain status poll for readyz/metrics (never mutates). */
  chainStatus(): Promise<ChainStatus>;
  /** Snapshot of the whole subsystem. */
  status(): IntegrationsStatus;
  /** ops health report + readiness checks (jobs/notify/audit/chain). */
  readyz(): Promise<{ report: HealthReport; readiness: ReadinessAggregate }>;
  /** Stop the timer and wait for in-flight work. Terminal for this handle. */
  stop(): Promise<void>;
  /** The scheduler, for direct introspection by the host (advanced use). */
  readonly scheduler: Scheduler;
  /** The notify outbox (delivery side), for direct introspection. */
  readonly notifyOutbox: Outbox;
  /** The job store (jobs outbox rows live here). */
  readonly jobStore: JobStore;
  /** The audit writer (the host may append its own events). */
  readonly audit: AuditWriter;
  /** The metrics registry (the host may observe its own metrics). */
  readonly metrics: MetricsRegistry;
  /** The structured logger (the host may log through it). */
  readonly logger: StructuredLogger;
}

/**
 * Start the integration subsystem. Deterministic and offline by default:
 * with no options the jobs run on an in-memory store over an empty ladder,
 * both notify channels are disabled (fail closed), and ticks must be
 * driven manually — each tick pulls its height from the loopback chain
 * adapter, which fails soft when no node is running.
 */
export function startIntegrations(options: IntegrationsOptions = {}): IntegrationsHandle {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("integrations options must be an object");
  }
  const service = options.service ?? DEFAULT_SERVICE_NAME;
  const ladderId = options.ladderId ?? "default";
  const startedAtMs = Date.now();
  const chainTimeoutMs = options.chainTimeoutMs ?? 2_000;
  const nowIso = options.nowIso ?? defaultNowIso;

  // ---- ops: logger, audit, metrics ------------------------------------------
  const logger =
    options.logger ??
    new StructuredLogger({
      level: options.logLevel ?? "info",
      service,
      sink: options.logSink,
      baseFields: { component: "integrations", ladder: ladderId },
    });
  const audit = options.audit ?? new AuditWriter();
  const metrics = options.metrics ?? new MetricsRegistry();
  registerIntegrationMetrics(metrics);

  const auditAppend = (
    action: string,
    outcome: "ok" | "denied" | "error",
    subject?: string,
  ): void => {
    try {
      audit.append({ ts: nowIso(), kind: "lifecycle", actor: service, action, outcome, subject });
    } catch (err) {
      // A broken audit writer must not stop the subsystem: the failure is
      // logged and the chain head simply does not advance.
      logger.errorFrom("audit.append_failed", err, { action });
    }
  };

  // ---- chain: read-only adapter ----------------------------------------------
  const chain =
    options.chain ?? new Parano1dRpcAdapter({ timeoutMs: chainTimeoutMs });
  const chainEndpoint = chain.endpoint;
  let chainLoopback = false;
  try {
    chainLoopback = isLoopbackHost(new URL(chainEndpoint).hostname);
  } catch {
    chainLoopback = false;
  }
  const heightSource =
    options.heightSource ?? (async (): Promise<number> => (await chain.getChainInfo({ timeoutMs: chainTimeoutMs })).height);

  // ---- notify: outbox with fail-closed channels -------------------------------
  let builtChannels: readonly Channel[] | undefined;
  const notifyOutbox =
    options.notifyOutbox ??
    (() => {
      const email = new EmailWebhookChannel({
        enabled: options.channels?.email?.enabled === true,
        endpointUrl: options.channels?.email?.endpointUrl,
      });
      const telegram = new TelegramWebhookChannel({
        enabled: options.channels?.telegram?.enabled === true,
        endpointUrl: options.channels?.telegram?.endpointUrl,
      });
      builtChannels = [email, telegram];
      // Bridge notify's closed-shape log events onto the structured logger,
      // redacted: recipients/keys never appear in NotifyLogEvent, but the
      // bridge stays redaction-guarded so a future event shape cannot leak
      // through unreviewed.
      return new Outbox({
        channels: builtChannels,
        logger: (event) => {
          const { value } = redactValue({ ...event });
          logger.info(`notify.${event.event}`, value as Record<string, unknown>);
        },
      });
    })();
  const recipients: Record<ChannelName, string> = {
    "email-webhook":
      options.channels?.email?.recipient ?? options.notifyRecipient ?? DEFAULT_NOTIFY_RECIPIENT,
    "telegram-webhook":
      options.channels?.telegram?.recipient ?? options.notifyRecipient ?? DEFAULT_NOTIFY_RECIPIENT,
  };
  // The rung snapshot source is resolved ONCE and shared by BOTH consumers:
  // the jobs evaluate it and the notify bridge derives collectable totals
  // from it. Passing the raw option to the bridge would leave a default
  // configured handle unable to map reminders from a preloaded jobStore.
  const loadRungs = options.loadRungs ?? (() => []);
  const deliver = makeNotifyDeliver(notifyOutbox, recipients, {
    loadRungs,
    audit,
    nowIso,
    logger,
    metrics,
    // Undefined until the scheduler clock has ADVANCED for the current tick:
    // currentTick starts at 0, and judging a preloaded event against height 0
    // would count every rung as collectable. The advance flag is set BEFORE
    // the scheduler drains (runDue), so even the FIRST tick's dispatcher pass
    // sees the live tick height — using totalTicks here would be wrong: it is
    // incremented only AFTER the drain, so the first tick would fall back to
    // the event's stale nowHeight and count an expired-by-delivery rung as
    // collectable. With no tick yet, the event's own recorded nowHeight is the
    // best available time of record.
    deliveryHeight: () => (currentTickAdvanced ? currentTick : undefined),
    mirror: options.onOutboxEvent,
  });

  // ---- jobs: scheduler over the four Rung jobs ---------------------------------
  const jobStore = options.jobStore ?? new InMemoryJobStore();
  const clock = new ManualClock(0);
  const scheduler = new Scheduler({ clock, store: jobStore, holderId: "integrations" });
  const ports: RungJobPorts = {
    loadRungs,
    store: jobStore,
  };
  const specs = createRungJobs(ports, {
    ladderId,
    leadBlocks: options.leadBlocks,
    recoverableHorizonBlocks: options.recoverableHorizonBlocks,
    intervals: options.intervals,
    outboxMaxBatch: options.outboxMaxBatch,
    deliver,
  });
  for (const spec of specs) {
    scheduler.register(spec);
  }

  // ---- runtime state ------------------------------------------------------------
  let running = true;
  let currentTick = 0;
  // True once the scheduler clock has advanced (the current tick's height is
  // set). Distinct from totalTicks (completed ticks): the dispatcher runs
  // DURING the scheduler drain, before totalTicks is incremented, so the
  // deliveryHeight hook must look at this flag — not totalTicks — to expose
  // the live height on the first tick.
  let currentTickAdvanced = false;
  let totalTicks = 0;
  let executedFires = 0;
  let failedFires = 0;
  let lastTick: TickRecord | undefined;
  let lastChainStatus: ChainStatus | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  /** True while a timer-initiated tick is running or queued (coalescing). */
  let timerTickQueued = false;
  /** Clock shared with an injected notify outbox (undefined = Date.now()). */
  const notifyClock = options.notifyClock;
  /** Shared shutdown promise: concurrent stop() callers wait on the same run. */
  let shutdownPromise: Promise<void> | undefined;

  auditAppend("integrations.start", "ok", ladderId);
  logger.info("integrations.started", {
    ladder: ladderId,
    chainEndpoint,
    chainLoopback,
    notifyChannels: describeChannels(builtChannels, options.channels, recipients),
  });

  // Single-flight tick serialization: a tick runs end to end (height poll,
  // scheduler drain, notify drain) before the next one may start. Without
  // this, two timer firings could overlap — the second would advance the
  // shared scheduler clock while the first is mid-drain (a rejected
  // re-entrant runDue there, or worse, an overlapping dispatch pass on a
  // scheduler version without that guard).
  let tickChain: Promise<unknown> = Promise.resolve();
  let activeTicks = 0;
  let idleWaiters: Array<() => void> = [];

  /**
   * Metric helper: NEVER throws. A registry at its series cap (or any
   * other registry failure) must not abort a tick — the scheduler drain
   * and notify drain are the functional path; metrics are bookkeeping.
   * The failure is logged once per call site occurrence.
   */
  const metricSafe = (op: () => void, what: string): void => {
    try {
      op();
    } catch (err) {
      logger.errorFrom("metrics.update_failed", err, { what });
    }
  };

  /**
   * Drain the notify outbox: deliver everything due (and everything the
   * dispatcher just enqueued). Never throws — a drain failure is recorded
   * in the returned summary and logged. Notify retries are WALL-CLOCK
   * scheduled and independent of the chain, so this runs even when the
   * height poll failed (a chain outage must not stall pending retries).
   */
  const drainNotify = async (tick: number): Promise<DeliverDueSummary | { error: string }> => {
    try {
      const summary = await notifyOutbox.deliverDue();
      for (const status of ["pending", "sending", "sent", "dead-letter"] as const) {
        metricSafe(() => metrics.setGauge("rung_notify_messages", { status }, notifyOutbox.list(status).length), "notify_messages");
      }
      return summary;
    } catch (err) {
      logger.errorFrom("integrations.notify_drain_failed", err, { tick });
      return { error: err instanceof Error ? err.message : String(err) };
    }
  };

  const runTick = async (explicitHeight?: number): Promise<TickRecord> => {
    if (!running) {
      throw new Error("integrations are stopped; create a new handle to run again");
    }
    let tick: number;
    if (explicitHeight !== undefined) {
      if (!Number.isSafeInteger(explicitHeight) || explicitHeight < 0) {
        throw new TypeError("height must be a non-negative integer");
      }
      if (explicitHeight < currentTick) {
        // Heights never go backwards: a rewound height would re-derive
        // fires the execution records only partially protect. The notify
        // drain still runs first — pending retries are wall-clock
        // scheduled and independent of the chain (same reason as the
        // height-error path below).
        const err = new Error(`height moved backwards: ${String(explicitHeight)} < ${String(currentTick)}`);
        logger.errorFrom("integrations.tick_rejected", err, { height: explicitHeight });
        metricSafe(() => metrics.increment("rung_integration_ticks_total", { outcome: "rejected" }), "ticks_total.rejected");
        await drainNotify(currentTick);
        throw err;
      }
      tick = explicitHeight;
    } else {
      let height: number;
      try {
        height = await heightSource();
      } catch (err) {
        metricSafe(() => metrics.increment("rung_integration_ticks_total", { outcome: "height_error" }), "ticks_total.height_error");
        logger.errorFrom("integrations.height_source_failed", err, {});
        // The scheduler tick is skipped (no height -> no schedule advance),
        // but the notify outbox is INDEPENDENT of the chain: its pending
        // retries are wall-clock scheduled and must keep draining during a
        // chain outage. Drain without touching the scheduler clock, then
        // rethrow so the caller still sees the height failure.
        await drainNotify(currentTick);
        throw err instanceof Error ? err : new Error(String(err));
      }
      if (!Number.isSafeInteger(height) || height < 0) {
        const err = new TypeError(`height source returned a non-height: ${String(height)}`);
        logger.errorFrom("integrations.height_source_invalid", err, {});
        metricSafe(() => metrics.increment("rung_integration_ticks_total", { outcome: "height_error" }), "ticks_total.height_error");
        await drainNotify(currentTick);
        throw err;
      }
      if (height < currentTick) {
        const err = new Error(`height source moved backwards: ${String(height)} < ${String(currentTick)}`);
        logger.errorFrom("integrations.tick_rejected", err, { height });
        metricSafe(() => metrics.increment("rung_integration_ticks_total", { outcome: "rejected" }), "ticks_total.rejected");
        await drainNotify(currentTick);
        throw err;
      }
      tick = height;
    }

    currentTick = tick;
    currentTickAdvanced = true;
    clock.advanceTo(tick);
    const ranAtMs = Date.now();
    let result: RunDueResult;
    try {
      result = await scheduler.runDue();
    } catch (err) {
      metricSafe(() => metrics.increment("rung_integration_ticks_total", { outcome: "error" }), "ticks_total.error");
      logger.errorFrom("integrations.tick_failed", err, { tick });
      auditAppend("integrations.tick", "error", String(tick));
      // The notify drain runs even when the scheduler pass itself failed:
      // pending notify retries are wall-clock scheduled and independent of
      // the scheduler, so an unexpected runDue() failure must not stall
      // them behind a tick error (same contract as every other error path
      // in this function: the drain is bounded and never throws).
      await drainNotify(tick);
      throw err instanceof Error ? err : new Error(String(err));
    }
    executedFires += result.executed;
    failedFires += result.failed;
    for (const fire of result.fired) {
      metricSafe(() => metrics.increment("rung_integration_job_fires_total", { job: fire.jobId, outcome: "fired" }), "job_fires_total");
    }
    if (result.failed > 0) {
      auditAppend("integrations.tick", "error", `failed fires: ${String(result.failed)}`);
    }

    // Notify drain: deliver everything the dispatcher just enqueued (and
    // anything still pending). With the default disabled channels the
    // dispatcher never enqueued anything, so the summary is all zeros.
    const notifySummary = await drainNotify(tick);

    metricSafe(() => metrics.setGauge("rung_jobs_outbox_pending", { owner: ladderId }, countOutbox(jobStore, ladderId, false)), "outbox_pending");
    for (const status of ["pending", "sending", "sent", "dead-letter"] as const) {
      metricSafe(() => metrics.setGauge("rung_notify_messages", { status }, notifyOutbox.list(status).length), "notify_messages");
    }
    if (result.failed === 0 && result.aborted === 0) {
      metricSafe(() => metrics.increment("rung_integration_ticks_total", { outcome: "ok" }), "ticks_total.ok");
    } else {
      metricSafe(() => metrics.increment("rung_integration_ticks_total", { outcome: "job_failures" }), "ticks_total.job_failures");
    }

    totalTicks += 1;
    lastTick = {
      tick,
      ranAtMs,
      result: {
        executed: result.executed,
        failed: result.failed,
        contended: result.contended,
        aborted: result.aborted,
      },
      notify: notifySummary,
    };
    return lastTick;
  };

  /** Serialized entry point: ticks never overlap, start to finish. */
  const tickOnce = (explicitHeight?: number): Promise<TickRecord> => {
    const run = tickChain.then(() => {
      activeTicks += 1;
      return runTick(explicitHeight).finally(() => {
        activeTicks -= 1;
        if (activeTicks === 0) {
          const waiters = idleWaiters;
          idleWaiters = [];
          for (const waiter of waiters) {
            waiter();
          }
        }
      });
    });
    // The chain must not reject when a caller aborts their tick: later
    // ticks still queue behind the completed (settled) work.
    tickChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  if (options.timerMs !== undefined) {
    // Upper bound = Node's setInterval limit (signed 32-bit ms): a LARGER
    // value is silently coerced to a 1 ms interval by Node, which would
    // turn a "slow poll" into a hammer. Fail loudly instead.
    if (!Number.isSafeInteger(options.timerMs) || options.timerMs < 1 || options.timerMs > 2_147_483_647) {
      throw new TypeError("timerMs must be a positive integer <= 2147483647");
    }
    timer = setInterval(() => {
      // Coalesce timer firings: when a tick is still running (or queued),
      // this firing is DROPPED instead of chaining another queued tick.
      // Timer ticks carry no payload of their own (the height comes from
      // the height source at run time), so a skipped firing loses nothing —
      // the next firing re-polls the height — while an unbounded queue of
      // stale firings behind a stalled height source would grow memory and
      // run back-to-back make-up ticks. Manual handle.tick() calls are NOT
      // coalesced: a caller awaiting its own tick always gets one.
      if (timerTickQueued) {
        return;
      }
      timerTickQueued = true;
      tickOnce()
        .catch(() => undefined)
        .finally(() => {
          timerTickQueued = false;
        });
    }, options.timerMs);
    timer.unref?.();
  }

  const performStop = async (): Promise<void> => {
    running = false;
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
    // Wait for the whole tick lifecycle (scheduler drain AND notify
    // drain) to settle before recording completion: a tick that is
    // inside notifyOutbox.deliverDue() when stop() starts must finish,
    // or the handle could report shutdown with a notification request
    // still active and tick counters still moving.
    if (activeTicks > 0) {
      await new Promise<void>((resolve) => {
        idleWaiters.push(resolve);
      });
    }
    await scheduler.shutdown();
    auditAppend("integrations.stop", "ok", ladderId);
    logger.info("integrations.stopped", { ladder: ladderId, ticks: totalTicks });
  };

  const handle: IntegrationsHandle = {
    scheduler,
    notifyOutbox,
    jobStore,
    audit,
    metrics,
    logger,

    tick: (height?: number) => tickOnce(height),

    async chainStatus(): Promise<ChainStatus> {
      try {
        const info = await chain.getChainInfo({ timeoutMs: chainTimeoutMs });
        const status: ChainStatus = {
          endpoint: chainEndpoint,
          loopback: chainLoopback,
          ok: true,
          height: info.height,
          error: undefined,
        };
        lastChainStatus = status;
        metricSafe(() => metrics.increment("rung_chain_status_checks_total", { outcome: "ok" }), "chain_checks.ok");
        metricSafe(() => metrics.setGauge("rung_chain_height", {}, info.height), "chain_height");
        return status;
      } catch (err) {
        const message = describeChainError(err);
        const status: ChainStatus = {
          endpoint: chainEndpoint,
          loopback: chainLoopback,
          ok: false,
          height: undefined,
          error: message,
        };
        lastChainStatus = status;
        metricSafe(() => metrics.increment("rung_chain_status_checks_total", { outcome: "error" }), "chain_checks.error");
        return status;
      }
    },

    status(): IntegrationsStatus {
      const byStatus: Record<MessageStatus, number> = {
        pending: 0,
        sending: 0,
        sent: 0,
        "dead-letter": 0,
      };
      for (const message of notifyOutbox.list()) {
        byStatus[message.status] += 1;
      }
      let pendingDueNow = 0;
      // "Due now" is judged by the SAME clock the outbox schedules with:
      // an injected outbox may run a custom clock (tests do), and judging
      // its retry times against Date.now() would misreport them.
      const now = notifyClock?.now() ?? Date.now();
      for (const message of notifyOutbox.list("pending")) {
        if (message.nextAttemptAtMs <= now) {
          pendingDueNow += 1;
        }
      }
      return {
        service,
        running,
        uptimeMs: Math.max(0, Date.now() - startedAtMs),
        jobs: {
          tick: currentTick,
          registeredJobs: schedulerJobs(jobStore),
          lastTick,
          totalTicks,
          failedFires,
          executedFires,
        },
        notify: {
          channels: describeChannels(builtChannels, options.channels, recipients),
          messagesByStatus: byStatus,
          pendingDueNow,
        },
        jobsOutbox: {
          pending: countOutbox(jobStore, ladderId, false),
          dispatched: countOutbox(jobStore, ladderId, true),
        },
        chain: lastChainStatus ?? {
          endpoint: chainEndpoint,
          loopback: chainLoopback,
          ok: false,
          height: undefined,
          error: "not polled yet (call chainStatus())",
        },
        audit: audit.state(),
        metricsText: metrics.exportText(),
      };
    },

    async readyz() {
      const report = buildHealthReport({
        service,
        version: "integrations",
        ts: nowIso(),
      });
      const readiness = runReadinessChecks([
        () => {
          // Jobs: exactly the four Rung jobs must be registered.
          const rows = jobStore.listJobs().length;
          return rows === 4
            ? { status: "pass" as const }
            : { status: "fail" as const, detail: `expected 4 registered jobs, found ${rows}` };
        },
        () => {
          // Notify: disabled channels are the SAFE default (fail closed),
          // so only a dead-letter backlog degrades readiness.
          const dead = notifyOutbox.list("dead-letter").length;
          return dead === 0
            ? { status: "pass" as const }
            : { status: "warn" as const, detail: `${dead} dead-lettered notification(s)` };
        },
        () => {
          // Audit chain present.
          return audit.state().length > 0
            ? { status: "pass" as const }
            : { status: "fail" as const, detail: "audit chain is empty" };
        },
        () => {
          // Chain: the read-only status poll is OPTIONAL for readiness —
          // an offline node degrades to warn, it never blocks the API.
          const last = lastChainStatus;
          if (last === undefined) {
            return { status: "warn" as const, detail: "chain status not polled yet" };
          }
          return last.ok
            ? { status: "pass" as const }
            : { status: "warn" as const, detail: `chain unreachable: ${last.error ?? "unknown"}` };
        },
      ]);
      return { report, readiness };
    },

    stop(): Promise<void> {
      if (shutdownPromise === undefined) {
        shutdownPromise = performStop();
      }
      return shutdownPromise;
    },
  };

  return handle;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function defaultNowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function describeChainError(err: unknown): string {
  if (err instanceof ChainError) {
    return `${err.code}: ${err.message}`;
  }
  if (err instanceof Error) {
    return err.message;
  }
  try {
    return String(err);
  } catch {
    return "unprintable chain error";
  }
}

function describeChannels(
  built: readonly Channel[] | undefined,
  configured: IntegrationsOptions["channels"],
  recipients: Readonly<Record<ChannelName, string>>,
): NotifyChannelStatus[] {
  const names: readonly ChannelName[] = ["email-webhook", "telegram-webhook"];
  return names.map((name) => {
    const channel = built?.find((c) => c.name === name);
    if (channel !== undefined) {
      // Built by this module: the channel object itself is the truth.
      return {
        name,
        enabled: channel.enabled,
        recipient: recipients[name],
        redactedEndpoint: channel.redactedEndpoint,
      };
    }
    // Injected outbox (no channel objects available): report the state
    // derived from the caller's configuration — an injected outbox whose
    // channels differ from `channels` cannot be introspected (the notify
    // Outbox exposes no channel map), and the docs for the override
    // require keeping `channels` in sync with it.
    const option = name === "email-webhook" ? configured?.email : configured?.telegram;
    return {
      name,
      enabled: option?.enabled === true,
      recipient: recipients[name],
      redactedEndpoint: option?.enabled === true && option.endpointUrl !== undefined
        ? redactedOf(option.endpointUrl)
        : null,
    };
  });
}

/** Origin + path of a URL, query stripped (same shape the channels use). */
function redactedOf(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return null;
  }
}

function schedulerJobs(store: JobStore): SchedulerJobStatus[] {
  return store
    .listJobs()
    .map((row) => ({ jobId: row.jobId, nextDueAt: row.nextDueAt }))
    .sort((a, b) => a.jobId.localeCompare(b.jobId));
}

function countOutbox(store: JobStore, owner: string, dispatched: boolean): number {
  let count = 0;
  for (const record of store.listOutbox()) {
    if (record.owner !== owner) {
      continue;
    }
    const isDispatched = record.dispatchedAtTick !== undefined;
    if (isDispatched === dispatched) {
      count += 1;
    }
  }
  return count;
}
