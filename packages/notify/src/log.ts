/**
 * Log hygiene for the notifications package.
 *
 * Rule (from the lane brief): NO PII and NO secrets in logs.
 *
 * What must never reach a log line:
 *   - the recipient (email address / chat id) — PII;
 *   - the rendered subject/text/html — user-facing message content;
 *   - the template fields as a whole — may carry user-supplied labels;
 *   - the endpoint URL's query string — the standard place tokens live;
 *   - the raw idempotency key — it is derived from domain facts and can
 *     embed user data; only a truncated SHA-256 hash of it is logged.
 *
 * `NotifyLogEvent` is a closed shape: the outbox can only log the fields
 * enumerated here, all of which are identifiers, counts or already-redacted
 * strings. Redaction itself is centralized in this module so tests can pin
 * it in one place.
 */
import { createHash } from "node:crypto";
import type { ChannelName } from "./channels.ts";
import type { TemplateName } from "./templates.ts";

/**
 * Truncated SHA-256 hash of an idempotency key (first 12 hex chars) for
 * correlation across log lines without exposing the key itself.
 */
export function idempotencyKeyHash(idempotencyKey: string): string {
  return createHash("sha256").update(idempotencyKey, "utf8").digest("hex").slice(0, 12);
}

/**
 * Redact a URL for logging: keep scheme, host and path, DROP the query
 * string and fragment (where tokens and passphrases are conventionally
 * embedded). Returns "<no-endpoint>" for empty input.
 */
export function redactUrl(rawUrl: string): string {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) {
    return "<no-endpoint>";
  }
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    // Not a parseable URL: do not echo it (it could be anything).
    return "<unparseable-endpoint>";
  }
}

/**
 * Sanitize a free-form error message before it is stored or logged:
 * collapse control characters (including newlines, which could forge log
 * lines) and replace any embedded URL with a placeholder so a token that
 * leaked into an error string cannot ride along. Truncates to 200 chars.
 */
export function sanitizeErrorMessage(raw: string): string {
  const noControls = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  const noUrls = noControls.replace(/https?:\/\/\S+/gi, "<url>");
  return noUrls.length > 200 ? `${noUrls.slice(0, 197)}...` : noUrls;
}

/**
 * Strip control characters from a short human-entered string (e.g. a
 * message label) so it cannot forge log lines, email headers or terminal
 * output. Does NOT touch HTML-special characters — that is escaping's job
 * (see templates.ts).
 */
export function stripControlChars(raw: string): string {
  return raw.replace(/[\u0000-\u001f\u007f]+/g, " ");
}

/** One log line's worth of safe data. Field-by-field PII/secret reviewed. */
export type NotifyLogEvent =
  | {
      readonly event: "enqueued";
      readonly messageId: string;
      readonly channel: ChannelName;
      readonly template: TemplateName;
    }
  | {
      readonly event: "duplicate-suppressed";
      readonly messageId: string;
      readonly channel: ChannelName;
      /** sha256(idempotencyKey), first 12 hex chars — never the key itself. */
      readonly idempotencyKeyHash: string;
    }
  | {
      readonly event: "claimed";
      readonly messageId: string;
      readonly channel: ChannelName;
      readonly attempts: number;
    }
  | {
      readonly event: "sent";
      readonly messageId: string;
      readonly channel: ChannelName;
      readonly attempts: number;
    }
  | {
      readonly event: "retry-scheduled";
      readonly messageId: string;
      readonly channel: ChannelName;
      readonly attempts: number;
      readonly errorCode: string;
      readonly delayMs: number;
      readonly nextAttemptAtMs: number;
      /** Redacted endpoint (origin + path, query stripped). */
      readonly endpoint?: string;
    }
  | {
      readonly event: "dead-lettered";
      readonly messageId: string;
      readonly channel: ChannelName;
      readonly attempts: number;
      readonly errorCode: string;
      /** Redacted endpoint (origin + path, query stripped). */
      readonly endpoint?: string;
    }
  | {
      readonly event: "reclaimed";
      readonly messageId: string;
      readonly channel: ChannelName;
      readonly idleMs: number;
    }
  | {
      /** A timed-out attempt's result arrived after its lease expired. */
      readonly event: "stale-result-discarded";
      readonly messageId: string;
      readonly channel: ChannelName;
      readonly attempts: number;
      readonly errorCode: string;
    };

/** A sink for {@link NotifyLogEvent}s (wire to the host app's logger). */
export type NotifyLogger = (event: NotifyLogEvent) => void;
