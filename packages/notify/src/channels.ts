/**
 * Notification channels: the email-webhook and telegram-webhook adapters.
 *
 * Fail-closed contract (from the lane brief):
 *   - BOTH channels are DISABLED BY DEFAULT: constructed with no config they
 *     are inert, and `send` on a disabled channel returns CHANNEL_DISABLED
 *     WITHOUT touching fetch;
 *   - enabling a channel REQUIRES explicit config: `enabled: true` with a
 *     missing or malformed endpoint URL throws CHANNEL_CONFIG_INVALID at
 *     construction time (loud, not lazily);
 *   - endpoint URLs must be http(s) with a hostname and must NOT embed
 *     credentials (user:pass@host) — secrets belong in the relay, not here.
 *
 * There is no Telegram bot token and no SMTP password anywhere in this
 * package: both adapters post to a caller-operated RELAY webhook. Any real
 * credential lives on that relay. Network access is via an injectable
 * fetch (default: globalThis.fetch), so tests run against mock fetch or a
 * localhost mock server — never an external host.
 */
import { NotifyError } from "./errors.ts";
import { sanitizeErrorMessage, stripControlChars } from "./log.ts";

/** Channel names fixed by the lane brief. */
export type ChannelName = "email-webhook" | "telegram-webhook";

/** Everything a channel needs to deliver one message. */
export interface SendInput {
  readonly messageId: string;
  readonly idempotencyKey: string;
  /** Channel-specific recipient (email address / chat id). NEVER logged. */
  readonly recipient: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

/** Error codes reported through SendResult (not thrown). */
export type SendErrorCode =
  | "CHANNEL_DISABLED"
  | "CHANNEL_CONFIG_INVALID"
  | "TIMEOUT"
  | "NETWORK_ERROR"
  | "HTTP_RATE_LIMITED"
  | "HTTP_REQUEST_TIMEOUT"
  | "HTTP_SERVER_ERROR"
  | "HTTP_CLIENT_ERROR"
  | "HTTP_UNEXPECTED_STATUS";

/** Outcome of one send attempt. Failures carry a retryability verdict. */
export type SendResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly errorCode: SendErrorCode;
      /** Sanitized (control chars stripped, URLs replaced, truncated). */
      readonly errorMessage: string;
      /** Whether a later retry with the SAME config can plausibly succeed. */
      readonly retryable: boolean;
    };

/** A delivery channel registered with the outbox. */
export interface Channel {
  readonly name: ChannelName;
  /** Enabled channels only: an outbox refuses work it cannot deliver. */
  readonly enabled: boolean;
  /** Endpoint for logs: origin + path only, query stripped; null if unset. */
  readonly redactedEndpoint: string | null;
  /** Throws INVALID_RECIPIENT on a recipient this channel cannot address. */
  validateRecipient(recipient: string): void;
  send(input: SendInput): Promise<SendResult>;
}

/** Shared webhook-channel configuration. */
export interface WebhookChannelConfig {
  /** DEFAULT FALSE: both channels are disabled unless explicitly enabled. */
  readonly enabled?: boolean;
  /** Relay endpoint. Required (and validated) when enabled is true. */
  readonly endpointUrl?: string;
  /** Injectable transport; default globalThis.fetch. */
  readonly fetchImpl?: typeof fetch;
  /** Per-request timeout in ms; default 10_000, minimum 1. */
  readonly timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;

function ok(): SendResult {
  return { ok: true };
}

function fail(errorCode: SendErrorCode, errorMessage: string, retryable: boolean): SendResult {
  return { ok: false, errorCode, errorMessage: sanitizeErrorMessage(errorMessage), retryable };
}

/** Shared implementation for both webhook channels. */
abstract class WebhookChannelBase implements Channel {
  abstract readonly name: ChannelName;

  readonly enabled: boolean;
  readonly redactedEndpoint: string | null;

  private readonly channelLabel: ChannelName;
  private readonly endpointUrl: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  protected constructor(config: WebhookChannelConfig, channelName: ChannelName) {
    this.channelLabel = channelName;
    const enabled = config.enabled === true; // default: disabled
    this.endpointUrl = config.endpointUrl;
    this.timeoutMs =
      config.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : requireTimeoutMs(config.timeoutMs);
    // Fail closed and loud: an enabled channel without a usable endpoint is
    // a configuration error, not a silent no-op.
    if (config.endpointUrl !== undefined) {
      assertUsableEndpointUrl(config.endpointUrl, channelName);
    }
    if (enabled) {
      if (config.endpointUrl === undefined) {
        throw new NotifyError(
          "CHANNEL_CONFIG_INVALID",
          `${channelName} channel is enabled but has no endpointUrl; configure an explicit ` +
            `http(s) relay endpoint or leave the channel disabled`,
        );
      }
    }
    this.enabled = enabled;
    this.redactedEndpoint =
      config.endpointUrl === undefined ? null : redactWebhookEndpoint(config.endpointUrl);
    this.fetchImpl = config.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  }

