/**
 * The outbox: enqueue -> claim -> deliver -> retry / dead-letter.
 *
 * Pattern semantics:
 *   - `enqueue` records a message with an IDEMPOTENCY KEY; re-enqueueing the
 *     same (channel, key) pair returns the EXISTING message with
 *     `deduped: true` instead of creating a second one, so a retried caller
 *     (or a crash between send and acknowledgement) cannot cause a duplicate
 *     notification. The duplicate also never resets the original's status.
 *   - `claim` atomically flips due `pending` messages to `sending` and
 *     counts the attempt, so two claimers can never both hold one message.
 *   - `deliver` sends via the channel adapter. Success -> `sent`. A
 *     retryable failure -> back to `pending` with
 *     `nextAttemptAtMs = now + exponential backoff with jitter`. A
 *     non-retryable failure (disabled/misconfigured channel, 4xx, 3xx) or
 *     the final allowed attempt -> `dead-letter` (terminal, never retried).
 *   - `reclaimStale` returns messages whose `sending` lease expired without
 *     a result (a crash between claim and send) to `pending`.
 *
 * Injected dependencies (all default to real implementations, all
 * overridable in tests): the clock (`now`), the jitter random source, the
 * id generator. There is NO persistence layer in this lane: the store is
 * in-memory, which is stated plainly in the README rather than hidden.
 */
import { NotifyError } from "./errors.ts";
import type { Channel, ChannelName, SendResult } from "./channels.ts";
import { EmailWebhookChannel, TelegramWebhookChannel } from "./channels.ts";
import type { NotifyLogger, NotifyLogEvent } from "./log.ts";
import { idempotencyKeyHash } from "./log.ts";
import {
  renderTemplate,
  snapshotFields,
  validateTemplateFields,
  type TemplateFieldValue,
  type TemplateName,
} from "./templates.ts";

/** Outbox message lifecycle. `sent` and `dead-letter` are terminal. */
export type MessageStatus = "pending" | "sending" | "sent" | "dead-letter";

/** One queued notification. The `recipient` is data, never a log field. */
export interface OutboxMessage {
  readonly id: string;
  readonly channel: ChannelName;
  readonly template: TemplateName;
  readonly fields: Readonly<Record<string, TemplateFieldValue>>;
  readonly recipient: string;
  readonly idempotencyKey: string;
  status: MessageStatus;
  /** Attempts STARTED (incremented at claim, not at completion). */
  attempts: number;
  readonly createdAtMs: number;
  /** Earliest time the message may be claimed again; equals createdAt on enqueue. */
  nextAttemptAtMs: number;
  claimedAtMs?: number;
  sentAtMs?: number;
  deadLetteredAtMs?: number;
  /**
   * Bumped on every claim (and on reclaim): the holder of an older
   * generation no longer owns the message and must discard its result
   * instead of writing it back.
   */
  claimGeneration: number;
  /** True while a deliver() is in flight for the current claim generation. */
  delivering: boolean;
  /** Code of the last failed send attempt. */
  lastErrorCode?: string;
  /** Sanitized message of the last failed send attempt (see log.ts). */
  lastErrorMessage?: string;
}

/** Read-only deep copy handed to callers. */
export type OutboxMessageSnapshot = Readonly<OutboxMessage> & {
  readonly fields: Readonly<Record<string, TemplateFieldValue>>;
};

/** Clock injection: only wall-clock reads; tests advance a fake clock. */
export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

/** Backoff shape: delay = min(maxMs, baseMs * 2^(attempt-1) * (1 + jitter * r)). */
export interface BackoffConfig {
  /** Backoff base for attempt 1, in ms. Default 1_000. */
  readonly baseMs: number;
  /** Upper bound for the delay, in ms. Default 60_000. */
  readonly maxMs: number;
  /** Jitter fraction: 0 = deterministic, 0.5 = delay in [exp, 1.5*exp]. Default 0.5. */
  readonly jitterFraction: number;
}

