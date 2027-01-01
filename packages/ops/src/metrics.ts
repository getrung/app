/**
 * Metrics registry for Rung services: counters, labeled counters and
 * histograms with a Prometheus text-format (exposition format 0.0.4)
 * exporter.
 *
 * Design notes:
 *  - Monotonic integer counters only (the use case is request/error counts);
 *    a negative increment is a typed error, not a silent clamp.
 *  - Labeled series are bounded by maxSeries to stop label-value explosions
 *    (unbounded user-controlled label values are a memory leak and a
 *    cardinality bomb); the limit is fail-closed: further observations of a
 *    NEW series are rejected with INVALID_METRIC.
 *  - Histograms use fixed explicit bucket bounds (no auto-scaling) so the
 *    export is stable across processes; the +Inf bucket is implicit.
 *  - Names must match [a-zA-Z_:][a-zA-Z0-9_:]* (Prometheus metric names);
 *    label names [a-zA-Z_][a-zA-Z0-9_]*. Enforced at registration.
 *  - `help` and `type` lines are emitted for every registered metric, even
 *    with zero series, so scrapers see the full declared surface.
 *
 * Pure in-memory. No I/O. Export is a pure string build.
 */
import { OpsError } from "./errors.ts";

const METRIC_NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export type MetricKind = "counter" | "gauge" | "histogram";

/** Escaping per the Prometheus text format. */
function escapeLabelValue(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/"/g, '\\"');
}

function escapeHelp(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
}

/**
 * Render a number per the text format: integers as integers, non-finite
 * values as their reserved tokens, everything else with JavaScript's
 * shortest round-trip representation (String()). That preserves tiny
 * (1e-12) and huge (1e30) values exactly, unlike toFixed-based formatting
 * which collapses small values to 0 and corrupts exponents.
 */
function renderNumber(value: number): string {
  if (Number.isInteger(value) && Number.isSafeInteger(value)) {
    return String(value);
  }
  if (!Number.isFinite(value)) {
    return value > 0 ? "+Inf" : Number.isNaN(value) ? "NaN" : "-Inf";
  }
  const text = String(value);
  // The format expects "Inf"/"+Inf"/"NaN"; String(-Infinity) is "-Infinity"
  // so normalize the suffix.
  return text === "-Infinity" ? "-Inf" : text;
}

interface CounterSeries {
  labels: Readonly<Record<string, string>>;
  value: number;
}

interface HistogramSeries {
  labels: Readonly<Record<string, string>>;
  /** Cumulative counts per configured bucket (bucket[i] = count <= bounds[i]). */
  bucketCounts: number[];
  sum: number;
  count: number;
}

export interface MetricDefinition {
  name: string;
  kind: MetricKind;
  help: string;
  /** For counters/gauges: label names (fixed order). */
  labels?: readonly string[];
  /** For histograms: ascending finite bucket upper bounds. */
  buckets?: readonly number[];
}

/** One registered metric's full state. */
interface MetricState {
  def: Required<Pick<MetricDefinition, "name" | "kind" | "help">> &
    Pick<MetricDefinition, "labels" | "buckets">;
  counters: Map<string, CounterSeries>;
  histograms: Map<string, HistogramSeries>;
}

