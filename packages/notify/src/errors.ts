/**
 * Typed error codes for the Rung notifications package.
 *
 * All errors thrown by this package carry a stable `code` so callers can
 * branch without string matching (same convention as packages/core and
 * packages/chain).
 *
 * Channel send failures are NOT thrown: a channel returns a structured
 * SendResult instead, so the outbox can record and retry (or dead-letter)
 * without exception-based control flow.
 */

/** Every error code this package emits. */
export type NotifyErrorCode =
  /** Invalid enqueue input: bad key, unknown channel/template, bad fields. */
  | "INVALID_ENQUEUE_INPUT"
  /** Unknown template name. */
  | "UNKNOWN_TEMPLATE"
  /** Template field missing, of the wrong type, or unknown to the template. */
  | "INVALID_TEMPLATE_FIELDS"
  /** Unknown channel name. */
  | "UNKNOWN_CHANNEL"
  /** The channel exists but is not enabled (fail closed, nothing queued). */
  | "CHANNEL_DISABLED"
  /** The channel is enabled but its configuration is missing or malformed. */
  | "CHANNEL_CONFIG_INVALID"
  /** Recipient fails the channel's recipient validation. */
  | "INVALID_RECIPIENT"
  /** No message with the given id exists in the outbox. */
  | "NOT_FOUND"
  /** The message is not in the status the operation requires. */
  | "WRONG_STATUS"
  /** Invalid outbox configuration (backoff bounds, attempt cap, lease). */
  | "INVALID_OUTBOX_CONFIG";

/** Base error for the Rung notifications package. */
export class NotifyError extends Error {
  readonly code: NotifyErrorCode;

  constructor(code: NotifyErrorCode, message: string) {
    super(message);
    this.name = "NotifyError";
    this.code = code;
  }
}