export const DEFAULT_BACKOFF: BackoffConfig = { baseMs: 1_000, maxMs: 60_000, jitterFraction: 0.5 };
export const DEFAULT_MAX_ATTEMPTS = 5;
export const DEFAULT_LEASE_MS = 60_000;

export interface OutboxConfig {
  /** Channels the outbox may deliver through; disabled channels reject enqueue. */
  readonly channels?: readonly Channel[];
  readonly clock?: Clock;
  /** Jitter random source in [0, 1); default Math.random. */
  readonly random?: () => number;
  /** Message id generator; default crypto.randomUUID. */
  readonly makeId?: () => string;
  readonly backoff?: Partial<BackoffConfig>;
  /** Failed attempts allowed before dead-letter. Default 5. */
  readonly maxAttempts?: number;
  /** `sending` lease before reclaimStale may take a message back. Default 60_000. */
  readonly leaseMs?: number;
  readonly logger?: NotifyLogger;
}

export interface EnqueueInput {
  readonly channel: ChannelName;
  readonly template: TemplateName;
  readonly fields: Readonly<Record<string, TemplateFieldValue>>;
  readonly recipient: string;
  /** Caller-derived unique key (e.g. "checkin-reminder:{ladderId}:{height}"). */
  readonly idempotencyKey: string;
}

export interface EnqueueResult {
  readonly message: OutboxMessageSnapshot;
  /** True when an existing message with the same (channel, key) was returned. */
  readonly deduped: boolean;
}

export interface DeliverDueSummary {
  readonly claimed: number;
  readonly sent: number;
  readonly retried: number;
  readonly deadLettered: number;
}

const MAX_IDEMPOTENCY_KEY_CHARS = 256;

/**
 * Exponential backoff with jitter. Pure function so tests can pin exact
 * bounds: with r=0 the delay is exactly the exponential part, with r=1 it is
 * exponential * (1 + jitterFraction), both capped at maxMs and floored at 1.
 */
export function computeBackoffDelayMs(
  attempt: number,
  backoff: BackoffConfig,
  random: () => number,
): number {
  if (!Number.isSafeInteger(attempt) || attempt < 1) {
    throw new NotifyError("INVALID_OUTBOX_CONFIG", `attempt must be an integer >= 1, got ${String(attempt)}`);
  }
  const exponential = backoff.baseMs * 2 ** (attempt - 1);
  const jittered = exponential * (1 + backoff.jitterFraction * random());
  return Math.max(1, Math.min(backoff.maxMs, Math.round(jittered)));
}

function snapshot(message: OutboxMessage): OutboxMessageSnapshot {
  return Object.freeze({
    ...message,
    fields: Object.freeze({ ...message.fields }),
  });
}

/** Default channel set: both webhook adapters, both DISABLED by default. */
export function defaultChannels(): Channel[] {
  return [new EmailWebhookChannel(), new TelegramWebhookChannel()];
}

export class Outbox {
  private readonly messages = new Map<string, OutboxMessage>();
  private readonly channels = new Map<ChannelName, Channel>();
  private readonly clock: Clock;
  private readonly random: () => number;
  private readonly makeId: () => string;
  private readonly backoff: BackoffConfig;
  private readonly maxAttempts: number;
  private readonly leaseMs: number;
  private readonly logger: NotifyLogger | undefined;

  /**
   * Emit a log event WITHOUT letting a faulty host logger break message
   * state: a throwing logger is swallowed with a FIXED failure line. The
   * logger's own exception text is deliberately NOT echoed (CWE-532): an
   * error raised inside a host logger can contain anything, and the
   * fallback path runs no redaction.
   */
  private log(event: NotifyLogEvent): void {
    if (this.logger === undefined) {
      return;
    }
    try {
      this.logger(event);
    } catch {
      console.error(
        `[rung-notify] host logger threw while handling event "${String(
          (event as { event?: string }).event,
        )}"; the exception text is not echoed (log hygiene)`,
      );
    }
  }

