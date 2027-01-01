/**
 * Cross-module integration: logger + audit + metrics + config + health +
 * security working together the way a service startup path would use them.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { StructuredLogger, parseLogLine } from "../src/logger.ts";
import { AuditWriter, parseAuditJsonl, verifyAuditChain } from "../src/audit.ts";
import { MetricsRegistry } from "../src/metrics.ts";
import { loadConfig } from "../src/config.ts";
import { buildHealthReport, runReadinessChecks } from "../src/health.ts";
import { buildCorsPolicy, securityHeaders } from "../src/security.ts";

test("a service startup path: config -> logger -> audit -> metrics -> health", () => {
  // 1. Fail-closed config with every gate the lane cares about.
  const config = loadConfig(
    {
      keys: [
        { name: "RUNG_LOG_LEVEL", type: "enum", required: true, values: ["debug", "info", "warn", "error"] },
        { name: "RUNG_CHAIN_MODE", type: "enum", required: false, values: ["simulator", "real"], default: "simulator" },
        { name: "RUNG_AUDIT_ENABLED", type: "bool", required: false, default: true },
      ],
    },
    { RUNG_LOG_LEVEL: "info" },
  );
  assert.equal(config.RUNG_CHAIN_MODE, "simulator");

  // 2. Logger with an injected sink (no stdout in tests).
  const lines: string[] = [];
  const logger = new StructuredLogger({
    service: "rung-api",
    level: config.RUNG_LOG_LEVEL as "info",
    sink: (line) => lines.push(line),
  });

  // 3. Audit chain for the lifecycle.
  const audit = new AuditWriter();
  const e1 = audit.append({
    ts: "2027-01-01T08:00:00Z",
    kind: "lifecycle",
    actor: "system",
    action: "service.start",
    outcome: "ok",
  });
  const e2 = audit.append({
    ts: "2027-01-01T08:00:01Z",
    kind: "security",
    actor: "api",
    action: "request.rejected",
    outcome: "denied",
    subject: "origin=https://evil.example",
  });
  audit.append({
    ts: "2027-01-01T08:00:02Z",
    kind: "lifecycle",
    actor: "system",
    action: "service.stop",
    outcome: "ok",
  });

  // 4. Metrics for the same traffic.
  const metrics = new MetricsRegistry();
  metrics.register({ name: "rung_requests_total", kind: "counter", help: "Total", labels: ["outcome"] });
  metrics.register({ name: "rung_audit_entries_total", kind: "counter", help: "Audit entries" });
  metrics.increment("rung_requests_total", { outcome: "ok" }, 1);
  metrics.increment("rung_requests_total", { outcome: "denied" }, 1);
  metrics.increment("rung_audit_entries_total", {}, 3);
  const text = metrics.exportText();
  assert.ok(text.includes('rung_requests_total{outcome="denied"} 1'));
  assert.ok(text.includes("rung_audit_entries_total 3"));

  // 5. Health: audit chain verification as a readiness check.
  const chain = parseAuditJsonl([e1, e2].map((e) => audit.serializeLine(e)).join("\n"));
  const agg = runReadinessChecks([
    () =>
      verifyAuditChain(chain.entries).valid
        ? { status: "pass" }
        : { status: "fail", detail: "audit chain broken" },
    () => (config.RUNG_CHAIN_MODE === "real" ? { status: "warn", detail: "real adapter is a stub" } : { status: "pass" }),
  ]);
  assert.equal(agg.state, "ready");

  // 6. Everything the process emitted is structured, redacted and parseable.
  logger.info("service.ready", {
    authorization: "Bearer should-not-appear",
    checks: agg.checks.length,
    port: "Bearer abcdefghijklmnop",
  });
  assert.equal(lines.length, 1);
  const rec = parseLogLine(lines[0]!)!;
  assert.equal(rec.event, "service.ready");
  assert.equal(rec.authorization, "[REDACTED]");
  assert.ok(!lines[0]!.includes("should-not-appear"));

  // 7. The full audit file verifies end to end.
  const all = audit.all();
  const full = parseAuditJsonl(all.map((e) => audit.serializeLine(e)).join("\n"));
  const verdict = verifyAuditChain(full.entries);
  assert.equal(verdict.valid, true);
  assert.equal(verdict.entriesChecked, 3);
});

test("security headers + CORS compose into one response header map", () => {
  const policy = buildCorsPolicy({ allowedOrigins: ["https://rung.example"] });
  const headers: Record<string, string> = { ...securityHeaders(), ...policy.headersFor("https://rung.example") };
  assert.equal(headers["access-control-allow-origin"], "https://rung.example");
  assert.equal(headers["x-frame-options"], "DENY");
  // Denied origin: still the security baseline, no CORS grant.
  const denied: Record<string, string> = { ...securityHeaders(), ...policy.headersFor("https://evil.example") };
  assert.equal(denied["access-control-allow-origin"], undefined);
  assert.equal(denied["x-content-type-options"], "nosniff");
});

test("an audit-chain tamper shows up as not-ready through the health path", () => {
  const audit = new AuditWriter();
  audit.append({ ts: "2027-01-01T08:00:00Z", kind: "lifecycle", actor: "system", action: "a", outcome: "ok" });
  audit.append({ ts: "2027-01-01T08:00:01Z", kind: "lifecycle", actor: "system", action: "b", outcome: "ok" });
  const lines = audit.all().map((e) => audit.serializeLine(e));
  // Tamper with the first line after it was written.
  const forged = lines.map((l, i) => (i === 0 ? l.replace('"action":"a"', '"action":"hacked"') : l));
  const parsed = parseAuditJsonl(forged.join("\n"));
  const verdict = verifyAuditChain(parsed.entries);
  const agg = runReadinessChecks([
    () =>
      verdict.valid
        ? { status: "pass" }
        : { status: "fail", detail: `audit chain: ${verdict.message ?? "broken"}` },
  ]);
  assert.equal(agg.state, "not-ready");
  assert.match(agg.checks[0]!.detail!, /audit chain/);
});
