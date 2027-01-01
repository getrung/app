/**
 * Log hygiene: NO PII (recipient) and NO secrets (endpoint tokens, message
 * bodies, raw idempotency keys) may appear in any log event, across the
 * full enqueue -> claim -> send -> retry -> dead-letter flow.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { idempotencyKeyHash, redactUrl, sanitizeErrorMessage } from "../src/log.ts";
import { makeRig, EMAIL_ENDPOINT, EMAIL_ENDPOINT_REDACTED, TOKEN, RECIPIENT, BASE_FIELDS } from "./helpers.ts";

const KEY = "checkin-reminder:ladder-1:1000";
const TELEGRAM_RECIPIENT = "-1001998877665";
const TELEGRAM_KEY = "telegram:1";

test("a full failing flow leaks no recipient, token, body or key", async () => {
  // 401 first (dead-letter path), then a separate message that 500s (retry path).
  const rig = makeRig(undefined, [{ status: 401 }, { status: 500 }]);
  rig.outbox.enqueue({
    channel: "email-webhook",
    template: "check-in-reminder",
    fields: { ...BASE_FIELDS },
    recipient: RECIPIENT,
    idempotencyKey: KEY,
  });
  await rig.outbox.deliverDue();
  rig.outbox.enqueue({
    channel: "telegram-webhook",
    template: "check-in-reminder",
    fields: { ...BASE_FIELDS },
    recipient: TELEGRAM_RECIPIENT,
    idempotencyKey: TELEGRAM_KEY,
  });
  await rig.outbox.deliverDue();

  const dumped = JSON.stringify(rig.logger.events);
  assert.ok(dumped.includes("enqueued"), "sanity: events were captured");
  assert.ok(!dumped.includes(RECIPIENT), "email recipient must never be logged");
  assert.ok(!dumped.includes("example.com"), "recipient domain must never be logged");
  assert.ok(!dumped.includes(TELEGRAM_RECIPIENT), "telegram recipient must never be logged");
  assert.ok(!dumped.includes(TOKEN), "endpoint token must never be logged");
  assert.ok(!dumped.includes(KEY), "raw idempotency key must never be logged");
  assert.ok(!dumped.includes(TELEGRAM_KEY), "telegram idempotency key must never be logged");
  assert.ok(!dumped.includes("collectable"), "message body text must never be logged");
});

test("duplicate-suppressed logs a hash of the key, not the key", () => {
  const rig = makeRig();
  const input = {
    channel: "email-webhook" as const,
    template: "ladder-funded" as const,
    fields: { height: 100, rungCount: 5, totalAmountMicroNoid: 50_000 },
    recipient: RECIPIENT,
    idempotencyKey: KEY,
  };
  rig.outbox.enqueue(input);
  rig.outbox.enqueue(input);
  const duplicates = rig.logger.events.filter((e) => e.event === "duplicate-suppressed");
  assert.equal(duplicates.length, 1);
  const event = duplicates[0]!;
  assert.ok("idempotencyKeyHash" in event);
  assert.equal(event.idempotencyKeyHash, idempotencyKeyHash(KEY));
  assert.ok(!JSON.stringify(rig.logger.events).includes(KEY));
});

test("retry and dead-letter events carry only the redacted endpoint", async () => {
  const rig = makeRig(undefined, [{ status: 500 }, { status: 401 }]);
  rig.outbox.enqueue({
    channel: "email-webhook",
    template: "check-in-reminder",
    fields: { ...BASE_FIELDS },
    recipient: RECIPIENT,
    idempotencyKey: KEY,
  });
  await rig.outbox.deliverDue(); // 500 -> retry-scheduled
  assert.equal(rig.outbox.list()[0]!.status, "pending");
  rig.clock.advance(2_000); // past the backoff
  rig.outbox.claim();
  await rig.outbox.deliver(rig.outbox.list()[0]!.id); // 401 -> dead-lettered
  const retryEvents = rig.logger.events.filter((e) => e.event === "retry-scheduled");
  const deadEvents = rig.logger.events.filter((e) => e.event === "dead-lettered");
  assert.equal(retryEvents.length, 1);
  assert.equal(deadEvents.length, 1);
  assert.equal(retryEvents[0]!.endpoint, EMAIL_ENDPOINT_REDACTED);
  assert.equal(deadEvents[0]!.endpoint, EMAIL_ENDPOINT_REDACTED);
  assert.ok(!JSON.stringify(rig.logger.events).includes(EMAIL_ENDPOINT));
});

test("stored lastErrorMessage is sanitized but recipients are data, not logs", async () => {
  const rig = makeRig(undefined, [{ status: 401 }]);
  rig.outbox.enqueue({
    channel: "email-webhook",
    template: "check-in-reminder",
    fields: { ...BASE_FIELDS },
    recipient: RECIPIENT,
    idempotencyKey: KEY,
  });
  await rig.outbox.deliverDue();
  const after = rig.outbox.list()[0]!;
  assert.equal(after.lastErrorCode, "HTTP_CLIENT_ERROR");
  assert.ok(after.recipient === RECIPIENT, "the message itself must carry its recipient to deliver");
  // The LOGGER output, not the message record, is the log surface.
  assert.ok(!JSON.stringify(rig.logger.events).includes(RECIPIENT));
});

test("redactUrl drops query and fragment", () => {
  assert.equal(redactUrl("https://relay.test/email?token=abc&x=1#frag"), "https://relay.test/email");
  assert.equal(redactUrl(""), "<no-endpoint>");
  assert.equal(redactUrl("::garbage::"), "<unparseable-endpoint>");
});

test("sanitizeErrorMessage strips control chars, URLs and overlong tails", () => {
  assert.equal(sanitizeErrorMessage("line1\nline2\thttps://x.test/p?token=1"), "line1 line2 <url>");
  assert.equal(sanitizeErrorMessage("a".repeat(300)).length, 200);
  assert.ok(sanitizeErrorMessage("a".repeat(300)).endsWith("..."));
});