  constructor(config: OutboxConfig = {}) {
    this.clock = config.clock ?? systemClock;
    this.random = config.random ?? Math.random;
    this.makeId = config.makeId ?? (() => crypto.randomUUID());
    this.backoff = validateBackoff(config.backoff ?? DEFAULT_BACKOFF);
    this.maxAttempts = requirePositiveInt(config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS, "maxAttempts");
    this.leaseMs = requirePositiveInt(config.leaseMs ?? DEFAULT_LEASE_MS, "leaseMs");
    this.logger = config.logger;
    for (const channel of config.channels ?? defaultChannels()) {
      this.registerChannel(channel);
    }
  }

  /** Register (or replace) a channel. Disabled channels are accepted here; */
  registerChannel(channel: Channel): void {
    this.channels.set(channel.name, channel);
  }

  private channelOrThrow(name: ChannelName): Channel {
    const channel = this.channels.get(name);
    if (channel === undefined) {
      throw new NotifyError("UNKNOWN_CHANNEL", `no channel named "${name}" is registered`);
    }
    return channel;
  }

  /**
   * Record a notification. Fail-closed: a disabled channel is refused at
   * enqueue time (the outbox refuses work it cannot deliver and cannot
   * safely park — a parked message would either retry forever or
   * dead-letter with no operator watching). Dedupe happens on
   * (channel, idempotencyKey).
   */
  enqueue(input: EnqueueInput): EnqueueResult {
    if (input === null || typeof input !== "object") {
      throw new NotifyError("INVALID_ENQUEUE_INPUT", "enqueue input must be an object");
    }
    // Snapshot every caller-owned property ONCE and use those plain values
    // for validation, dedupe and storage alike: a getter-backed channel /
    // template / recipient / field cannot validate as one value and be
    // stored as another.
    const channelName = this.readOwnString(input, "channel");
    const templateName = this.readOwnString(input, "template");
    const recipient = this.readOwnString(input, "recipient");
    const idempotencyKey = this.readOwnString(input, "idempotencyKey");
    const key = requireIdempotencyKey(idempotencyKey);
    const channel = this.channelOrThrow(channelName as ChannelName);
    if (!channel.enabled) {
      throw new NotifyError(
        "CHANNEL_DISABLED",
        `channel "${channelName}" is disabled (disabled by default): nothing was queued; ` +
          `enable it with explicit config first`,
      );
    }
    channel.validateRecipient(recipient);
    // Copy the caller's OWN enumerable fields ONCE; validate and store that
    // same snapshot so a getter-backed field cannot validate as one value
    // and be stored as another.
    const fieldsCopy = snapshotFields(input.fields);
    validateTemplateFields(templateName as TemplateName, fieldsCopy);

    const existing = this.findByKey(channelName as ChannelName, key);
    if (existing !== undefined) {
      this.log({
        event: "duplicate-suppressed",
        messageId: existing.id,
        channel: existing.channel,
        idempotencyKeyHash: idempotencyKeyHash(key),
      });
      return { message: snapshot(existing), deduped: true };
    }

    const now = this.clock.now();
    const message: OutboxMessage = {
      id: this.makeId(),
      channel: channelName as ChannelName,
      template: templateName as TemplateName,
      fields: fieldsCopy,
      recipient,
      idempotencyKey: key,
      status: "pending",
      attempts: 0,
      createdAtMs: now,
      claimGeneration: 0,
      delivering: false,
      nextAttemptAtMs: now, // due immediately
    };
    this.messages.set(message.id, message);
    this.log({
      event: "enqueued",
      messageId: message.id,
      channel: message.channel,
      template: message.template,
    });
    return { message: snapshot(message), deduped: false };
  }

  /**
   * Read ONE own string property from the enqueue input as a snapshot: a
   * getter is read exactly once here, and every later use (validation,
   * dedupe, storage) consumes the returned value.
   */
  private readOwnString(input: object, property: string): string {
    const record = input as Record<string, unknown>;
    const value = record[property];
    if (typeof value !== "string") {
      throw new NotifyError(
        "INVALID_ENQUEUE_INPUT",
        `enqueue field "${property}" must be a string, got ${typeof value}`,
      );
    }
    return value;
  }

