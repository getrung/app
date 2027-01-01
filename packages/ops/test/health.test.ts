/**
 * Health/readiness tests: report shape, aggregation semantics
 * (pass/fail/warn -> ready/degraded/not-ready), check isolation.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  booleanCheck,
  buildHealthReport,
  runReadinessChecks,
  type HealthCheckResult,
} from "../src/health.ts";
import { OpsError } from "../src/errors.ts";

test("buildHealthReport returns ok:true with the given facts", () => {
  const report = buildHealthReport({ service: "rung-api", version: "0.1.0", ts: "2027-01-01T00:00:00Z" });
  assert.deepEqual(report, {
    ok: true,
    service: "rung-api",
    version: "0.1.0",
    ts: "2027-01-01T00:00:00Z",
  });
});

test("buildHealthReport validates its inputs", () => {
  assert.throws(() => buildHealthReport({ service: "", version: "1", ts: "2027-01-01T00:00:00Z" }), OpsError);
  assert.throws(() => buildHealthReport({ service: "s", version: "", ts: "2027-01-01T00:00:00Z" }), OpsError);
  assert.throws(() => buildHealthReport({ service: "s", version: "1", ts: "yesterday" }), OpsError);
});

test("all passing checks aggregate to ready", () => {
  const agg = runReadinessChecks([() => ({ status: "pass" }), booleanCheck(() => true, "unused")]);
  assert.equal(agg.ready, true);
  assert.equal(agg.state, "ready");
  assert.equal(agg.checks.length, 2);
  assert.equal(agg.checks[0]!.status, "pass");
});

test("any failing check makes the aggregate not-ready", () => {
  const agg = runReadinessChecks([
    () => ({ status: "pass" }),
    () => ({ status: "fail", detail: "chain adapter not connected" }),
  ]);
  assert.equal(agg.ready, false);
  assert.equal(agg.state, "not-ready");
});

test("a warn degrades the aggregate and readiness goes false", () => {
  const agg = runReadinessChecks([() => ({ status: "warn", detail: "slow disk" })]);
  assert.equal(agg.state, "degraded");
  // ready is true only when EVERY check passed; a degraded service must
  // not keep receiving traffic based on the boolean alone.
  assert.equal(agg.ready, false);
});

test("checks run to completion even when one fails (full report)", () => {
  const ran: number[] = [];
  const agg = runReadinessChecks([
    () => {
      ran.push(1);
      return { status: "fail", detail: "first fails" };
    },
    () => {
      ran.push(2);
      return { status: "pass" };
    },
    () => {
      ran.push(3);
      return { status: "pass" };
    },
  ]);
  assert.deepEqual(ran, [1, 2, 3]);
  assert.equal(agg.checks.length, 3);
});

test("a throwing check becomes a fail with the error message, never crashes", () => {
  const agg = runReadinessChecks([
    () => {
      throw new Error("disk on fire");
    },
    () => ({ status: "pass" }),
  ]);
  assert.equal(agg.ready, false);
  assert.equal(agg.checks[0]!.status, "fail");
  assert.equal(agg.checks[0]!.detail, "disk on fire");
  assert.equal(agg.checks[1]!.status, "pass");
});

test("malformed check results are normalized into fails", () => {
  const agg = runReadinessChecks([
    () => 42 as unknown as HealthCheckResult,
    () => ({ status: "banana" }) as unknown as HealthCheckResult,
    () => ({ status: "fail" }), // fail without detail
    null as never,
  ]);
  assert.equal(agg.ready, false);
  for (const check of agg.checks) {
    assert.equal(check.status, "fail");
    assert.ok(check.detail && check.detail.length > 0);
  }
});

test("an empty check list is vacuously ready", () => {
  const agg = runReadinessChecks([]);
  assert.equal(agg.ready, true);
  assert.equal(agg.state, "ready");
});

test("booleanCheck produces pass/fail from a live condition", () => {
  let ok = true;
  const agg = runReadinessChecks([booleanCheck(() => ok, "config missing")]);
  assert.equal(agg.state, "ready");
  ok = false;
  const agg2 = runReadinessChecks([booleanCheck(() => ok, "config missing")]);
  assert.equal(agg2.state, "not-ready");
  assert.equal(agg2.checks[0]!.detail, "config missing");
  assert.throws(() => booleanCheck("not-a-function" as never, "d"), OpsError);
  assert.throws(() => booleanCheck(() => true, ""), OpsError);
});
