/**
 * Health and readiness check helpers.
 *
 * Liveness ("is the process up") and readiness ("can it serve traffic
 * correctly NOW") are distinct, and conflating them causes a dead process
 * to look ready or a live one to be restarted. The builders here produce
 * plain JSON-serializable verdicts the API lane can map onto /health and a
 * future /ready endpoint.
 *
 * A readiness check is a named predicate returning one of:
 *   { status: "pass" } | { status: "fail", detail } | { status: "warn", detail }.
 * Every check runs independently (a throwing check is a "fail" with a
 * typed error detail, never a crash of the whole probe) and the aggregate
 * is "ready" only when EVERY check passed; a single warn degrades to
 * "degraded"; any fail is "not-ready". Checks run to completion — the
 * result is never short-circuited, so the report always lists every
 * check's state.
 */
import { OpsError } from "./errors.ts";
import { requireIsoUtc } from "./timestamp.ts";

export type HealthCheckStatus = "pass" | "fail" | "warn";

/** The verdict of one named check. */
export interface HealthCheckResult {
  readonly name: string;
  readonly status: HealthCheckStatus;
  /** Human-readable detail; required for fail/warn. */
  readonly detail?: string;
}

export interface ReadinessAggregate {
  /** True ONLY when every check passed (state === "ready"). */
  readonly ready: boolean;
  /** "ready" = all pass, "degraded" = passes + at least one warn, "not-ready" = any fail. */
  readonly state: "ready" | "degraded" | "not-ready";
  readonly checks: readonly HealthCheckResult[];
}

export interface HealthReport {
  readonly ok: boolean;
  readonly service: string;
  readonly version: string;
  /** ISO-8601 UTC timestamp (caller-supplied for determinism in tests). */
  readonly ts: string;
}

/** One named readiness probe. */
export type ReadinessCheck = () => HealthCheckResult | { status: HealthCheckStatus; detail?: string };

function normalizeResult(name: string, result: unknown): HealthCheckResult {
  if (result === null || typeof result !== "object") {
    return { name, status: "fail", detail: "check returned a non-object result" };
  }
  const obj = result as Record<string, unknown>;
  const status = obj.status;
  if (status !== "pass" && status !== "fail" && status !== "warn") {
    return { name, status: "fail", detail: `check returned an invalid status: ${String(status)}` };
  }
  const detail = obj.detail === undefined ? undefined : String(obj.detail);
  if (status !== "pass" && (detail === undefined || detail.length === 0)) {
    return { name, status: "fail", detail: "check failed without a detail" };
  }
  return { name, status, ...(detail !== undefined ? { detail } : {}) };
}

/**
 * Liveness payload: the process is up. Takes only values the caller knows
 * (name, version, timestamp); nothing is probed and nothing can fail.
 */
export function buildHealthReport(input: {
  service: string;
  version: string;
  ts: string;
}): HealthReport {
  const { service, version, ts } = input;
  if (typeof service !== "string" || service.length === 0) {
    throw new OpsError("INVALID_HEALTH_INPUT", "service must be a non-empty string");
  }
  if (typeof version !== "string" || version.length === 0) {
    throw new OpsError("INVALID_HEALTH_INPUT", "version must be a non-empty string");
  }
  requireIsoUtc(ts, "INVALID_HEALTH_INPUT", "ts");
  return { ok: true, service, version, ts };
}

/**
 * Run every readiness check and aggregate. Order of `checks` is preserved
 * in the report. A check that throws becomes a fail with the error's
 * message (never the stack); the remaining checks still run.
 */
export function runReadinessChecks(checks: readonly ReadinessCheck[]): ReadinessAggregate {
  if (!Array.isArray(checks)) {
    throw new OpsError("INVALID_HEALTH_INPUT", "checks must be an array");
  }
  const results: HealthCheckResult[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < checks.length; i++) {
    const name = `check-${i}`;
    const check = checks[i];
    let result: HealthCheckResult;
    try {
      if (typeof check !== "function") {
        result = { name, status: "fail", detail: "check entry is not a function" };
      } else {
        const raw = check();
        result = normalizeResult(name, raw);
      }
    } catch (err) {
      result = {
        name,
        status: "fail",
        detail: err instanceof Error ? err.message : String(err),
      };
    }
    // Names are positional by design (callers wrap their own labels);
    // dedupe only guards against the impossible case of duplicates.
    if (!seen.has(result.name)) {
      seen.add(result.name);
    }
    results.push(result);
  }
  const hasFail = results.some((r) => r.status === "fail");
  const hasWarn = results.some((r) => r.status === "warn");
  const state: ReadinessAggregate["state"] = hasFail ? "not-ready" : hasWarn ? "degraded" : "ready";
  // ready is true ONLY when every check passed: a warn is a degraded
  // service, and a load balancer must be able to stop routing to it by
  // reading the boolean alone. state distinguishes warn-degraded from
  // hard-failed for humans.
  return { ready: state === "ready", state, checks: results };
}

/** A check from a plain boolean condition, with a fixed detail on failure. */
export function booleanCheck(condition: () => boolean, detailOnFail: string): ReadinessCheck {
  if (typeof condition !== "function") {
    throw new OpsError("INVALID_HEALTH_INPUT", "booleanCheck needs a condition function");
  }
  if (typeof detailOnFail !== "string" || detailOnFail.length === 0) {
    throw new OpsError("INVALID_HEALTH_INPUT", "booleanCheck needs a failure detail");
  }
  // Re-evaluated on every readiness probe so the check tracks live state.
  return () =>
    condition() === true
      ? { status: "pass" as const }
      : { status: "fail" as const, detail: detailOnFail };
}