  private findByKey(channel: ChannelName, key: string): OutboxMessage | undefined {
    for (const message of this.messages.values()) {
      if (message.channel === channel && message.idempotencyKey === key) {
        return message;
      }
    }
    return undefined;
  }

  /**
   * Claim every due `pending` message (nextAttemptAtMs <= now): flips it to
   * `sending`, counts the attempt and bumps the claim generation. Two
   * claims never hand out the same message twice while it is `sending`.
   */
  claim(): OutboxMessageSnapshot[] {
    const now = this.clock.now();
    const claimed: OutboxMessageSnapshot[] = [];
    for (const message of this.messages.values()) {
      if (message.status === "pending" && message.nextAttemptAtMs <= now) {
        message.status = "sending";
        message.attempts += 1;
        message.claimGeneration += 1;
        message.claimedAtMs = now;
        claimed.push(snapshot(message));
        this.log({
          event: "claimed",
          messageId: message.id,
          channel: message.channel,
          attempts: message.attempts,
        });
      }
    }
    return claimed;
  }

  /**
   * Deliver one claimed message. Returns the post-delivery snapshot.
   * Success -> `sent`; retryable failure -> `pending` with a backoff;
   * non-retryable failure or last allowed attempt -> `dead-letter`.
   *
   * Exactly ONE delivery may be in flight per claim generation: a second
   * concurrent `deliver` for the same message throws `WRONG_STATUS` instead
   * of double-sending. The result is applied ONLY while this call's claim
   * generation still owns the message: if the lease was reclaimed and/or
   * re-claimed while `send` was awaiting, a stale result is discarded (the
   * newer attempt owns the outcome) and the returned snapshot reflects the
   * newer state.
   */
  async deliver(messageId: string): Promise<OutboxMessageSnapshot> {
    const message = this.messages.get(messageId);
    if (message === undefined) {
      throw new NotifyError("NOT_FOUND", `no message with id ${messageId}`);
    }
    if (message.status !== "sending") {
      throw new NotifyError(
        "WRONG_STATUS",
        `message ${messageId} is ${message.status}; claim() it first (deliver only handles "sending")`,
      );
    }
    if (message.delivering) {
      // Two concurrent sends of the SAME claim would both apply results:
      // the loser could flip a completed `sent` back to `pending`.
      throw new NotifyError(
        "WRONG_STATUS",
        `message ${messageId} already has a delivery in flight for claim generation ` +
          `${message.claimGeneration}`,
      );
    }
    const claimGeneration = message.claimGeneration;
    const channel = this.channelOrThrow(message.channel);
    const rendered = renderTemplate(message.template, message.fields);
    message.delivering = true;
    let result: SendResult;
    try {
      result = await channel.send({
        messageId: message.id,
        idempotencyKey: message.idempotencyKey,
        recipient: message.recipient,
        subject: rendered.subject,
        text: rendered.text,
        html: rendered.html,
      });
    } finally {
      // Clear the in-flight flag unless a NEWER generation now owns the
      // message (a reclaim during the await has already moved on).
      if (message.claimGeneration === claimGeneration) {
        message.delivering = false;
      }
    }
    if (message.claimGeneration !== claimGeneration) {
      // The lease was revoked (reclaim or re-claim) while the send was
      // awaiting; this result is stale and must not overwrite the newer state.
      this.log({
        event: "stale-result-discarded",
        messageId: message.id,
        channel: message.channel,
        attempts: message.attempts,
        errorCode: result.ok ? "none" : result.errorCode,
      });
      return snapshot(message);
    }
    return this.applySendResult(message, result, channel);
  }

