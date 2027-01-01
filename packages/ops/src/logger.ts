/**
 * Structured JSON logger for Rung services.
 *
 * One line of JSON per event: {ts, level, event, msg?, ...fields}. Every
 * payload passes through the redactor BEFORE serialization, so secrets and
 * PII never reach the sink. The default sink is stdout via console
 * (one-line strings only, no console object inspection); a custom sink can
 * be injected for tests.
 *
 * Levels are ordered; a logger constructed at `warn` emits warn and error
 * only. There is no dynamic level mutation — construct a new logger.
 *
 * No environment reads, no filesystem writes, no network. The caller owns
 * where lines go.
 */
import { redactValue } from "./redact.ts";
import { OpsError } from "./errors.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

/** Destination for one serialized log line. */
export type LogSink = (line: string) => void;

export interface LoggerOptions {
  /** Minimum level to emit. Default "info". */
  level?: LogLevel;
  /** Opaque service name stamped on every line. */
  service?: string;
  /** Destination. Default: console.log on stdout. */
  sink?: LogSink;
  /** Extra redaction keys beyond the built-in list. */
  redactKeys?: readonly string[];
  /** Stable fields stamped on every line (redacted too). */
  baseFields?: Record<string, unknown>;
}

/** One emitted log record, as serialized. */
export interface LogRecord {
  /** ISO-8601 UTC timestamp. */
  ts: string;
  level: LogLevel;
  service: string;
  /** Short machine-readable event name (dot.separated). */
  event: string;
  /** Optional human summary. */
  msg?: string;
  /** Redacted event fields. */
  [field: string]: unknown;
}

function validEventName(event: string): boolean {
  return typeof event === "string" && /^[a-z0-9_-]+(\.[a-z0-9_-]+)*$/i.test(event) && event.length <= 128;
}

/** Default sink: a single console.log call per line (stdout). */
function defaultSink(line: string): void {
  // Single-argument console.log keeps the line atomic; Node writes it to
  // stdout without extra formatting.
  console.log(line);
}

/**
 * The structured logger. Construct once per service; methods never throw
 * for ordinary data (redaction is best-effort for malformed payloads), but
 * they DO throw OpsError on a malformed event name — that is a programmer
 * error worth failing on, not data to mask.
 */
export class StructuredLogger {
  private readonly threshold: number;
  private readonly service: string;
  private readonly sink: LogSink;
  private readonly redactKeys: readonly string[];
  private readonly baseFields: Record<string, unknown>;

  constructor(options: LoggerOptions = {}) {
    const level = options.level ?? "info";
    if (!(level in LEVEL_ORDER)) {
      throw new OpsError("INVALID_OPS_CONFIG", `unknown log level: ${String(level)}`);
    }
    if (options.service !== undefined && (typeof options.service !== "string" || options.service.length > 64)) {
      throw new OpsError("INVALID_OPS_CONFIG", "service name must be a string of at most 64 characters");
    }
    if (options.sink !== undefined && typeof options.sink !== "function") {
      throw new OpsError("INVALID_OPS_CONFIG", "log sink must be a function");
    }
    this.threshold = LEVEL_ORDER[level];
    this.service = options.service ?? "rung";
    this.sink = options.sink ?? defaultSink;
    this.redactKeys = options.redactKeys ?? [];
    this.baseFields = { ...(options.baseFields ?? {}) };
  }

  /** Would a record at this level be emitted? */
  isEnabled(level: LogLevel): boolean {
    return LEVEL_ORDER[level] >= this.threshold;
  }

  debug(event: string, fields: Record<string, unknown> = {}, msg?: string): void {
    this.emit("debug", event, fields, msg);
  }

  info(event: string, fields: Record<string, unknown> = {}, msg?: string): void {
    this.emit("info", event, fields, msg);
  }

  warn(event: string, fields: Record<string, unknown> = {}, msg?: string): void {
    this.emit("warn", event, fields, msg);
  }

  error(event: string, fields: Record<string, unknown> = {}, msg?: string): void {
    this.emit("error", event, fields, msg);
  }

  /**
   * Emit an error with its message and (safely) selected error fields.
   * Error.message is carried as msg; stack traces are NEVER logged (they
   * can contain paths and internal shapes); unknown errors are logged as
   * non-Error values after redaction.
   *
   * String conversion is guarded: a null-prototype object (or any value
   * whose toString throws) satisfies `unknown` and must degrade to a typed
   * placeholder instead of throwing out of the diagnostic path.
   */
  errorFrom(event: string, err: unknown, fields: Record<string, unknown> = {}): void {
    const extra: Record<string, unknown> = { ...fields };
    if (err instanceof Error) {
      extra.errorName = err.name;
      const code = (err as { code?: unknown }).code;
      if (typeof code === "string" || typeof code === "number") {
        extra.errorCode = code;
      }
      this.emit("error", event, extra, err.message);
      return;
    }
    let summary: string;
    try {
      summary = String(err);
    } catch {
      summary = "<unstringifiable rejection reason>";
    }
    this.emit("error", event, extra, summary);
  }

  /** Core emit path. Silently drops records below the level threshold. */
  private emit(
    level: LogLevel,
    event: string,
    fields: Record<string, unknown>,
    msg?: string,
  ): void {
    if (!this.isEnabled(level)) {
      return;
    }
    if (!validEventName(event)) {
      throw new OpsError("INVALID_OPS_CONFIG", `invalid log event name: ${String(event)}`);
    }
    const redactedFields = redactValue(fields, { extraKeys: this.redactKeys });
    const redactedBase = redactValue(this.baseFields, { extraKeys: this.redactKeys });
    const record: LogRecord = {
      ts: new Date().toISOString(),
      level,
      service: this.service,
      event,
    };
    for (const [k, v] of Object.entries(redactedBase.value as Record<string, unknown>)) {
      // baseFields get the same reserved-name protection as per-call
      // fields: a base "level"/"event" must never replace the envelope.
      if (k === "ts" || k === "level" || k === "service" || k === "event" || k === "msg") {
        record[`f_${k}`] = v;
      } else {
        record[k] = v;
      }
    }
    for (const [k, v] of Object.entries(redactedFields.value as Record<string, unknown>)) {
      if (k === "ts" || k === "level" || k === "service" || k === "event" || k === "msg") {
        // Reserved names are namespaced under "f_" so a caller field can
        // never overwrite the envelope.
        record[`f_${k}`] = v;
      } else {
        record[k] = v;
      }
    }
    if (msg !== undefined) {
      const masked = redactValue(msg, { extraKeys: this.redactKeys });
      if ((masked.rules?.length ?? 0) > 0) {
        record.redacted = true;
      }
      record.msg = masked.value as string;
    }
    if (redactedFields.redactions > 0) {
      record.redacted = true;
    }
    let line: string;
    try {
      line = JSON.stringify(record);
    } catch {
      // Non-serializable residue (BigInt, cyclic) must never crash the
      // caller: serialize a minimal, guaranteed-plain record instead.
      line = JSON.stringify({
        ts: record.ts,
        level: record.level,
        service: record.service,
        event: record.event,
        redacted: true,
        msg: "log record was not serializable",
      });
    }
    this.sink(line);
  }
}

/** Parse one log line back into a record (for tests/tools). Returns null on malformed input. */
export function parseLogLine(line: string): LogRecord | null {
  try {
    const parsed: unknown = JSON.parse(line);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.ts !== "string" || typeof obj.level !== "string" || typeof obj.event !== "string") {
      return null;
    }
    return obj as unknown as LogRecord;
  } catch {
    return null;
  }
}