/** Validate a metric definition; throws OpsError(INVALID_METRIC) on bad input. */
function validateDefinition(def: MetricDefinition): void {
  if (def === null || typeof def !== "object") {
    throw new OpsError("INVALID_METRIC", "metric definition must be an object");
  }
  if (typeof def.name !== "string" || !METRIC_NAME_RE.test(def.name)) {
    throw new OpsError("INVALID_METRIC", `invalid metric name: ${String(def.name)}`);
  }
  if (def.kind !== "counter" && def.kind !== "gauge" && def.kind !== "histogram") {
    throw new OpsError("INVALID_METRIC", `invalid metric kind: ${String(def.kind)}`);
  }
  if (typeof def.help !== "string" || def.help.includes("\n")) {
    throw new OpsError("INVALID_METRIC", "metric help must be a single-line string");
  }
  const labels = def.labels ?? [];
  const seen = new Set<string>();
  for (const label of labels) {
    if (typeof label !== "string" || !LABEL_NAME_RE.test(label)) {
      throw new OpsError("INVALID_METRIC", `invalid label name: ${String(label)}`);
    }
    if (seen.has(label)) {
      throw new OpsError("INVALID_METRIC", `duplicate label name: ${label}`);
    }
    seen.add(label);
    // `le` is reserved for histogram bucket bounds in the text format; a
    // user `le` label would emit duplicate label names on _bucket samples.
    if (def.kind === "histogram" && label === "le") {
      throw new OpsError("INVALID_METRIC", "histogram labels cannot use the reserved name: le");
    }
  }
  if (def.kind === "histogram") {
    const buckets = def.buckets ?? [];
    if (buckets.length === 0) {
      throw new OpsError("INVALID_METRIC", "histogram needs at least one bucket bound");
    }
    let prev = -Infinity;
    for (const b of buckets) {
      if (typeof b !== "number" || !Number.isFinite(b)) {
        throw new OpsError("INVALID_METRIC", "histogram bucket bounds must be finite numbers");
      }
      if (b <= prev) {
        throw new OpsError("INVALID_METRIC", "histogram bucket bounds must be strictly ascending");
      }
      prev = b;
    }
  } else if (def.buckets !== undefined) {
    throw new OpsError("INVALID_METRIC", "buckets are only valid on histograms");
  }
}

function seriesKey(def: MetricState["def"], labels: Readonly<Record<string, string>>): string {
  const names = def.labels ?? [];
  // JSON.stringify over the ordered [name, value] pairs is injective: a
  // NUL or any other character inside a label value can no longer make two
  // distinct label sets collide (a naive `name=value` join can).
  const pairs: Array<[string, string]> = [];
  for (const name of names) {
    const value = labels[name];
    if (typeof value !== "string") {
      throw new OpsError("INVALID_METRIC", `missing label value for ${name}`);
    }
    pairs.push([name, value]);
  }
  return JSON.stringify(pairs);
}

/**
 * The registry. One per process (or per test). Not thread-safe (Node is
 * single-threaded); all mutations are synchronous.
 */
export class MetricsRegistry {
  private readonly metrics = new Map<string, MetricState>();
  private readonly maxSeries: number;