  private applySendResult(
    message: OutboxMessage,
    result: SendResult,
    channel: Channel,
  ): OutboxMessageSnapshot {
    const now = this.clock.now();
    if (result.ok) {
      message.status = "sent";
      message.sentAtMs = now;
      this.log({
        event: "sent",
        messageId: message.id,
        channel: message.channel,
        attempts: message.attempts,
      });
      return snapshot(message);
    }

    message.lastErrorCode = result.errorCode;
    message.lastErrorMessage = result.errorMessage;
    // Config-level failures are never worth retrying even if a channel
    // misclassifies them as retryable.
    const configLevel =
      result.errorCode === "CHANNEL_DISABLED" || result.errorCode === "CHANNEL_CONFIG_INVALID";
    const mayRetry = result.retryable && !configLevel && message.attempts < this.maxAttempts;
    if (mayRetry) {
      const delayMs = computeBackoffDelayMs(message.attempts, this.backoff, this.random);
      message.status = "pending";
      message.nextAttemptAtMs = now + delayMs;
      this.log({
        event: "retry-scheduled",
        messageId: message.id,
        channel: message.channel,
        attempts: message.attempts,
        errorCode: result.errorCode,
        delayMs,
        nextAttemptAtMs: message.nextAttemptAtMs,
        endpoint: channel.redactedEndpoint ?? undefined,
      });
    } else {
      message.status = "dead-letter";
      message.deadLetteredAtMs = now;
      this.log({
        event: "dead-lettered",
        messageId: message.id,
        channel: message.channel,
        attempts: message.attempts,
        errorCode: result.errorCode,
        endpoint: channel.redactedEndpoint ?? undefined,
      });
    }
    return snapshot(message);
  }

  /**
   * Deliver every due message. Claims LAZILY — one message at a time, just
   * before its own send — instead of starting the whole batch's leases up
   * front: with serial delivery, a claim-everything-then-loop design would
   * let a trailing message's lease expire while it still waits in THIS
   * loop's queue (a concurrent reclaimStale could steal it and its attempts
   * could burn before its first send).
   */
  async deliverDue(): Promise<DeliverDueSummary> {
    let sent = 0;
    let retried = 0;
    let deadLettered = 0;
    let claimed = 0;
    // Loop over live pending state (not a pre-claimed batch) so the claim
    // of each message happens as its send starts.
    for (;;) {
      const next = this.claimNextDue();
      if (next === undefined) {
        break;
      }
      claimed += 1;
      const after = await this.deliver(next.id);
      if (after.status === "sent") {
        sent += 1;
      } else if (after.status === "pending") {
        retried += 1;
      } else if (after.status === "dead-letter") {
        deadLettered += 1;
      }
    }
    return { claimed, sent, retried, deadLettered };
  }

  /** Claim and return ONE due message, or undefined when none is due. */
  private claimNextDue(): OutboxMessageSnapshot | undefined {
    const now = this.clock.now();
    for (const message of this.messages.values()) {
      if (message.status === "pending" && message.nextAttemptAtMs <= now) {
        message.status = "sending";
        message.attempts += 1;
        message.claimGeneration += 1;
        message.claimedAtMs = now;
        this.log({
          event: "claimed",
          messageId: message.id,
          channel: message.channel,
          attempts: message.attempts,
        });
        return snapshot(message);
      }
    }
    return undefined;
  }

  /**
   * Return `sending` messages whose lease expired (claim happened more than
   * `leaseMs` ago with no recorded outcome — the process died mid-send) to
   * `pending`, due immediately. The attempt stays counted: the send may
   * still have gone through, which is exactly what the idempotency key on
   * the receiving relay side is for.
   *
   * The attempt cap is applied here too: reclaiming is failure RECOVERY,
   * not a way around the cap, so an exhausted message dead-letters instead
   * of cycling pending -> claim -> expire forever.
   */
  reclaimStale(leaseMs = this.leaseMs): number {
    const now = this.clock.now();
    const effectiveLease = requirePositiveInt(leaseMs, "leaseMs");
    let reclaimed = 0;
    for (const message of this.messages.values()) {
      if (message.status !== "sending" || message.claimedAtMs === undefined) {
        continue;
      }
      const idleMs = now - message.claimedAtMs;
      if (idleMs > effectiveLease) {
        // Revoking the lease must ALSO revoke the in-flight attempt's write
        // permission: bump the generation BEFORE either recovery branch so a
        // late send result from the expired attempt is discarded.
        message.claimGeneration += 1;
        message.delivering = false;
        if (message.attempts >= this.maxAttempts) {
          // Attempts are already at the cap: recovery must not bypass it.
          message.status = "dead-letter";
          message.deadLetteredAtMs = now;
          message.lastErrorCode = message.lastErrorCode ?? "LEASE_EXPIRED";
          message.lastErrorMessage = message.lastErrorMessage ??
            `claim lease expired after ${idleMs} ms with no recorded outcome and the ` +
              `attempt cap (${this.maxAttempts}) was already reached`;
          this.log({
            event: "dead-lettered",
            messageId: message.id,
            channel: message.channel,
            attempts: message.attempts,
            errorCode: message.lastErrorCode,
          });
        } else {
          message.status = "pending";
          message.nextAttemptAtMs = now;
          reclaimed += 1;
          this.log({
            event: "reclaimed",
            messageId: message.id,
            channel: message.channel,
            idleMs,
          });
        }
      }
    }
    return reclaimed;
  }

