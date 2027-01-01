/**
 * In-memory default implementations for the notify and jobs ports.
 *
 * Both are process-local and lossy by design: they exist so the server runs
 * standalone and tests can observe what was emitted/enqueued. A real
 * deployment injects implementations backed by an actual sink/queue.
 */
import type { JobQueue, NotifyEvent, Notifier, ScheduledJob } from "./ports.ts";

/** Ring-buffer notifier: keeps the most recent `capacity` events. */
export class InMemoryNotifier implements Notifier {
  readonly events: NotifyEvent[] = [];
  private readonly capacity: number;

  constructor(capacity = 1_000) {
    if (!Number.isSafeInteger(capacity) || capacity <= 0) {
      throw new Error("notifier capacity must be a positive integer");
    }
    this.capacity = capacity;
  }

  async notify(event: NotifyEvent): Promise<void> {
    this.events.push(event);
    if (this.events.length > this.capacity) {
      this.events.shift();
    }
  }
}

/** Bounded in-memory job queue: schedule/cancel/list, no execution. */
export class InMemoryJobQueue implements JobQueue {
  private readonly jobs = new Map<string, ScheduledJob>();
  private readonly capacity: number;

  constructor(capacity = 10_000) {
    if (!Number.isSafeInteger(capacity) || capacity <= 0) {
      throw new Error("job queue capacity must be a positive integer");
    }
    this.capacity = capacity;
  }

  async schedule(job: ScheduledJob): Promise<void> {
    if (this.jobs.has(job.id)) {
      throw new Error(`job id already scheduled: ${job.id}`);
    }
    if (this.jobs.size >= this.capacity) {
      throw new Error("job queue is full");
    }
    this.jobs.set(job.id, { ...job, payload: job.payload ? { ...job.payload } : undefined });
  }

  async cancel(id: string): Promise<boolean> {
    return this.jobs.delete(id);
  }

  async pending(): Promise<readonly ScheduledJob[]> {
    return [...this.jobs.values()].sort((a, b) => a.runAtMs - b.runAtMs);
  }
}