  constructor(options: { maxSeriesPerMetric?: number } = {}) {
    const limit = options.maxSeriesPerMetric ?? 1_000;
    if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1) {
      throw new OpsError("INVALID_METRIC", "maxSeriesPerMetric must be a positive integer");
    }
    this.maxSeries = limit;
  }

  /** Register (or idempotently re-register with an identical definition). */
  register(def: MetricDefinition): void {
    validateDefinition(def);
    const existing = this.metrics.get(def.name);
    if (existing !== undefined) {
      // Idempotent re-registration must be byte-identical; anything else is
      // a collision bug worth failing on.
      const same =
        existing.def.kind === def.kind &&
        existing.def.help === def.help &&
        JSON.stringify(existing.def.labels ?? []) === JSON.stringify(def.labels ?? []) &&
        JSON.stringify(existing.def.buckets ?? []) === JSON.stringify(def.buckets ?? []);
      if (!same) {
        throw new OpsError("INVALID_METRIC", `metric ${def.name} already registered with a different definition`);
      }
      return;
    }
    this.metrics.set(def.name, {
      def: { name: def.name, kind: def.kind, help: def.help, labels: def.labels ? [...def.labels] : undefined, buckets: def.buckets ? [...def.buckets] : undefined },
      counters: new Map(),
      histograms: new Map(),
    });
    // A histogram emits `name_bucket`, `name_sum` and `name_count` samples.
    // Another metric registered under those exact names would produce
    // duplicate sample series in the export — a spec violation — so such
    // registrations are rejected in BOTH orders.
    if (def.kind === "histogram") {
      for (const suffix of ["_bucket", "_sum", "_count"]) {
        const collision = this.metrics.get(`${def.name}${suffix}`);
        if (collision !== undefined && collision.def.name !== def.name) {
          this.metrics.delete(def.name);
          throw new OpsError(
            "INVALID_METRIC",
            `histogram ${def.name} emits samples named ${def.name}${suffix}, which collides with the registered metric ${collision.def.name}`,
          );
        }
      }
    }
    for (const suffix of ["_bucket", "_sum", "_count"]) {
      if (def.name.endsWith(suffix)) {
        const base = def.name.slice(0, -suffix.length);
        const baseMetric = this.metrics.get(base);
        if (baseMetric !== undefined && baseMetric.def.kind === "histogram") {
          this.metrics.delete(def.name);
          throw new OpsError(
            "INVALID_METRIC",
            `metric ${def.name} collides with the sample name emitted by the histogram ${base}`,
          );
        }
      }
    }
  }

  /** List registered metric names (sorted). */
  names(): string[] {
    return [...this.metrics.keys()].sort();
  }

  private state(name: string): MetricState {
    const state = this.metrics.get(name);
    if (state === undefined) {
      throw new OpsError("INVALID_METRIC", `metric not registered: ${name}`);
    }
    return state;
  }

  private checkLabels(
    state: MetricState,
    labels: Readonly<Record<string, string>>,
  ): void {
    const names = state.def.labels ?? [];
    if (names.length === 0) {
      if (labels !== undefined && Object.keys(labels).length > 0) {
        throw new OpsError("INVALID_METRIC", `metric ${state.def.name} takes no labels`);
      }
      return;
    }
    for (const name of names) {
      if (typeof labels[name] !== "string") {
        throw new OpsError("INVALID_METRIC", `metric ${state.def.name} missing label value: ${name}`);
      }
    }
    for (const key of Object.keys(labels)) {
      if (!names.includes(key)) {
        throw new OpsError("INVALID_METRIC", `metric ${state.def.name} got unknown label: ${key}`);
      }
    }
  }

  /**
   * Increment a counter by `amount` (default 1, must be a positive integer
   * or zero). Returns the new value. A NEW series beyond maxSeries is
   * rejected (fail-closed cardinality bound). Gauges must use
   * {@link MetricsRegistry.setGauge} — incrementing one is a semantic error
   * (monotonic counter vs absolute value), not a silent alias.
   */
  increment(name: string, labels: Readonly<Record<string, string>> = {}, amount = 1): number {
    const state = this.state(name);
    if (state.def.kind !== "counter") {
      throw new OpsError("INVALID_METRIC", `${name} is a ${state.def.kind}, not a counter; use setGauge for gauges`);
    }
    if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 0) {
      throw new OpsError("INVALID_METRIC", "counter increment must be a non-negative integer");
    }
    this.checkLabels(state, labels);
    const key = seriesKey(state.def, labels);
    const existing = state.counters.get(key);
    if (existing === undefined) {
      if (state.counters.size >= this.maxSeries) {
        throw new OpsError("INVALID_METRIC", `metric ${name} exceeded maxSeries (${this.maxSeries}); refusing a new series`);
      }
      const fresh: CounterSeries = { labels: { ...labels }, value: amount };
      state.counters.set(key, fresh);
      return fresh.value;
    }
    existing.value += amount;
    return existing.value;
  }

  /** Set a gauge to an arbitrary finite number. */
  setGauge(name: string, labels: Readonly<Record<string, string>>, value: number): void {
    const state = this.state(name);
    if (state.def.kind !== "gauge") {
      throw new OpsError("INVALID_METRIC", `${name} is a ${state.def.kind}, not a gauge`);
    }
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new OpsError("INVALID_METRIC", "gauge value must be a finite number");
    }
    this.checkLabels(state, labels);
    const key = seriesKey(state.def, labels);
    if (!state.counters.has(key) && state.counters.size >= this.maxSeries) {
      throw new OpsError("INVALID_METRIC", `metric ${name} exceeded maxSeries (${this.maxSeries}); refusing a new series`);
    }
    state.counters.set(key, { labels: { ...labels }, value });
  }

  /** Observe one value into a histogram bucket set. */
  observe(name: string, labels: Readonly<Record<string, string>>, value: number): void {
    const state = this.state(name);
    if (state.def.kind !== "histogram") {
      throw new OpsError("INVALID_METRIC", `${name} is a ${state.def.kind}, not a histogram`);
    }
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new OpsError("INVALID_METRIC", "histogram observation must be a finite non-negative number");
    }
    this.checkLabels(state, labels);
    const key = seriesKey(state.def, labels);
    let series = state.histograms.get(key);
    if (series === undefined) {
      if (state.histograms.size >= this.maxSeries) {
        throw new OpsError("INVALID_METRIC", `metric ${name} exceeded maxSeries (${this.maxSeries}); refusing a new series`);
      }
      series = {
        labels: { ...labels },
        bucketCounts: new Array<number>((state.def.buckets ?? []).length).fill(0),
        sum: 0,
        count: 0,
      };
      state.histograms.set(key, series);
    }
    const buckets = state.def.buckets ?? [];
    for (let i = 0; i < buckets.length; i++) {
      if (value <= buckets[i]!) {
        series.bucketCounts[i] = (series.bucketCounts[i] ?? 0) + 1;
      }
    }
    series.sum += value;
    series.count += 1;
  }

  /** Current counter value, or 0 for an unseen series of a registered metric. */
  counterValue(name: string, labels: Readonly<Record<string, string>> = {}): number {
    const state = this.state(name);
    const key = seriesKey(state.def, labels);
    return state.counters.get(key)?.value ?? 0;
  }

  /** Snapshot of one histogram series (cumulative bucket counts + sum/count). */
  histogramSnapshot(
    name: string,
    labels: Readonly<Record<string, string>> = {},
  ): { buckets: readonly number[]; bounds: readonly number[]; sum: number; count: number } | null {
    const state = this.state(name);
    const key = seriesKey(state.def, labels);
    const series = state.histograms.get(key);
    if (series === undefined) {
      return null;
    }
    return {
      buckets: [...series.bucketCounts],
      bounds: [...(state.def.buckets ?? [])],
      sum: series.sum,
      count: series.count,
    };
  }

  /**
   * Render the full registry in the Prometheus text exposition format
   * (0.0.4): every registered metric contributes its HELP/TYPE pair, then
   * one sample line per series (counters), one per series for gauges, and
   * cumulative bucket lines + _sum/_count for histograms. Series are
   * sorted by label values for stable output.
   */
  exportText(): string {
    const lines: string[] = [];
    for (const name of this.names()) {
      const state = this.metrics.get(name)!;
      lines.push(`# HELP ${name} ${escapeHelp(state.def.help)}`);
      lines.push(`# TYPE ${name} ${state.def.kind}`);
      const labelNames = state.def.labels ?? [];
      const renderLabels = (labels: Readonly<Record<string, string>>, extra?: { bucket?: string }): string => {
        const parts: string[] = [];
        for (const n of labelNames) {
          parts.push(`${n}="${escapeLabelValue(labels[n] ?? "")}"`);
        }
        if (extra?.bucket !== undefined) {
          parts.push(`le="${extra.bucket}"`);
        }
        return parts.length === 0 ? "" : `{${parts.join(",")}}`;
      };
      const sortSeries = <T extends { labels: Readonly<Record<string, string>> }>(entries: [string, T][]): [string, T][] =>
        entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

      if (state.def.kind === "histogram") {
        const sorted = sortSeries([...state.histograms.entries()]);
        const buckets = state.def.buckets ?? [];
        for (const [, series] of sorted) {
          for (let i = 0; i < buckets.length; i++) {
            const le = renderNumber(buckets[i]!);
            lines.push(`${name}_bucket${renderLabels(series.labels, { bucket: le })} ${series.bucketCounts[i] ?? 0}`);
          }
          lines.push(`${name}_bucket${renderLabels(series.labels, { bucket: "+Inf" })} ${series.count}`);
          lines.push(`${name}_sum${renderLabels(series.labels)} ${renderNumber(series.sum)}`);
          lines.push(`${name}_count${renderLabels(series.labels)} ${series.count}`);
        }
        continue;
      }
      const sorted = sortSeries([...state.counters.entries()]);
      for (const [, series] of sorted) {
        lines.push(`${name}${renderLabels(series.labels)} ${renderNumber(series.value)}`);
      }
    }
    return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
  }
}