  /** Read-only snapshot of one message, or undefined. */
  get(messageId: string): OutboxMessageSnapshot | undefined {
    const message = this.messages.get(messageId);
    return message === undefined ? undefined : snapshot(message);
  }

  /** Snapshots of all messages, optionally filtered by status. */
  list(status?: MessageStatus): OutboxMessageSnapshot[] {
    const result: OutboxMessageSnapshot[] = [];
    for (const message of this.messages.values()) {
      if (status === undefined || message.status === status) {
        result.push(snapshot(message));
      }
    }
    return result;
  }

  /** Earliest nextAttemptAtMs among pending messages, or null when none. */
  timeUntilNextDue(): number | null {
    const now = this.clock.now();
    let earliest: number | null = null;
    for (const message of this.messages.values()) {
      if (message.status !== "pending") {
        continue;
      }
      const waitMs = Math.max(0, message.nextAttemptAtMs - now);
      if (earliest === null || waitMs < earliest) {
        earliest = waitMs;
      }
    }
    return earliest;
  }
}

function requirePositiveInt(value: number, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new NotifyError("INVALID_OUTBOX_CONFIG", `${label} must be a positive integer, got ${String(value)}`);
  }
  return value;
}

function validateBackoff(backoff: Partial<BackoffConfig>): BackoffConfig {
  const baseMs = requirePositiveInt(backoff.baseMs ?? DEFAULT_BACKOFF.baseMs, "backoff.baseMs");
  const maxMs = requirePositiveInt(backoff.maxMs ?? DEFAULT_BACKOFF.maxMs, "backoff.maxMs");
  const jitterFraction = backoff.jitterFraction ?? DEFAULT_BACKOFF.jitterFraction;
  if (typeof jitterFraction !== "number" || !(jitterFraction >= 0) || jitterFraction > 1) {
    throw new NotifyError(
      "INVALID_OUTBOX_CONFIG",
      `backoff.jitterFraction must be within [0, 1], got ${String(jitterFraction)}`,
    );
  }
  if (maxMs < baseMs) {
    throw new NotifyError(
      "INVALID_OUTBOX_CONFIG",
      `backoff.maxMs (${maxMs}) must be >= backoff.baseMs (${baseMs})`,
    );
  }
  return { baseMs, maxMs, jitterFraction };
}

function requireIdempotencyKey(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new NotifyError(
      "INVALID_ENQUEUE_INPUT",
      `idempotencyKey must be a string, got ${typeof raw}`,
    );
  }
  if (raw.length === 0) {
    throw new NotifyError("INVALID_ENQUEUE_INPUT", "idempotencyKey must be non-empty");
  }
  if (raw.length > MAX_IDEMPOTENCY_KEY_CHARS) {
    throw new NotifyError(
      "INVALID_ENQUEUE_INPUT",
      `idempotencyKey must be at most ${MAX_IDEMPOTENCY_KEY_CHARS} chars`,
    );
  }
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    throw new NotifyError("INVALID_ENQUEUE_INPUT", "idempotencyKey must not contain control characters");
  }
  return raw;
}
