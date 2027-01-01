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

/**
 * Snapshot provider for the integration subsystem (see
 * {@link Metrics.setIntegrationProvider}). Loosely typed: a status object
 * (or undefined when the subsystem is stopped) — no index signature is
 * required, so a readonly status interface is assignable.
 */
export type IntegrationSnapshotProvider = () => object | undefined;

export class Metrics {
  private startedAtMs = Date.now();
  private total = 0;
  private errors = 0;
  private rateLimited = 0;
  private unauthorized = 0;
  private readonly byPath = new Map<string, { count: number; errors: number }>();
  /**
   * Optional integration snapshot provider (wired by the coordinator glue
   * after startIntegrations). When set, its object is embedded under the
   * "integration" key of every snapshot so the ops/notify/jobs/chain
   * subsystems ride the existing /metrics response without touching
   * server.ts. Accepted loosely (object or undefined): a status interface
   * without an index signature stays assignable.
   */
  private integrationProvider: IntegrationSnapshotProvider | undefined;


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

  /**
   * Attach (or replace) the integration snapshot provider. Pass undefined
   * (or call with no argument) to detach. A throwing provider is tolerated
   * at snapshot time: the "integration" key is simply omitted, so a broken
   * subsystem can never take /metrics down with it.
   */
  setIntegrationProvider(provider?: IntegrationSnapshotProvider): void {
    this.integrationProvider = provider;
  }

  /** Snapshot as a JSON-ready object. */
  snapshot(nowMs: number = Date.now()): Record<string, unknown> {
    const byPath: Record<string, { count: number; errors: number }> = {};
    for (const [label, entry] of [...this.byPath.entries()].sort((a, b) =>
      a[0].localeCompare(b[0]),
    )) {
      byPath[label] = { count: entry.count, errors: entry.errors };
    }
    const snapshot: Record<string, unknown> = {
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
    if (this.integrationProvider !== undefined) {
      try {
        const integration = this.integrationProvider();
        if (integration !== undefined && integration !== null && typeof integration === "object") {
          snapshot.integration = integration;
        }
      } catch {
        // A failing integration status must never break /metrics.
      }
    }
    return snapshot;
  }
}