  abstract validateRecipient(recipient: string): void;

  /** Build the JSON payload this channel posts to its relay. */
  protected abstract buildPayload(input: SendInput): Record<string, string>;

  async send(input: SendInput): Promise<SendResult> {
    if (!this.enabled) {
      // Fail closed WITHOUT any network activity.
      return fail(
        "CHANNEL_DISABLED",
        `${this.channelLabel} channel is disabled: it is disabled by default and sends nothing ` +
          `without explicit config (enabled: true plus a validated endpointUrl)`,
        false,
      );
    }
    const payload = this.buildPayload(input);
    let response: Response;
    try {
      response = await this.fetchImpl(this.endpointUrl as string, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.timeoutMs),
        // Do NOT auto-follow redirects: fetch converts a redirected POST
        // into a GET and drops the body, so a 302 to a 200 page would look
        // like a successful delivery. Manual mode lets classifyHttpResponse
        // see the original 3xx and report it as non-retryable.
        redirect: "manual",
      });
    } catch (err) {
      return classifyTransportError(err);
    }
    return classifyHttpResponse(response, this.channelLabel);
  }
}

/** AbortSignal.timeout rejects timeouts above the signed 32-bit range. */
const MAX_TIMEOUT_MS = 2_147_483_647;

function requireTimeoutMs(timeoutMs: number): number {
  if (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new NotifyError(
      "CHANNEL_CONFIG_INVALID",
      `timeoutMs must be a positive integer, got ${String(timeoutMs)}`,
    );
  }
  if (timeoutMs > MAX_TIMEOUT_MS) {
    throw new NotifyError(
      "CHANNEL_CONFIG_INVALID",
      `timeoutMs must be at most ${MAX_TIMEOUT_MS} (Node's AbortSignal.timeout range); ` +
        `got ${String(timeoutMs)}`,
    );
  }
  return timeoutMs;
}

/** Validate an endpoint URL: http(s), hostname, no embedded credentials. */
export function assertUsableEndpointUrl(rawUrl: string, channelName: string): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new NotifyError(
      "CHANNEL_CONFIG_INVALID",
      `${channelName} endpointUrl is not a valid URL`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new NotifyError(
      "CHANNEL_CONFIG_INVALID",
      `${channelName} endpointUrl must be http(s), got ${parsed.protocol}`,
    );
  }
  // Notification payloads carry recipient addresses (PII): cleartext HTTP to
  // a REMOTE host is rejected (CWE-319). Plain HTTP is allowed only for
  // loopback addresses (explicit local development / mock relays).
  if (
    parsed.protocol === "http:" &&
    !isLoopbackHostname(parsed.hostname)
  ) {
    throw new NotifyError(
      "CHANNEL_CONFIG_INVALID",
      `${channelName} endpointUrl must be https for a remote relay (plaintext http would ` +
        `expose recipient PII on the wire); http is allowed only for loopback hosts ` +
        `(localhost / 127.0.0.0/8 / ::1), got ${parsed.hostname}`,
    );
  }
  if (parsed.hostname.length === 0) {
    throw new NotifyError("CHANNEL_CONFIG_INVALID", `${channelName} endpointUrl has no hostname`);
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new NotifyError(
      "CHANNEL_CONFIG_INVALID",
      `${channelName} endpointUrl must not embed credentials (user:pass@host); ` +
        `secrets belong in the relay, not in this package`,
    );
  }
}

/** True when the hostname is a loopback address or "localhost". */
function isLoopbackHostname(hostname: string): boolean {
  const name = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (name === "localhost") {
    return true;
  }
  // IPv4 127.0.0.0/8.
  const ipv4 = name.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4 !== null && ipv4[1] === "127") {
    return true;
  }
  // IPv6 loopback (::1).
  return name === "::1";
}

/** Endpoint for logs: origin + path, query and fragment dropped. */
export function redactWebhookEndpoint(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  return `${parsed.origin}${parsed.pathname}`;
}

/** Transport failures (thrown by fetch) are always retryable. */
function classifyTransportError(err: unknown): SendResult {
  const name = err instanceof Error ? err.name : "";
  if (name === "TimeoutError" || name === "AbortError") {
    return fail("TIMEOUT", `${name}: the webhook endpoint did not respond in time`, true);
  }
  const message = err instanceof Error ? err.message : String(err);
  return fail("NETWORK_ERROR", `network error: ${message}`, true);
}

