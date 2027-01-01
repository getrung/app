/**
 * Shared test doubles: fake clock, seeded random, recording fetch mock,
 * capturing logger, and a pre-wired outbox. No real network anywhere
 * except the dedicated localhost end-to-end test in channels.test.ts.
 */
import type { NotifyLogEvent, NotifyLogger } from "../src/log.ts";
import { EmailWebhookChannel, TelegramWebhookChannel } from "../src/channels.ts";
import { Outbox, type OutboxConfig } from "../src/outbox.ts";

/** Endpoint carrying a token in the query string: used to pin log redaction. */
export const EMAIL_ENDPOINT =
  "https://relay.test/email?token=super-secret-token-abc";
export const EMAIL_ENDPOINT_REDACTED = "https://relay.test/email";
export const TELEGRAM_ENDPOINT = "https://relay.test/telegram";
export const TOKEN = "super-secret-token-abc";
export const RECIPIENT = "owner-person@example.com";

/** Advancing fake clock (ms domain). */
export class FakeClock {
  private currentMs: number;

  constructor(startMs = 1_000_000) {
    this.currentMs = startMs;
  }

  now(): number {
    return this.currentMs;
  }

  advance(ms: number): void {
    this.currentMs += ms;
  }
}

/** Deterministic random: returns queued values, repeating the last one. */
export class SequenceRandom {
  private queue: number[];

  constructor(...values: number[]) {
    this.queue = values.length > 0 ? [...values] : [0];
  }

  next(): number {
    const value = this.queue.shift();
    if (value !== undefined) {
      return value;
    }
    return 0;
  }

  push(...values: number[]): void {
    this.queue.push(...values);
  }

  /** Replace the whole queue (the first value goes to the NEXT call). */
  override(...values: number[]): void {
    this.queue = values;
  }
}

/** One recorded fetch call. */
export interface RecordedCall {
  readonly url: string;
  readonly init: RequestInit;
  /** Parsed JSON body, or undefined when it was not JSON. */
  readonly jsonBody: Record<string, unknown> | undefined;
}

type FetchBehavior = { status: number; statusText?: string } | { throwError: unknown };

/**
 * Fetch mock with a scripted sequence of behaviors; repeats the last
 * behavior once the script runs out.
 */
export class MockFetch {
  readonly calls: RecordedCall[] = [];
  private script: FetchBehavior[];

  constructor(...behaviors: FetchBehavior[]) {
    this.script = behaviors.length > 0 ? [...behaviors] : [{ status: 200 }];
  }

  /** Prepend/append behaviors between test phases. */
  queue(...behaviors: FetchBehavior[]): void {
    this.script.push(...behaviors);
  }

  readonly fetchImpl = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const behavior = this.script.length > 1 ? (this.script.shift() as FetchBehavior) : this.script[0]!;
    let jsonBody: Record<string, unknown> | undefined;
    if (typeof init?.body === "string") {
      try {
        jsonBody = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        jsonBody = undefined;
      }
    }
    this.calls.push({ url: String(url), init: init ?? {}, jsonBody });
    if ("throwError" in behavior) {
      throw behavior.throwError;
    }
    return new Response(null, { status: behavior.status, statusText: behavior.statusText ?? "" });
  };

  callCount(): number {
    return this.calls.length;
  }
}

/** Capturing logger. */
export class RecordingLogger {
  readonly events: NotifyLogEvent[] = [];

  readonly logger: NotifyLogger = (event: NotifyLogEvent) => {
    this.events.push(event);
  };
}

export interface TestRig {
  clock: FakeClock;
  random: SequenceRandom;
  fetch: MockFetch;
  logger: RecordingLogger;
  outbox: Outbox;
}

/**
 * Pre-wired rig: enabled email + telegram channels pointed at the test
 * relay, fake clock/random/fetch/logger injected.
 */
export function makeRig(overrides: Partial<OutboxConfig> = {}, fetchBehaviors: FetchBehavior[] = []): TestRig {
  const clock = new FakeClock();
  const random = new SequenceRandom(0);
  const fetch = new MockFetch(...fetchBehaviors);
  const logger = new RecordingLogger();
  const email = new EmailWebhookChannel({
    enabled: true,
    endpointUrl: EMAIL_ENDPOINT,
    fetchImpl: fetch.fetchImpl,
  });
  const telegram = new TelegramWebhookChannel({
    enabled: true,
    endpointUrl: TELEGRAM_ENDPOINT,
    fetchImpl: fetch.fetchImpl,
  });
  const outbox = new Outbox({
    channels: [email, telegram],
    clock,
    random: () => random.next(),
    makeId: (() => {
      let n = 0;
      return () => `id-${++n}`;
    })(),
    logger: logger.logger,
    ...overrides,
  });
  return { clock, random, fetch, logger, outbox };
}

export const BASE_FIELDS = {
  height: 1_000,
  collectableCount: 3,
  collectableAmountMicroNoid: 3_000,
};
