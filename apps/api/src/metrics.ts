/**
 * Request metrics for GET /metrics.
 *
 * Counters are process-local and monotonic. Path labels are normalized
 * (`/ladders/{id}` -> `/ladders/:id`) so ids never blow up label cardinality,
 * and the label map is hard-capped: a flood of distinct unknown paths rolls
 * into the fixed "other" label instead of growing process memory without a
 * quota.
 */
import type { IncomingMessage } from "node:http";

/** Maximum distinct path labels retained; overflow rolls into "other". */
export const MAX_PATH_LABELS = 200;

export const OTHER_PATH_LABEL = "other";

export class Metrics {
  private startedAtMs = Date.now();
  private total = 0;
  private errors = 0;
  private rateLimited = 0;
  private unauthorized = 0;
  private readonly byPath = new Map<string, { count: number; errors: number }>();

  /** Normalize a request path to a stable metric label. */
  labelFor(path: string): string {
    // Known dynamic segments collapse to a placeholder; anything else stays.
    const normalized = path.replace(/^\/ladders\/[^/]+(\/.*)?$/, (_m, rest: string) => {
      return `/ladders/:id${rest ?? ""}`;
    });
    return normalized;
  }

  observe(req: IncomingMessage, status: number, path: string): void {
    this.total += 1;
    let label = this.labelFor(path);
    if (!this.byPath.has(label) && this.byPath.size >= MAX_PATH_LABELS) {
      // New label under memory pressure: fold into the fixed overflow label.
      label = OTHER_PATH_LABEL;
    }
    let entry = this.byPath.get(label);
    if (entry === undefined) {
      entry = { count: 0, errors: 0 };
      this.byPath.set(label, entry);
    }
    entry.count += 1;
    if (status >= 400) {
      this.errors += 1;
      entry.errors += 1;
      if (status === 429) {
        this.rateLimited += 1;
      }
      if (status === 401) {
        this.unauthorized += 1;
      }
    }
  }

  /** Snapshot as a JSON-ready object. */
  snapshot(nowMs: number = Date.now()): Record<string, unknown> {
    const byPath: Record<string, { count: number; errors: number }> = {};
    for (const [label, entry] of [...this.byPath.entries()].sort((a, b) =>
      a[0].localeCompare(b[0]),
    )) {
      byPath[label] = { count: entry.count, errors: entry.errors };
    }
    return {
      ok: true,
      uptimeSeconds: Math.max(0, Math.floor((nowMs - this.startedAtMs) / 1000)),
      requests: {
        total: this.total,
        errors: this.errors,
        rateLimited: this.rateLimited,
        unauthorized: this.unauthorized,
        byPath,
      },
    };
  }
}
