/**
 * Metrics registry tests: registration validation, counter/gauge/histogram
 * behavior, Prometheus text export format, and the fail-closed series cap.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { MetricsRegistry } from "../src/metrics.ts";
import { OpsError } from "../src/errors.ts";

test("counter: increments, defaults, and per-label series", () => {
  const r = new MetricsRegistry();
  r.register({ name: "rung_requests_total", kind: "counter", help: "API requests" });
  r.register({
    name: "rung_requests_by_route_total",
    kind: "counter",
    help: "API requests by route",
    labels: ["route", "outcome"],
  });
  assert.equal(r.increment("rung_requests_total"), 1);
  assert.equal(r.increment("rung_requests_total"), 2);
  assert.equal(r.increment("rung_requests_total", {}, 5), 7);
  assert.equal(r.increment("rung_requests_by_route_total", { route: "/ladder/plan", outcome: "ok" }), 1);
  assert.equal(r.increment("rung_requests_by_route_total", { route: "/ladder/plan", outcome: "ok" }), 2);
  assert.equal(r.increment("rung_requests_by_route_total", { route: "/ladder/plan", outcome: "error" }), 1);
  assert.equal(r.counterValue("rung_requests_by_route_total", { route: "/ladder/plan", outcome: "error" }), 1);
});

test("counter rejects negative increments, floats and unknown metrics", () => {
  const r = new MetricsRegistry();
  r.register({ name: "c_total", kind: "counter", help: "c" });
  assert.throws(() => r.increment("c_total", {}, -1), OpsError);
  assert.throws(() => r.increment("c_total", {}, 1.5), OpsError);
  assert.throws(() => r.increment("nope"), OpsError);
  assert.throws(() => r.increment("c_total", { extra: "x" }), OpsError);
});

test("gauge: set arbitrary finite values, rejects non-finite, no increment", () => {
  const r = new MetricsRegistry();
  r.register({ name: "rung_ladder_live_rungs", kind: "gauge", help: "live rungs", labels: ["ladder"] });
  r.setGauge("rung_ladder_live_rungs", { ladder: "a" }, 4);
  r.setGauge("rung_ladder_live_rungs", { ladder: "a" }, 4.5);
  r.setGauge("rung_ladder_live_rungs", { ladder: "a" }, 0);
  assert.equal(r.counterValue("rung_ladder_live_rungs", { ladder: "a" }), 0);
  assert.throws(() => r.setGauge("rung_ladder_live_rungs", { ladder: "a" }, Number.NaN), OpsError);
  assert.throws(() => r.setGauge("rung_ladder_live_rungs", { ladder: "a" }, Infinity), OpsError);
  // increment() must not work on gauges (semantics differ: monotonic vs set).
  assert.throws(
    () => r.increment("rung_ladder_live_rungs", { ladder: "a" }, 1),
    /not a counter/,
  );
});

test("setGauge honors the series cap like increment and observe", () => {
  const r = new MetricsRegistry({ maxSeriesPerMetric: 2 });
  r.register({ name: "g_gauge", kind: "gauge", help: "g", labels: ["id"] });
  r.setGauge("g_gauge", { id: "a" }, 1);
  r.setGauge("g_gauge", { id: "b" }, 1);
  assert.throws(() => r.setGauge("g_gauge", { id: "c" }, 1), /maxSeries/);
  // Existing series still update fine.
  r.setGauge("g_gauge", { id: "a" }, 5);
  assert.equal(r.counterValue("g_gauge", { id: "a" }), 5);
});

test("series keys are unambiguous: NUL inside label values cannot collide", () => {
  const r = new MetricsRegistry();
  r.register({ name: "collide_total", kind: "counter", help: "c", labels: ["a", "b"] });
  r.increment("collide_total", { a: "x", b: "z" }, 1);
  // This value WOULD collide with {a:"x",b:"z"} under a naive name=value join.
  r.increment("collide_total", { a: "x\u0000b=y", b: "z" }, 1);
  assert.equal(r.counterValue("collide_total", { a: "x", b: "z" }), 1);
  assert.equal(r.counterValue("collide_total", { a: "x\u0000b=y", b: "z" }), 1);
  const text = r.exportText();
  assert.ok(text.includes('collide_total{a="x",b="z"} 1'));
  // The raw NUL byte renders verbatim inside the quoted label value.
  assert.ok(text.includes('collide_total{a="x\u0000b=y",b="z"} 1'));
});

test("histogram: cumulative bucket counts, sum, count", () => {
  const r = new MetricsRegistry();
  r.register({
    name: "rung_api_latency_seconds",
    kind: "histogram",
    help: "latency",
    buckets: [0.1, 0.5, 1, 5],
  });
  r.observe("rung_api_latency_seconds", {}, 0.05);
  r.observe("rung_api_latency_seconds", {}, 0.3);
  r.observe("rung_api_latency_seconds", {}, 2);
  r.observe("rung_api_latency_seconds", {}, 9);
  const snap = r.histogramSnapshot("rung_api_latency_seconds")!;
  // Cumulative: <=0.1 => 1, <=0.5 => 2, <=1 => 2, <=5 => 3.
  assert.deepEqual(snap.buckets, [1, 2, 2, 3]);
  assert.equal(snap.count, 4);
  assert.equal(snap.sum, 0.05 + 0.3 + 2 + 9);
  assert.deepEqual(snap.bounds, [0.1, 0.5, 1, 5]);
});

test("histogram rejects negative, non-finite observations and non-ascending buckets", () => {
  const r = new MetricsRegistry();
  r.register({ name: "h_seconds", kind: "histogram", help: "h", buckets: [1, 2] });
  assert.throws(() => r.observe("h_seconds", {}, -0.1), OpsError);
  assert.throws(() => r.observe("h_seconds", {}, Infinity), OpsError);
  assert.throws(() => r.observe("h_seconds", {}, NaN), OpsError);
  assert.throws(
    () => r.register({ name: "h_bad", kind: "histogram", help: "h", buckets: [2, 1] }),
    OpsError,
  );
  assert.throws(
    () => r.register({ name: "h_empty", kind: "histogram", help: "h", buckets: [] }),
    OpsError,
  );
});

test("registration validates names, kinds, label names and duplicates", () => {
  const r = new MetricsRegistry();
  const bad = [
    { name: "1bad", kind: "counter" as const, help: "x" },
    { name: "has space", kind: "counter" as const, help: "x" },
    { name: "bad-name", kind: "nope" as never, help: "x" },
    { name: "ok_name", kind: "counter" as const, help: "multi\nline" },
    { name: "ok_name2", kind: "counter" as const, help: "x", labels: ["bad-label"] },
    { name: "ok_name3", kind: "counter" as const, help: "x", labels: ["dup", "dup"] },
    { name: "ok_name4", kind: "counter" as const, help: "x", buckets: [1] },
  ];
  for (const def of bad) {
    assert.throws(() => r.register(def as never), OpsError);
  }
  r.register({ name: "good_total", kind: "counter", help: "x" });
  r.register({ name: "good_total", kind: "counter", help: "x" }); // idempotent
  assert.throws(
    () => r.register({ name: "good_total", kind: "gauge", help: "x" }),
    OpsError,
  );
});

test("exportText emits HELP/TYPE for every registered metric even with no series", () => {
  const r = new MetricsRegistry();
  r.register({ name: "empty_total", kind: "counter", help: "no series yet" });
  const text = r.exportText();
  const lines = text.split("\n");
  assert.equal(lines[lines.length - 1], "", "export ends with a newline");
  assert.deepEqual(lines.slice(0, -1), [
    "# HELP empty_total no series yet",
    "# TYPE empty_total counter",
  ]);
});

test("exportText: exact Prometheus text format for counters, gauges and histograms", () => {
  const r = new MetricsRegistry();
  r.register({ name: "rung_requests_total", kind: "counter", help: "Total requests", labels: ["route"] });
  r.register({ name: "rung_queue_depth", kind: "gauge", help: "Queue depth" });
  r.register({
    name: "rung_api_latency_seconds",
    kind: "histogram",
    help: "Latency",
    labels: ["route"],
    buckets: [0.5, 1],
  });
  r.increment("rung_requests_total", { route: "/ladder/plan" }, 3);
  r.increment("rung_requests_total", { route: "/discovery/filter" }, 1);
  r.setGauge("rung_queue_depth", {}, 7);
  r.observe("rung_api_latency_seconds", { route: "/ladder/plan" }, 0.25);
  r.observe("rung_api_latency_seconds", { route: "/ladder/plan" }, 0.75);
  r.observe("rung_api_latency_seconds", { route: "/ladder/plan" }, 3);

  const text = r.exportText();
  assert.equal(
    text,
    [
      "# HELP rung_api_latency_seconds Latency",
      "# TYPE rung_api_latency_seconds histogram",
      'rung_api_latency_seconds_bucket{route="/ladder/plan",le="0.5"} 1',
      'rung_api_latency_seconds_bucket{route="/ladder/plan",le="1"} 2',
      'rung_api_latency_seconds_bucket{route="/ladder/plan",le="+Inf"} 3',
      'rung_api_latency_seconds_sum{route="/ladder/plan"} 4',
      'rung_api_latency_seconds_count{route="/ladder/plan"} 3',
      "# HELP rung_queue_depth Queue depth",
      "# TYPE rung_queue_depth gauge",
      "rung_queue_depth 7",
      "# HELP rung_requests_total Total requests",
      "# TYPE rung_requests_total counter",
      'rung_requests_total{route="/discovery/filter"} 1',
      'rung_requests_total{route="/ladder/plan"} 3',
      "",
    ].join("\n"),
  );
});

test("exportText escapes label values and help text", () => {
  const r = new MetricsRegistry();
  r.register({ name: "esc_total", kind: "counter", help: 'help with \\ and "quotes"', labels: ["who"] });
  r.increment("esc_total", { who: 'say "hi"\\' });
  const text = r.exportText();
  assert.ok(text.includes('# HELP esc_total help with \\\\ and "quotes"'));
  assert.ok(text.includes('esc_total{who="say \\"hi\\"\\\\"} 1'));
});

test("exportText sorts metrics and series deterministically", () => {
  const r = new MetricsRegistry();
  r.register({ name: "z_total", kind: "counter", help: "z", labels: ["k"] });
  r.register({ name: "a_total", kind: "counter", help: "a", labels: ["k"] });
  r.increment("z_total", { k: "x" });
  r.increment("a_total", { k: "y" });
  r.increment("a_total", { k: "x" });
  const text = r.exportText();
  const aIdx = text.indexOf("# HELP a_total");
  const zIdx = text.indexOf("# HELP z_total");
  assert.ok(aIdx < zIdx, "metrics sorted by name");
  const xIdx = text.indexOf('a_total{k="x"}');
  const yIdx = text.indexOf('a_total{k="y"}');
  assert.ok(xIdx < yIdx, "series sorted by label values");
});

test("series cap is fail-closed: a new series beyond maxSeries is refused", () => {
  const r = new MetricsRegistry({ maxSeriesPerMetric: 2 });
  r.register({ name: "capped_total", kind: "counter", help: "c", labels: ["id"] });
  r.increment("capped_total", { id: "a" });
  r.increment("capped_total", { id: "b" });
  assert.throws(() => r.increment("capped_total", { id: "c" }), OpsError);
  // Existing series still update fine.
  assert.equal(r.increment("capped_total", { id: "a" }), 2);
});

test("maxSeriesPerMetric must be a positive integer", () => {
  assert.throws(() => new MetricsRegistry({ maxSeriesPerMetric: 0 }), OpsError);
  assert.throws(() => new MetricsRegistry({ maxSeriesPerMetric: -5 }), OpsError);
  assert.throws(() => new MetricsRegistry({ maxSeriesPerMetric: 1.5 }), OpsError);
});

test("histogram export renders decimal bounds without exponent noise", () => {
  const r = new MetricsRegistry();
  r.register({ name: "t_seconds", kind: "histogram", help: "t", buckets: [0.001, 2.5] });
  r.observe("t_seconds", {}, 0.0005);
  const text = r.exportText();
  assert.ok(text.includes('le="0.001"'), text);
  assert.ok(text.includes('le="2.5"'), text);
});

test("numeric values round-trip exactly: tiny, huge and negative-exponent values", () => {
  const r = new MetricsRegistry();
  r.register({ name: "g_tiny", kind: "gauge", help: "g" });
  r.register({ name: "g_big", kind: "gauge", help: "g" });
  r.register({ name: "g_frac", kind: "gauge", help: "g" });
  r.setGauge("g_tiny", {}, 1e-12);
  r.setGauge("g_big", {}, 1e30);
  r.setGauge("g_frac", {}, 4.5);
  const text = r.exportText();
  assert.ok(text.includes("g_tiny 1e-12"), text);
  assert.ok(text.includes("g_big 1e+30"), text);
  assert.ok(text.includes("g_frac 4.5"), text);
  assert.ok(!text.includes("g_big 1e+3 "), "exponent must not be truncated");
});

test("histogram registration rejects the reserved `le` label", () => {
  const r = new MetricsRegistry();
  assert.throws(
    () => r.register({ name: "h_le", kind: "histogram", help: "h", labels: ["le"], buckets: [1] }),
    /reserved name: le/,
  );
  // A counter may still use `le` (no generated samples collide there).
  r.register({ name: "c_le", kind: "counter", help: "c", labels: ["le"] });
});

test("sample-name collisions between histograms and other metrics are rejected in both orders", () => {
  const r = new MetricsRegistry();
  r.register({ name: "latency_count", kind: "counter", help: "c" });
  assert.throws(
    () => r.register({ name: "latency", kind: "histogram", help: "h", buckets: [1] }),
    /collides with the registered metric/,
  );
  const r2 = new MetricsRegistry();
  r2.register({ name: "latency", kind: "histogram", help: "h", buckets: [1] });
  assert.throws(
    () => r2.register({ name: "latency_count", kind: "counter", help: "c" }),
    /collides with the sample name emitted by the histogram/,
  );
  assert.throws(
    () => r2.register({ name: "latency_sum", kind: "gauge", help: "g" }),
    OpsError,
  );
  assert.throws(
    () => r2.register({ name: "latency_bucket", kind: "counter", help: "c" }),
    OpsError,
  );
  // Identical re-registration of the histogram itself is still fine.
  r2.register({ name: "latency", kind: "histogram", help: "h", buckets: [1] });
});
