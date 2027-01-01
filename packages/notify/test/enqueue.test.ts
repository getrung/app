/**
 * Enqueue semantics: validation, idempotency-key dedupe, disabled-channel
 * fail-closed behavior, snapshot immutability.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { NotifyError } from "../src/errors.ts";
import { makeRig, BASE_FIELDS, RECIPIENT } from "./helpers.ts";

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof NotifyError, `expected NotifyError, got ${String(err)}`);
    assert.equal((err as NotifyError).code, code);
    return;
  }
  assert.fail(`expected NotifyError with code ${code}, but the call succeeded`);
}

test("enqueue records a pending message due immediately", () => {
  const { outbox, clock } = makeRig();
  const { message, deduped } = outbox.enqueue({
    channel: "email-webhook",
    template: "check-in-reminder",
    fields: { ...BASE_FIELDS },
    recipient: RECIPIENT,
    idempotencyKey: "checkin-reminder:ladder-1:1000",
  });
  assert.equal(deduped, false);
  assert.equal(message.status, "pending");
  assert.equal(message.attempts, 0);
  assert.equal(message.createdAtMs, clock.now());
  assert.equal(message.nextAttemptAtMs, message.createdAtMs);
  assert.equal(message.recipient, RECIPIENT);
});

test("enqueue-dedupe: same channel + key returns the original, nothing new", () => {
  const { outbox } = makeRig();
  const input = {
    channel: "email-webhook" as const,
    template: "ladder-funded" as const,
    fields: { height: 100, rungCount: 5, totalAmountMicroNoid: 50_000 },
    recipient: RECIPIENT,
    idempotencyKey: "ladder-funded:ladder-1:100",
  };
  const first = outbox.enqueue(input);
  const second = outbox.enqueue(input);
  assert.equal(first.deduped, false);
  assert.equal(second.deduped, true);
  assert.equal(second.message.id, first.message.id);
  assert.equal(outbox.list().length, 1);
});

test("enqueue-dedupe is per channel: same key on another channel is a new message", () => {
  const { outbox } = makeRig();
  const a = outbox.enqueue({
    channel: "email-webhook",
    template: "ladder-funded",
    fields: { height: 100, rungCount: 5, totalAmountMicroNoid: 50_000 },
    recipient: RECIPIENT,
    idempotencyKey: "ladder-funded:ladder-1:100",
  });
  const b = outbox.enqueue({
    channel: "telegram-webhook",
    template: "ladder-funded",
    fields: { height: 100, rungCount: 5, totalAmountMicroNoid: 50_000 },
    recipient: "@rung_ops",
    idempotencyKey: "ladder-funded:ladder-1:100",
  });
  assert.equal(a.deduped, false);
  assert.equal(b.deduped, false);
  assert.notEqual(b.message.id, a.message.id);
});

test("a duplicate never resets the original's status", () => {
  const { outbox } = makeRig();
  const input = {
    channel: "email-webhook" as const,
    template: "ladder-funded" as const,
    fields: { height: 100, rungCount: 5, totalAmountMicroNoid: 50_000 },
    recipient: RECIPIENT,
    idempotencyKey: "ladder-funded:ladder-1:100",
  };
  const first = outbox.enqueue(input).message;
  outbox.claim();
  const again = outbox.enqueue(input);
  assert.equal(again.deduped, true);
  assert.equal(again.message.status, "sending");
  assert.equal(again.message.attempts, 1);
  assert.equal(first.id, again.message.id);
});

test("invalid idempotency keys are rejected", () => {
  const { outbox } = makeRig();
  const base = {
    channel: "email-webhook" as const,
    template: "ladder-funded" as const,
    fields: { height: 100, rungCount: 5, totalAmountMicroNoid: 50_000 },
    recipient: RECIPIENT,
  };
  expectCode(() => outbox.enqueue({ ...base, idempotencyKey: "" }), "INVALID_ENQUEUE_INPUT");
  expectCode(() => outbox.enqueue({ ...base, idempotencyKey: "a\nb" }), "INVALID_ENQUEUE_INPUT");
  expectCode(
    () => outbox.enqueue({ ...base, idempotencyKey: "k".repeat(257) }),
    "INVALID_ENQUEUE_INPUT",
  );
  expectCode(
    () => outbox.enqueue({ ...base, idempotencyKey: 123 as unknown as string }),
    "INVALID_ENQUEUE_INPUT",
  );
});

test("unknown channel and template are rejected with their own codes", () => {
  const { outbox } = makeRig();
  expectCode(
    () =>
      outbox.enqueue({
        channel: "sms-webhook" as never,
        template: "ladder-funded",
        fields: { height: 100, rungCount: 5, totalAmountMicroNoid: 50_000 },
        recipient: RECIPIENT,
        idempotencyKey: "k1",
      }),
    "UNKNOWN_CHANNEL",
  );
  expectCode(
    () =>
      outbox.enqueue({
        channel: "email-webhook",
        template: "push-notification" as never,
        fields: { height: 100, rungCount: 5, totalAmountMicroNoid: 50_000 },
        recipient: RECIPIENT,
        idempotencyKey: "k1",
      }),
    "UNKNOWN_TEMPLATE",
  );
});

test("disabled channel: enqueue is refused and NOTHING is stored (fail closed)", () => {
  // Default channels from the outbox are both disabled by default.
  const { outbox, fetch } = makeRig({ channels: undefined });
  expectCode(
    () =>
      outbox.enqueue({
        channel: "email-webhook",
        template: "ladder-funded",
        fields: { height: 100, rungCount: 5, totalAmountMicroNoid: 50_000 },
        recipient: RECIPIENT,
        idempotencyKey: "ladder-funded:x:1",
      }),
    "CHANNEL_DISABLED",
  );
  expectCode(
    () =>
      outbox.enqueue({
        channel: "telegram-webhook",
        template: "ladder-funded",
        fields: { height: 100, rungCount: 5, totalAmountMicroNoid: 50_000 },
        recipient: "@rung_ops",
        idempotencyKey: "ladder-funded:x:2",
      }),
    "CHANNEL_DISABLED",
  );
  assert.equal(outbox.list().length, 0);
  assert.equal(fetch.callCount(), 0);
});

test("unregistered channel is UNKNOWN_CHANNEL, not silently dropped", () => {
  const { outbox } = makeRig({ channels: [] });
  expectCode(
    () =>
      outbox.enqueue({
        channel: "email-webhook",
        template: "ladder-funded",
        fields: { height: 100, rungCount: 5, totalAmountMicroNoid: 50_000 },
        recipient: RECIPIENT,
        idempotencyKey: "k",
      }),
    "UNKNOWN_CHANNEL",
  );
});

test("recipient validation is per channel", () => {
  const { outbox } = makeRig();
  expectCode(
    () =>
      outbox.enqueue({
        channel: "email-webhook",
        template: "ladder-funded",
        fields: { height: 100, rungCount: 5, totalAmountMicroNoid: 50_000 },
        recipient: "not-an-email",
        idempotencyKey: "k1",
      }),
    "INVALID_RECIPIENT",
  );
  expectCode(
    () =>
      outbox.enqueue({
        channel: "telegram-webhook",
        template: "ladder-funded",
        fields: { height: 100, rungCount: 5, totalAmountMicroNoid: 50_000 },
        recipient: "owner-person@example.com",
        idempotencyKey: "k2",
      }),
    "INVALID_RECIPIENT",
  );
  // Numeric chat ids (including negative group ids) are accepted.
  const ok = outbox.enqueue({
    channel: "telegram-webhook",
    template: "ladder-funded",
    fields: { height: 100, rungCount: 5, totalAmountMicroNoid: 50_000 },
    recipient: "-1001998877665",
    idempotencyKey: "k3",
  });
  assert.equal(ok.deduped, false);
});

test("getter-backed fields are validated and stored from ONE snapshot (round-3 fix)", async () => {
  const { outbox } = makeRig();
  let reads = 0;
  const fields: Record<string, number> = { rungCount: 2, totalAmountMicroNoid: 6 };
  Object.defineProperty(fields, "height", {
    enumerable: true,
    get() {
      reads += 1;
      return reads === 1 ? 1 : Number.NaN;
    },
  });
  // Validation reads value 1; the STORED copy must also be that value, so
  // later rendering cannot crash or emit NaN.
  const { message } = outbox.enqueue({
    channel: "email-webhook",
    template: "ladder-funded",
    fields,
    recipient: RECIPIENT,
    idempotencyKey: "k:getter",
  });
  assert.equal(message.fields.height, 1, "stored fields must be the validated snapshot");
  // The message renders cleanly when delivered.
  await outbox.claim();
  const after = await outbox.deliver(message.id);
  assert.equal(after.status, "sent");
});

test("getter-backed channel/template/recipient are snapshotted once (round-5 fix)", () => {
  const { outbox } = makeRig();
  let templateReads = 0;
  let channelReads = 0;
  const input = {
    fields: { height: 100, rungCount: 5, totalAmountMicroNoid: 50_000 },
    recipient: RECIPIENT,
    idempotencyKey: "k:getter2",
    get template(): "ladder-funded" {
      templateReads += 1;
      return (templateReads === 1 ? "ladder-funded" : "heir-recoverable") as "ladder-funded";
    },
    get channel(): "email-webhook" {
      channelReads += 1;
      if (channelReads === 1) {
        return "email-webhook";
      }
      return "telegram-webhook" as never;
    },
  };
  const { message } = outbox.enqueue(input);
  // The stored template/channel are the values VALIDATION saw, not the
  // getter's later mutation.
  assert.equal(message.template, "ladder-funded");
  assert.equal(message.channel, "email-webhook");
  // And the message renders cleanly on delivery (no UNKNOWN fields for the
  // stored template).
  outbox.claim();
  return outbox.deliver(message.id).then((after) => {
    assert.equal(after.status, "sent");
  });
});

test("non-string enqueue channel/template/recipient/key are rejected with typed codes", () => {
  const { outbox } = makeRig();
  const base = {
    fields: { height: 100, rungCount: 5, totalAmountMicroNoid: 50_000 },
    recipient: RECIPIENT,
    idempotencyKey: "k",
    template: "ladder-funded" as const,
  };
  expectCode(
    () => outbox.enqueue({ ...base, channel: 5 as unknown as "email-webhook" }),
    "INVALID_ENQUEUE_INPUT",
  );
  expectCode(
    () =>
      outbox.enqueue({
        ...base,
        template: 5 as unknown as "ladder-funded",
        channel: "email-webhook",
      }),
    "INVALID_ENQUEUE_INPUT",
  );
  expectCode(
    () =>
      outbox.enqueue({
        ...base,
        recipient: 5 as unknown as string,
        channel: "email-webhook",
        template: "ladder-funded",
      }),
    "INVALID_ENQUEUE_INPUT",
  );
});

test("snapshots are frozen copies: mutating one cannot touch the outbox", () => {
  const { outbox } = makeRig();
  const { message } = outbox.enqueue({
    channel: "email-webhook",
    template: "ladder-funded",
    fields: { height: 100, rungCount: 5, totalAmountMicroNoid: 50_000 },
    recipient: RECIPIENT,
    idempotencyKey: "k",
  });
  assert.throws(() => {
    (message as { status: string }).status = "sent";
  }, TypeError);
  assert.equal(outbox.get(message.id)?.status, "pending");
});
