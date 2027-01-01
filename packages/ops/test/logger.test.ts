/**
 * Structured logger tests: JSON envelope shape, level filtering, key and
 * value redaction before serialization, reserved-field protection, and
 * never-throw behavior on unserializable payloads.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { StructuredLogger, parseLogLine, type LogRecord } from "../src/logger.ts";
import { REDACTED } from "../src/redact.ts";
import { OpsError } from "../src/errors.ts";

/** Collect sink lines with a fixed timestamp source (ts is real time; shape-checked). */
function captureLogger(options: ConstructorParameters<typeof StructuredLogger>[0] = {}) {
  const lines: string[] = [];
  const logger = new StructuredLogger({
    ...options,
    sink: (line) => lines.push(line),
  });
  return { logger, lines };
}

test("emits one-line JSON with the required envelope fields", () => {
  const { logger, lines } = captureLogger({ service: "rung-api" });
  logger.info("ladder.planned", { rungCount: 4 }, "planned a ladder");
  assert.equal(lines.length, 1);
  const rec = parseLogLine(lines[0]!) as LogRecord | null;
  assert.ok(rec, "line must parse as JSON");
  assert.equal(rec!.service, "rung-api");
  assert.equal(rec!.level, "info");
  assert.equal(rec!.event, "ladder.planned");
  assert.equal(rec!.msg, "planned a ladder");
  assert.equal(rec!.rungCount, 4);
  assert.match(rec!.ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
  assert.equal(lines[0]!.includes("\n"), false, "line must be single-line");
});

test("levels filter: warn logger drops debug and info", () => {
  const { logger, lines } = captureLogger({ level: "warn" });
  logger.debug("a.debug");
  logger.info("a.info");
  logger.warn("a.warn");
  logger.error("a.error");
  assert.equal(lines.length, 2);
  assert.equal(parseLogLine(lines[0]!)!.event, "a.warn");
  assert.equal(parseLogLine(lines[1]!)!.event, "a.error");
});

test("isEnabled reflects the threshold", () => {
  const { logger } = captureLogger({ level: "warn" });
  assert.equal(logger.isEnabled("debug"), false);
  assert.equal(logger.isEnabled("info"), false);
  assert.equal(logger.isEnabled("warn"), true);
  assert.equal(logger.isEnabled("error"), true);
});

test("sensitive keys are redacted before serialization", () => {
  const { logger, lines } = captureLogger();
  logger.info("auth.attempt", {
    authorization: "Bearer supersecrettoken",
    user: "alice",
    headers: { cookie: "session=xyz" },
  });
  const rec = parseLogLine(lines[0]!)!;
  assert.equal(rec.authorization, REDACTED);
  assert.equal(rec.user, "alice");
  assert.equal((rec.headers as Record<string, string>).cookie, REDACTED);
  assert.equal(rec.redacted, true);
  assert.ok(!lines[0]!.includes("supersecrettoken"));
  assert.ok(!lines[0]!.includes("session=xyz"));
});

test("bearer tokens inside plain string fields are masked", () => {
  const { logger, lines } = captureLogger();
  logger.info("proxy.note", { detail: "forwarded with Bearer eyJhbGciOiJub25lIn0.oops.oops" });
  const rec = parseLogLine(lines[0]!)!;
  assert.equal(rec.detail, "forwarded with [REDACTED]");
});

test("msg is masked when it carries secret-looking material", () => {
  const { logger, lines } = captureLogger();
  logger.error("x.y", {}, "failed with Bearer abcdefghijklmnop");
  const rec = parseLogLine(lines[0]!)!;
  assert.equal(rec.msg, "failed with [REDACTED]");
  assert.equal(rec.redacted, true);
});

test("reserved envelope names cannot be overwritten by caller fields", () => {
  const { logger, lines } = captureLogger({ service: "svc" });
  logger.info("e.f", { event: "spoofed", level: "error", ts: "nope", msg: "nope" });
  const rec = parseLogLine(lines[0]!)!;
  assert.equal(rec.event, "e.f");
  assert.equal(rec.level, "info");
  assert.equal(rec.service, "svc");
  assert.equal(rec.f_event, "spoofed");
  assert.equal(rec.f_level, "error");
});

test("errorFrom logs name/code but never a stack trace", () => {
  const { logger, lines } = captureLogger();
  class OpsLike extends Error {
    code = "CONFIG_BAD_VALUE";
    constructor(message: string) {
      super(message);
      this.name = "OpsLike";
    }
  }
  logger.errorFrom("cfg.fail", new OpsLike("bad port"), { port: 99_999 });
  const rec = parseLogLine(lines[0]!)!;
  assert.equal(rec.level, "error");
  assert.equal(rec.errorName, "OpsLike");
  assert.equal(rec.errorCode, "CONFIG_BAD_VALUE");
  assert.equal(rec.msg, "bad port");
  assert.ok(!lines[0]!.includes("at "), "no stack frame text");
  assert.ok(!lines[0]!.includes("logger.test"), "no file paths from stacks");
});

test("errorFrom handles non-Error values", () => {
  const { logger, lines } = captureLogger();
  logger.errorFrom("x.y", "plain failure string");
  const rec = parseLogLine(lines[0]!)!;
  assert.equal(rec.msg, "plain failure string");
});

test("errorFrom never throws on unstringifiable rejection reasons", () => {
  const { logger, lines } = captureLogger();
  // A null-prototype object has no toString and cannot convert to primitive.
  logger.errorFrom("request.failed", Object.create(null));
  const rec = parseLogLine(lines[0]!)!;
  assert.equal(rec.msg, "<unstringifiable rejection reason>");
  // An object whose toString throws must also degrade, not crash.
  const hostile: Record<string, unknown> = {};
  hostile.toString = () => {
    throw new Error("boom");
  };
  logger.errorFrom("request.failed", hostile);
  assert.equal(parseLogLine(lines[1]!)!.msg, "<unstringifiable rejection reason>");
});

test("unknown level / bad sink / bad service fail fast at construction", () => {
  assert.throws(() => new StructuredLogger({ level: "loud" as never }), OpsError);
  assert.throws(() => new StructuredLogger({ sink: 42 as never }), OpsError);
  assert.throws(() => new StructuredLogger({ service: "x".repeat(65) }), OpsError);
});

test("malformed event names throw (programmer error, not data)", () => {
  const { logger } = captureLogger();
  assert.throws(() => logger.info("has spaces"), OpsError);
  assert.throws(() => logger.info(""), OpsError);
  assert.throws(() => logger.info("x".repeat(129)), OpsError);
});

test("unserializable payloads degrade to a plain redacted record, never throw", () => {
  const { logger, lines } = captureLogger();
  const cyclic: Record<string, unknown> = { name: "ladder" };
  cyclic.self = cyclic;
  logger.info("odd.payload", { weird: cyclic, big: 1n });
  assert.equal(lines.length, 1);
  const rec = parseLogLine(lines[0]!)!;
  assert.equal(rec.event, "odd.payload");
  assert.equal(rec.redacted, true);
  assert.equal(rec.msg, "log record was not serializable");
});

test("baseFields are stamped on every line and redacted too", () => {
  const { logger, lines } = captureLogger({ baseFields: { env: "test", apiKey: "sk-live-1234567890abcdef" } });
  logger.info("e.one");
  logger.warn("e.two");
  for (const line of lines) {
    const rec = parseLogLine(line)!;
    assert.equal(rec.env, "test");
    assert.equal(rec.apiKey, REDACTED);
    assert.ok(!line.includes("sk-live"));
  }
});

test("baseFields cannot overwrite reserved envelope names", () => {
  const { logger, lines } = captureLogger({
    service: "svc",
    baseFields: { level: "debug", event: "hijacked", ts: "nope", msg: "nope" },
  });
  logger.error("request.failed");
  const rec = parseLogLine(lines[0]!)!;
  assert.equal(rec.level, "error");
  assert.equal(rec.event, "request.failed");
  assert.match(rec.ts as unknown as string, /^\d{4}-/);
  assert.equal(rec.f_level, "debug");
  assert.equal(rec.f_event, "hijacked");
});

test("parseLogLine rejects malformed lines", () => {
  assert.equal(parseLogLine("not json"), null);
  assert.equal(parseLogLine("[1,2]"), null);
  assert.equal(parseLogLine('{"ts":1}'), null);
  assert.ok(parseLogLine('{"ts":"2027-01-01T00:00:00Z","level":"info","event":"e"}') !== null);
});