/** Map an HTTP response to a SendResult per the retryability matrix. */
export async function classifyHttpResponse(
  response: Response,
  channelName: string,
): Promise<SendResult> {
  // Release the unused body before classifying: Undici requires response
  // bodies to be consumed or cancelled, and an unread body pins the
  // connection until GC or timeout. A cancellation failure on a 2xx must
  // NOT turn an accepted delivery into a retry.
  try {
    await response.body?.cancel();
  } catch {
    // Body cleanup is best-effort; the status was already received.
  }
  const status = response.status;
  if (status >= 200 && status < 300) {
    return ok();
  }
  if (status === 429) {
    return fail("HTTP_RATE_LIMITED", `${channelName} endpoint rate-limited the send (HTTP 429)`, true);
  }
  if (status === 408) {
    return fail(
      "HTTP_REQUEST_TIMEOUT",
      `${channelName} endpoint reported request timeout (HTTP 408)`,
      true,
    );
  }
  if (status >= 500 && status < 600) {
    return fail("HTTP_SERVER_ERROR", `${channelName} endpoint returned HTTP ${status}`, true);
  }
  if (status >= 400 && status < 500) {
    return fail(
      "HTTP_CLIENT_ERROR",
      `${channelName} endpoint rejected the send (HTTP ${status}); retrying with the same ` +
        `config cannot succeed`,
      false,
    );
  }
  // 1xx and 3xx are not delivery confirmations.
  return fail(
    "HTTP_UNEXPECTED_STATUS",
    `${channelName} endpoint returned HTTP ${status} (not a 2xx delivery confirmation)`,
    false,
  );
}

/**
 * Basic email recipient shape: one @, no whitespace/control characters,
 * something around a dot. Deliberately loose (the RELAY decides deliverability)
 * but strict enough that garbage cannot be queued.
 */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** Control characters (U+0000-U+001F, U+007F) are never valid in a recipient. */
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

/**
 * Telegram recipient: a numeric chat id (possibly negative for group chats)
 * or a public @handle. This package never holds a bot token — the relay does.
 */
const TELEGRAM_CHAT_ID_RE = /^-?\d{1,20}$/;
const TELEGRAM_HANDLE_RE = /^@[A-Za-z0-9_]{4,64}$/;

function rejectRecipient(channelName: ChannelName, recipient: string, reason: string): never {
  throw new NotifyError(
    "INVALID_RECIPIENT",
    `${channelName} recipient rejected: ${reason} (recipient is never echoed in errors)`,
  );
}

/** Email-over-webhook channel: posts { to, subject, text, html, ... } to a relay. */
export class EmailWebhookChannel extends WebhookChannelBase {
  readonly name: ChannelName = "email-webhook";

  constructor(config: WebhookChannelConfig = {}) {
    super(config, "email-webhook");
  }

  validateRecipient(recipient: string): void {
    if (typeof recipient !== "string" || recipient.length === 0) {
      rejectRecipient(this.name, recipient, "must be a non-empty string");
    }
    if (recipient.length > 254) {
      rejectRecipient(this.name, recipient, "longer than 254 chars");
    }
    if (CONTROL_CHARS_RE.test(recipient)) {
      rejectRecipient(this.name, recipient, "must not contain control characters");
    }
    if (!EMAIL_RE.test(recipient)) {
      rejectRecipient(this.name, recipient, "does not look like an email address");
    }
  }

  protected buildPayload(input: SendInput): Record<string, string> {
    return {
      to: input.recipient,
      subject: stripControlChars(input.subject),
      text: input.text,
      html: input.html,
      idempotencyKey: input.idempotencyKey,
      messageId: input.messageId,
    };
  }
}

/** Telegram-over-webhook channel: posts { chatId, text, ... } to a relay. */
export class TelegramWebhookChannel extends WebhookChannelBase {
  readonly name: ChannelName = "telegram-webhook";

  constructor(config: WebhookChannelConfig = {}) {
    super(config, "telegram-webhook");
  }

  validateRecipient(recipient: string): void {
    if (typeof recipient !== "string" || recipient.length === 0) {
      rejectRecipient(this.name, recipient, "must be a non-empty string");
    }
    if (TELEGRAM_CHAT_ID_RE.test(recipient) || TELEGRAM_HANDLE_RE.test(recipient)) {
      return;
    }
    rejectRecipient(
      this.name,
      recipient,
      "must be a numeric chat id (optionally negative) or an @handle",
    );
  }

  protected buildPayload(input: SendInput): Record<string, string> {
    return {
      chatId: input.recipient,
      text: `${stripControlChars(input.subject)}\n${input.text}`,
      idempotencyKey: input.idempotencyKey,
      messageId: input.messageId,
    };
  }
}
