/**
 * Rung notifications: public exports.
 *
 * Outbox pattern (enqueue / claim / deliver / retry with exponential
 * backoff + jitter / dead-letter), fail-closed webhook channels and
 * escaped message templates. Zero dependencies, Node 24 built-ins only.
 */
export { NotifyError, type NotifyErrorCode } from "./errors.ts";
export {
  EmailWebhookChannel,
  TelegramWebhookChannel,
  assertUsableEndpointUrl,
  classifyHttpResponse,
  type Channel,
  type ChannelName,
  type SendErrorCode,
  type SendInput,
  type SendResult,
  type WebhookChannelConfig,
} from "./channels.ts";
export {
  escapeHtml,
  renderTemplate,
  snapshotFields,
  templateNames,
  validateTemplateFields,
  MAX_LABEL_CHARS,
  type RenderedMessage,
  type TemplateFieldValue,
  type TemplateName,
} from "./templates.ts";
export {
  idempotencyKeyHash,
  redactUrl,
  sanitizeErrorMessage,
  stripControlChars,
  type NotifyLogEvent,
  type NotifyLogger,
} from "./log.ts";
export {
  DEFAULT_BACKOFF,
  DEFAULT_LEASE_MS,
  DEFAULT_MAX_ATTEMPTS,
  Outbox,
  computeBackoffDelayMs,
  defaultChannels,
  systemClock,
  type BackoffConfig,
  type Clock,
  type DeliverDueSummary,
  type EnqueueInput,
  type EnqueueResult,
  type MessageStatus,
  type OutboxConfig,
  type OutboxMessage,
  type OutboxMessageSnapshot,
} from "./outbox.ts";
