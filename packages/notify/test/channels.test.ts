/**
 * Channels: fail-closed defaults, explicit-config requirement, payload
 * shapes, HTTP classification matrix, timeout mapping, error sanitization,
 * and one REAL localhost end-to-end send (the only network in this suite).
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { NotifyError } from "../src/errors.ts";
import {
  EmailWebhookChannel,
  TelegramWebhookChannel,
  assertUsableEndpointUrl,
  type Channel,
  type SendInput,
} from "../src/channels.ts";
import { MockFetch, EMAIL_ENDPOINT, TOKEN, RECIPIENT } from "./helpers.ts";

const EMAIL_INPUT: SendInput = {
  messageId: "id-1",
  idempotencyKey: "checkin-reminder:ladder-1:1000",
  recipient: RECIPIENT,
  subject: "Rung check-in reminder",
  text: "3 rung(s) collectable.",
  html: "<p>3 rung(s) collectable.</p>",
};

const TELEGRAM_INPUT: SendInput = {
  ...EMAIL_INPUT,
  recipient: "-1001998877665",
};

test("default construction is DISABLED and sends nothing", async () => {
  const fetch = new MockFetch();
  const email = new EmailWebhookChannel({ fetchImpl: fetch.fetchImpl });
  const telegram = new TelegramWebhookChannel({ fetchImpl: fetch.fetchImpl });
  assert.equal(email.enabled, false);
  assert.equal(telegram.enabled, false);
  const emailResult = await email.send(EMAIL_INPUT);
  const telegramResult = await telegram.send(TELEGRAM_INPUT);
  assert.equal(emailResult.ok, false);
  assert.equal(telegramResult.ok, false);
  assert.ok(!emailResult.ok && emailResult.errorCode === "CHANNEL_DISABLED");
  assert.ok(!telegramResult.ok && telegramResult.errorCode === "CHANNEL_DISABLED");
  // Non-retryable: retrying a disabled channel cannot help.
  assert.ok(!emailResult.ok && emailResult.retryable === false);
  assert.equal(fetch.callCount(), 0, "a disabled channel must not touch fetch");
});

test("explicit `enabled: true` WITHOUT an endpoint throws (fail closed, loud)", () => {
  assert.throws(
    () => new EmailWebhookChannel({ enabled: true }),
    (err: unknown) => err instanceof NotifyError && err.code === "CHANNEL_CONFIG_INVALID",
  );
  assert.throws(
    () => new TelegramWebhookChannel({ enabled: true }),
    (err: unknown) => err instanceof NotifyError && err.code === "CHANNEL_CONFIG_INVALID",
  );
});

test("malformed endpoints are rejected at construction", () => {
  const cases = [
    "not a url",
    "ftp://relay.test/email",
    "https://",
    "https://user:pass@relay.test/email",
  ];
  for (const url of cases) {
    assert.throws(
      () => new EmailWebhookChannel({ enabled: true, endpointUrl: url }),
      (err: unknown) =>
        err instanceof NotifyError && err.code === "CHANNEL_CONFIG_INVALID",
      `endpoint ${url} must be rejected`,
    );
  }
});

test("plaintext http to a REMOTE relay is rejected; loopback http stays allowed (round-6 fix)", () => {
  assert.throws(
    () => new EmailWebhookChannel({ enabled: true, endpointUrl: "http://relay.example/send" }),
    (err: unknown) => err instanceof NotifyError && err.code === "CHANNEL_CONFIG_INVALID",
  );
  assert.throws(
    () => new TelegramWebhookChannel({ enabled: true, endpointUrl: "http://8.8.8.8/notify" }),
    (err: unknown) => err instanceof NotifyError && err.code === "CHANNEL_CONFIG_INVALID",
  );
  // Loopback exceptions: explicit local development / mock relays.
  assert.doesNotThrow(() =>
    new EmailWebhookChannel({ enabled: true, endpointUrl: "http://127.0.0.1:8080/email" }),
  );
  assert.doesNotThrow(() =>
    new EmailWebhookChannel({ enabled: true, endpointUrl: "http://localhost:8080/email" }),
  );
  assert.doesNotThrow(() =>
    new EmailWebhookChannel({ enabled: true, endpointUrl: "http://[::1]:8080/email" }),
  );
});

test("assertUsableEndpointUrl accepts a plain https URL", () => {
  assertUsableEndpointUrl("https://relay.test/email", "email-webhook");
  assertUsableEndpointUrl("http://127.0.0.1:0/email", "email-webhook");
});

test("email payload shape: to/subject/text/html + idempotency key", async () => {
  const fetch = new MockFetch({ status: 200 });
  const email = new EmailWebhookChannel({
    enabled: true,
    endpointUrl: EMAIL_ENDPOINT,
    fetchImpl: fetch.fetchImpl,
  });
  const result = await email.send(EMAIL_INPUT);
  assert.equal(result.ok, true);
  assert.equal(fetch.callCount(), 1);
  const call = fetch.calls[0]!;
  assert.equal(call.url, EMAIL_ENDPOINT);
  assert.equal(call.init.method, "POST");
  assert.deepEqual(call.init.headers, { "content-type": "application/json" });
  assert.deepEqual(call.jsonBody, {
    to: RECIPIENT,
    subject: EMAIL_INPUT.subject,
    text: EMAIL_INPUT.text,
    html: EMAIL_INPUT.html,
    idempotencyKey: EMAIL_INPUT.idempotencyKey,
    messageId: EMAIL_INPUT.messageId,
  });
});

test("telegram payload shape: chatId/text + idempotency key, no email fields", async () => {
  const fetch = new MockFetch({ status: 200 });
  const telegram = new TelegramWebhookChannel({
    enabled: true,
    endpointUrl: "https://relay.test/telegram",
    fetchImpl: fetch.fetchImpl,
  });
  const result = await telegram.send(TELEGRAM_INPUT);
  assert.equal(result.ok, true);
  const body = fetch.calls[0]!.jsonBody!;
  assert.equal(body.chatId, TELEGRAM_INPUT.recipient);
  assert.equal(body.idempotencyKey, TELEGRAM_INPUT.idempotencyKey);
  assert.equal(body.messageId, TELEGRAM_INPUT.messageId);
  assert.ok(String(body.text).includes(TELEGRAM_INPUT.subject));
  assert.ok(!("to" in body), "telegram payload must not carry email fields");
});

test("recipient validators accept/reject per channel", () => {
  const email = new EmailWebhookChannel();
  const telegram = new TelegramWebhookChannel();
  assert.doesNotThrow(() => email.validateRecipient("a.b+c@example.co.uk"));
  assert.doesNotThrow(() => telegram.validateRecipient("123456789"));
  assert.doesNotThrow(() => telegram.validateRecipient("-1001998877665"));
  assert.doesNotThrow(() => telegram.validateRecipient("@rung_ops"));
  assert.throws(
    () => email.validateRecipient("missing-at-sign"),
    (err: unknown) => err instanceof NotifyError && err.code === "INVALID_RECIPIENT",
  );
  assert.throws(
    () => email.validateRecipient("two words@example.com"),
    (err: unknown) => err instanceof NotifyError && err.code === "INVALID_RECIPIENT",
  );
  assert.throws(
    () => telegram.validateRecipient("not a chat id"),
    (err: unknown) => err instanceof NotifyError && err.code === "INVALID_RECIPIENT",
  );
});

test("HTTP classification matrix", async () => {
  const retryable = [200, 202, 204, 408, 429, 500, 502, 503];
  // Note: 1xx statuses cannot be constructed via the Response constructor
  // (valid range 200-599); 1xx is covered by classifyHttpResponse's final
  // fallback branch instead.
  const nonRetryable = [302, 304, 400, 401, 403, 404, 422];
  for (const status of retryable) {
    const fetch = new MockFetch({ status });
    const channel: Channel = new EmailWebhookChannel({
      enabled: true,
      endpointUrl: EMAIL_ENDPOINT,
      fetchImpl: fetch.fetchImpl,
    });
    const result = await channel.send(EMAIL_INPUT);
    if (status < 300) {
      assert.equal(result.ok, true, `HTTP ${status} must be a delivery`);
    } else {
      assert.ok(!result.ok && result.retryable, `HTTP ${status} must be retryable`);
    }
  }
  for (const status of nonRetryable) {
    const fetch = new MockFetch({ status });
    const channel: Channel = new EmailWebhookChannel({
      enabled: true,
      endpointUrl: EMAIL_ENDPOINT,
      fetchImpl: fetch.fetchImpl,
    });
    const result = await channel.send(EMAIL_INPUT);
    assert.ok(!result.ok && !result.retryable, `HTTP ${status} must be non-retryable`);
  }
});

test("timeout rejections map to TIMEOUT (retryable)", async () => {
  const fetch = new MockFetch({
    throwError: Object.assign(new Error("The operation was aborted due to timeout"), {
      name: "TimeoutError",
    }),
  });
  const channel = new EmailWebhookChannel({
    enabled: true,
    endpointUrl: EMAIL_ENDPOINT,
    fetchImpl: fetch.fetchImpl,
    timeoutMs: 1,
  });
  const result = await channel.send(EMAIL_INPUT);
  assert.ok(!result.ok && result.errorCode === "TIMEOUT" && result.retryable);
});

test("error messages are sanitized: no URL with token, no control chars", async () => {
  const fetch = new MockFetch({
    throwError: new Error(`connection reset while calling ${EMAIL_ENDPOINT}`),
  });
  const channel = new EmailWebhookChannel({
    enabled: true,
    endpointUrl: EMAIL_ENDPOINT,
    fetchImpl: fetch.fetchImpl,
  });
  const result = await channel.send(EMAIL_INPUT);
  assert.ok(!result.ok);
  assert.ok(!result.ok && !result.errorMessage.includes(TOKEN), "token must not leak");
  assert.ok(!result.ok && !result.errorMessage.includes("https://"), "URLs must be replaced");
  assert.ok(!result.ok && result.errorMessage.includes("<url>"));
});

test("timeoutMs validation", () => {
  assert.throws(
    () => new EmailWebhookChannel({ enabled: true, endpointUrl: EMAIL_ENDPOINT, timeoutMs: 0 }),
    (err: unknown) => err instanceof NotifyError && err.code === "CHANNEL_CONFIG_INVALID",
  );
  // Values Node's AbortSignal.timeout cannot represent are rejected at
  // construction, not deep inside send (round-1 fix).
  assert.throws(
    () =>
      new EmailWebhookChannel({
        enabled: true,
        endpointUrl: EMAIL_ENDPOINT,
        timeoutMs: 2 ** 31,
      }),
    (err: unknown) => err instanceof NotifyError && err.code === "CHANNEL_CONFIG_INVALID",
  );
  assert.doesNotThrow(
    () =>
      new EmailWebhookChannel({
        enabled: true,
        endpointUrl: EMAIL_ENDPOINT,
        timeoutMs: 2_147_483_647,
      }),
  );
});

test("redirects are NOT auto-followed: a 302 surfaces as HTTP_UNEXPECTED_STATUS (round-1 fix)", async () => {
  // Real-fetch proof (localhost): fetch without redirect:"manual" would
  // follow and possibly turn the POST into a GET 200.
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    res.writeHead(302, { location: "/landing" });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}/hook`;
  try {
    const channel = new EmailWebhookChannel({ enabled: true, endpointUrl: url });
    const result = await channel.send(EMAIL_INPUT);
    assert.ok(!result.ok);
    assert.ok(!result.ok && result.errorCode === "HTTP_UNEXPECTED_STATUS");
    assert.ok(!result.ok && result.retryable === false);
    assert.equal(hits, 1, "the redirect must not be followed");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("redactedEndpoint keeps origin+path and strips the query", () => {
  const email = new EmailWebhookChannel({
    enabled: true,
    endpointUrl: EMAIL_ENDPOINT,
    fetchImpl: new MockFetch().fetchImpl,
  });
  const disabled = new EmailWebhookChannel();
  assert.equal(email.redactedEndpoint, "https://relay.test/email");
  assert.equal(disabled.redactedEndpoint, null);
  assert.ok(!email.redactedEndpoint!.includes(TOKEN));
});

test("localhost end-to-end: real fetch against a real 127.0.0.1 mock relay", async () => {
  const seenBodies: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => {
      raw += chunk.toString("utf8");
    });
    req.on("end", () => {
      seenBodies.push(JSON.parse(raw) as Record<string, unknown>);
      // Fail the first request, accept the second: proves both paths live.
      if (seenBodies.length === 1) {
        res.writeHead(500);
        res.end();
      } else {
        res.writeHead(200);
        res.end("{}");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}/email`;
  try {
    const channel = new EmailWebhookChannel({ enabled: true, endpointUrl: url });
    const first = await channel.send(EMAIL_INPUT);
    assert.ok(!first.ok && first.errorCode === "HTTP_SERVER_ERROR" && first.retryable);
    const second = await channel.send(EMAIL_INPUT);
    assert.equal(second.ok, true);
    assert.deepEqual(seenBodies[0]!.to, RECIPIENT);
    assert.deepEqual(seenBodies[1]!.idempotencyKey, EMAIL_INPUT.idempotencyKey);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
