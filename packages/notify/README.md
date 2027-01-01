# @rung/notify

Rung notifications: an outbox with enqueue / claim / deliver / retry
(exponential backoff + jitter) / dead-letter, fail-closed webhook channel
adapters, and escaped message templates. Zero dependencies, Node >= 24
(erasable TypeScript syntax only).

## Run / test

```
npm test        # node --test "test/**/*.test.ts"
```

Note: on Node 24.22.3 the directory form `node --test test/` fails with
MODULE_NOT_FOUND (same runner quirk documented in packages/core); the glob
form above is what this package uses.

## The outbox

`Outbox` records notifications first, delivers them second. A caller that
enqueues does not wait on a network call, and a send that fails is retried
on a later round instead of being lost — retry state survives send failures
for as long as the outbox INSTANCE is alive (see "Honest limits": the store
is in-memory and does NOT survive process exit).

- `enqueue({ channel, template, fields, recipient, idempotencyKey })`
  records a `pending` message that is due immediately. Re-enqueueing the
  same `(channel, idempotencyKey)` pair returns the EXISTING message with
  `deduped: true` — a retried caller cannot create a duplicate notification,
  and the duplicate never resets the original's status. Keys must be
  derived from domain facts (e.g. `checkin-reminder:{ladderId}:{height}`).
- `claim()` flips every due `pending` message to `sending` and counts the
  attempt. Two claims never hand out the same message twice.
- `deliver(messageId)` renders the template and sends through the channel.
  Success -> `sent`. Retryable failure -> `pending` with
  `nextAttemptAtMs = now + delay`. Non-retryable failure, or the last
  allowed attempt -> `dead-letter` (terminal).
- `deliverDue()` is the convenience loop: claim all due, deliver each.
- `reclaimStale(leaseMs)` returns `sending` messages whose lease expired
  (a crash between claim and send) to `pending`. The attempt stays counted;
  the send may still have gone through, which is exactly what the
  idempotency key the relay receives is for.
- `timeUntilNextDue()` reports the wait to the next retry (for schedulers).

Backoff (pure, exported as `computeBackoffDelayMs`):
`delay = min(maxMs, baseMs * 2^(attempt-1) * (1 + jitterFraction * r))`
with defaults base 1,000 ms, cap 60,000 ms, jitter fraction 0.5 — so the
delay lands in `[exp, 1.5*exp]`, spreading retries instead of thundering
herd. The random source, clock, id generator and attempt cap are all
injected via `OutboxConfig`.

## Channels (fail closed)

| Channel | Payload to the relay | Recipient |
|---|---|---|
| `email-webhook` | `{ to, subject, text, html, idempotencyKey, messageId }` | email address |
| `telegram-webhook` | `{ chatId, text, idempotencyKey, messageId }` | numeric chat id or `@handle` |

- BOTH channels are DISABLED BY DEFAULT: `new EmailWebhookChannel()` is
  inert and its `send` returns `CHANNEL_DISABLED` without touching fetch.
- Enabling REQUIRES explicit config: `enabled: true` with a missing or
  malformed endpoint URL throws `CHANNEL_CONFIG_INVALID` at construction.
- Endpoint URLs must be http(s) with a hostname and must not embed
  credentials (`user:pass@host`) — any real token lives on the relay this
  package posts to, never here. This package holds no bot token, no SMTP
  password, no API key of any kind.
- REMOTE relays require HTTPS: payloads carry recipient addresses, and
  plaintext http to a remote host is rejected with `CHANNEL_CONFIG_INVALID`
  (CWE-319). Plain `http://` is accepted only for loopback hosts
  (`localhost`, `127.0.0.0/8`, `[::1]`) — explicit local development and
  mock relays.
- HTTP classification: 2xx = delivered; 408 / 429 / 5xx = retryable;
  other 4xx and 1xx/3xx = non-retryable (immediate dead-letter);
  timeouts and network errors = retryable.
- Transport is injectable (`fetchImpl`); the default is `globalThis.fetch`.
  The outbox refuses to enqueue to a disabled channel at all: it does not
  park work it cannot deliver.
- Relay-side dedupe scope: the outbox keys messages on
  `(channel, idempotencyKey)`, and every payload carries BOTH the
  idempotency key and a unique `messageId`. A relay that deduplicates
  should scope its records the same way (channel + key) — a globally
  key-scoped relay could suppress a legitimate notification sent to a
  second channel under the same key.

## Templates

Four kinds from the lane brief: `check-in-reminder`, `rung-expiring`,
`heir-recoverable`, `ladder-funded`. Every field is type-validated
(non-negative safe integers, or a length-capped control-char-stripped
`label`), unknown fields are rejected, and rendering escapes interpolated
strings for the html body and strips control characters from subject and
text (no header injection, no log-line forgery). On-chain addresses are
deliberately NOT template fields: notification content needs rung indexes,
heights and amounts, not pseudonymous identities.

## Log hygiene (no PII, no secrets)

`NotifyLogEvent` is a closed shape of identifiers, counts and
already-redacted strings. The logger never sees: the recipient, the
rendered subject/text/html, the template fields, the endpoint's query
string (origin + path only), or the raw idempotency key (a truncated
SHA-256 hash is logged instead). Error messages are sanitized before
storage: control characters collapsed, embedded URLs replaced, 200-char cap.

## Errors

`NotifyError` with a stable `code` (`INVALID_ENQUEUE_INPUT`,
`UNKNOWN_TEMPLATE`, `INVALID_TEMPLATE_FIELDS`, `UNKNOWN_CHANNEL`,
`CHANNEL_DISABLED`, `CHANNEL_CONFIG_INVALID`, `INVALID_RECIPIENT`,
`NOT_FOUND`, `WRONG_STATUS`, `INVALID_OUTBOX_CONFIG`) — no string matching.
Channel send failures are structured `SendResult`s, not throws, so the
outbox can classify and record them.

## Honest limits

- The store is IN-MEMORY (`Map`). The outbox pattern semantics are complete;
  a durable store is a persistence-layer concern for a later lane and would
  slot in behind the same method surface.
- Delivery is at-least-once: a crash between a successful send and the
  status write (or a stale-lease reclaim) can send twice. The relay-side
  idempotency key is the dedupe mechanism; treat it as load-bearing.
- `defaultChannels()` returns both adapters disabled; nothing sends until
  an operator explicitly enables a channel with a validated endpoint.
- The localhost end-to-end test in `test/channels.test.ts` is the only
  test that opens a socket; everything else runs on mock fetch/fake clocks.
