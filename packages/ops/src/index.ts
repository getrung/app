/**
 * Rung ops: public exports.
 *
 * Observability + security building blocks for Rung services: structured
 * JSON logging with secret/PII redaction, a metrics registry with
 * Prometheus text export, a hash-chained append-only audit log, a
 * fail-closed env config loader, health/readiness helpers and
 * security-header/CORS policy builders. Zero dependencies; Node built-ins
 * only (node:crypto for digests). No network, no fs, no signing.
 */
export { OpsError, type OpsErrorCode } from "./errors.ts";
export {
  PII_KEY_NAMES,
  REDACTED,
  SENSITIVE_KEY_NAMES,
  SENSITIVE_VALUE_PATTERNS,
  containsSensitivePattern,
  redactValue,
  type RedactionResult,
} from "./redact.ts";
export {
  StructuredLogger,
  parseLogLine,
  type LogRecord,
  type LogLevel,
  type LogSink,
  type LoggerOptions,
} from "./logger.ts";
export {
  MetricsRegistry,
  type MetricDefinition,
  type MetricKind,
} from "./metrics.ts";
export {
  AuditWriter,
  GENESIS_PREV,
  canonicalJson,
  parseAuditJsonl,
  verifyAuditChain,
  type AuditEntry,
  type AuditEventInput,
  type AuditKind,
  type AuditVerification,
  type AuditWriterState,
} from "./audit.ts";
export {
  loadConfig,
  tryLoadConfig,
  type ConfigKeySpec,
  type ConfigSchema,
  type ConfigValues,
  type ConfigValueType,
} from "./config.ts";
export {
  buildHealthReport,
  booleanCheck,
  runReadinessChecks,
  type HealthCheckResult,
  type HealthCheckStatus,
  type HealthReport,
  type ReadinessAggregate,
  type ReadinessCheck,
} from "./health.ts";
export {
  buildCorsPolicy,
  contentSecurityPolicy,
  securityHeaders,
  type CorsPolicy,
  type CorsPolicyOptions,
  type HeaderMap,
} from "./security.ts";
export { isValidIsoUtc, requireIsoUtc } from "./timestamp.ts";
