# Rung API (lanes 2 + 6 backend)

Zero-dependency HTTP backend for the Rung ladder engine (Parano1d
`refundable_payment` ladders). TypeScript with erasable-only syntax, runs
directly on Node 24 built-ins (`node --experimental-strip-types`). Ladder
math, fees and validation come from `packages/core`, imported only through
`src/core-adapter.ts`.

## Run

```sh
cd apps/api
npm start                # listens on 127.0.0.1:8787
RUNG_API_PORT=9000 npm start
```

Environment knobs exist for standalone smoke runs only:

- `RUNG_API_KEYS` — comma-separated `keyId:secret` pairs. When set, every
  request except `/health` and `/readyz` must carry a valid `x-rung-api-key`
  header (fail-closed). Parsing is strict: a set-but-malformed value (wrong
  separator, empty id/secret, duplicate id) refuses startup instead of
  silently falling back to open mode. Absent or blank = open mode
  (localhost dev).
- `RUNG_CORS_ORIGINS` — comma-separated exact origins allowed cross-origin.
  Unset = no cross-origin use (all preflights rejected).
- `RUNG_CHECKIN_MLDSA_KEYS` — comma-separated `keyId:publicKeyHex` pairs of
  ML-DSA-65 (NIST FIPS 204) PUBLIC keys (hex SPKI DER). When set, every
  recorded check-in (`POST /ladders/{id}/checkins`) must carry an
  `mldsa: { keyId, signatureBase64 }` proof: an ML-DSA signature over the
  exact canonical payload
  `rung-checkin/v1 mldsa65 ladder:<id> rung:<index> actor:<actor> height:<height>`
  (UTF-8 bytes; pure ML-DSA, no pre-hashing).
  Missing, unregistered, malformed or invalid proofs are denied (fail
  closed) before any rung state changes. Unset = the layer is disabled and
  check-ins behave as before — an explicit deployment decision, never a
  fallback. The registry holds PUBLIC keys only; the ML-DSA secret key
  stays with the check-in client. Env-registered keys are unscoped (every
  ladder, both actor roles); per-ladder / per-actor grants are available via
  the `checkinSignatures: { keys: { [keyId]: string | MldsaKeyGrant } }`
  startServer option (packages/mldsa `MldsaKeyGrant`). Native ML-DSA
  requires Node >= 24.6.0 (packages/mldsa's engines floor). Note this
  authorizes the check-in/claim layer only — it does not make the rung
  chain itself post-quantum.

Real deployments should NOT rely on env: wire `startServer({ ... })` options
directly (see "Ports" below).

## Test

```sh
cd apps/api
npm test                 # node --test (real HTTP on an ephemeral port)
```

## Endpoints

| Method | Path                        | Purpose |
| ------ | --------------------------- | ------- |
| GET    | `/health`                   | liveness + version (no auth, no rate limit) |
| GET    | `/readyz`                   | readiness: store + auth checks (no auth, no rate limit) |
| GET    | `/metrics`                  | request counters (auth required when configured; rate-limit exempt) |
| POST   | `/ladder/plan`              | validate params, return deterministic terms + fee estimates |
| POST   | `/ladder/checkin-plan`      | ordered per-rung check-in actions for raw terms, resumable |
| POST   | `/discovery/filter`         | screen candidate instances against expected terms |
| POST   | `/ladders`                  | create a ladder (same body as `/ladder/plan`) — 201 |
| GET    | `/ladders`                  | list stored ladders |
| GET    | `/ladders/{id}`             | ladder detail; optional `?height=N` adds a status roll-up |
| POST   | `/ladders/{id}/checkin-plan`| stored check-in plan; store-closed rungs are auto-resumed |
| POST   | `/ladders/{id}/checkins`    | record one close (`{index, actor, height}`, plus `mldsa` proof when signature authorization is configured) |
| GET    | `/ladders/{id}/heir?height=N`| heir recoverable status at a height (height required) |

### `GET /health`

```json
{ "ok": true, "service": "rung-api", "version": "0.2.0" }
```

### `GET /readyz`

```json
{ "ok": true, "ready": true, "checks": { "store": "ok", "auth": "open" } }
```

`checks.auth` is `"configured"` when API keys are configured, `"open"`
otherwise. A store whose `healthCheck()` rejects answers `503` with
`ready: false` and `checks.store: "error"`.

### `GET /metrics`

```json
{
  "ok": true,
  "uptimeSeconds": 12,
  "requests": {
    "total": 41, "errors": 3, "rateLimited": 1, "unauthorized": 0,
    "byPath": { "/health": { "count": 2, "errors": 0 }, "/ladders/:id": { "count": 5, "errors": 1 } }
  }
}
```

Path labels are normalized (`/ladders/{id}` -> `/ladders/:id`) so ids never
inflate label cardinality, and at most 200 distinct labels are retained —
further new labels roll into the fixed `other` label (counts are never
dropped).

### `POST /ladder/plan` and `POST /ladders`

```json
{
  "owner": "noid1owner",
  "heir": "noid1heir",
  "startHeight": 1000,
  "silenceBlocks": 2880,
  "periodBlocks": 144,
  "rungCount": 4,
  "totalAmountMicroNoid": 40000,
  "maxFeeMicroNoid": 5800
}
```

Both share one validation + terms builder, so their numbers can never drift:
`terms` (one per rung, rung k expires at
`startHeight + silenceBlocks + k * periodBlocks`, payer = heir, payee =
owner), `fees` (`fundingTxMicroNoid`, `closeOneRungMicroNoid`,
`fullCheckinMicroNoid`) and a `summary`. Fee numbers are estimates from the
lane-1 fee formula (5,000/tx + 100/input + 700/output + 2,500 per net new
slot), not quotes. `fullCheckinMicroNoid` assumes the worst case (all rungs
still live and collectable at check-in time). `POST /ladders` additionally
persists the ladder through the store port and answers `201` with
`{id, owner, heir, createdAtMs, rungCount, terms, fees, summary}`; the id has
the form `lddr-<uuid>`.

### `POST /ladder/checkin-plan` (stateless)

```json
{
  "terms": [
    {
      "index": 0,
      "payer": "noid1heir",
      "payee": "noid1owner",
      "expiryHeight": 3880,
      "maxFeeMicroNoid": 5800,
      "amountMicroNoid": 10000
    }
  ],
  "currentHeight": 4000,
  "completedIndexes": []
}
```

Response: ordered `actions` (by input term order), each
`{index, kind, expiryHeight, amountMicroNoid}` with `kind` one of:

- `collect` — still unexpired, owner collects now
- `already-expired-lost` — expired uncollected; owner cannot stop it
- `already-closed` — closed in an earlier partial pass (resume reconciliation)

`completedIndexes` makes a partial check-in resumable; every listed index
must exist in `terms`. Duplicate `index` values in `terms`, or completed
indexes that are not in `terms`, are rejected.

### `POST /ladders/{id}/checkin-plan` (stored)

Body: `{ "currentHeight": 4000, "completedIndexes": [1] }`
(`completedIndexes` optional). Same action semantics as the stateless
variant, but computed against the stored terms, and rungs already closed in
the store are automatically reported as `already-closed` — the stored ledger
is the resume state, the caller's list is reconciled on top.

### `POST /ladders/{id}/checkins`

```json
{ "index": 0, "actor": "owner", "height": 3000 }
```

Records one whole-rung close in the store. `actor` is `"owner"` (collect:
valid strictly before expiry) or `"heir"` (recover: valid at/after expiry) —
the same boundary as core's `allowedClose`. Responses: `200` with the
recorded rung + ladder status roll-up, `404 NOT_FOUND` for an unknown ladder
or rung index, `409 CONFLICT` for an already-closed rung or an
actor/height rule violation. Heir recoveries enqueue a `rung-lost-report`
job through the jobs port and emit `rung.closed` on the notifier port;
owner collects emit `checkin.recorded`; creations emit `ladder.created`.

### `GET /ladders/{id}/heir?height=N`

The heir's view at a block height (the query parameter is required):

```json
{
  "height": 5000,
  "heir": "noid1heir",
  "owner": "noid1owner",
  "recoverable": [{ "index": 0, "expiryHeight": 3880, "amountMicroNoid": 10000 }],
  "recoverableCount": 3,
  "recoverableAmountMicroNoid": 30000,
  "notYetRecoverableCount": 0,
  "closedByOwnerCount": 1,
  "closedByHeirCount": 0
}
```

A funded rung is recoverable exactly when `height >= expiryHeight`.

### `POST /discovery/filter`

```json
{
  "candidates": [
    {
      "instanceId": "inst-1",
      "amountMicroNoid": 10000,
      "maxFeeMicroNoid": 5800,
      "payer": "noid1heir",
      "payee": "noid1owner",
      "expiryHeight": 3880,
      "creationMarker": "rung-v1"
    }
  ],
  "expected": {
    "amountMicroNoid": 10000,
    "maxFeeMicroNoid": 5800,
    "payer": "noid1heir",
    "payee": "noid1owner",
    "expiryHeights": [3880],
    "expiryToleranceBlocks": 0,
    "requireCreationMarker": true
  }
}
```

Response: `accepted` (matching candidates), `rejected`
(`{instanceId, reasons}`), `acceptedCount`, `rejectedCount`. Rejection
reasons: `dust-amount`, `amount-mismatch`, `fee-cap-mismatch`,
`fee-cap-too-low`, `payer-mismatch`, `payee-mismatch`, `expiry-mismatch`,
`missing-creation-marker`, `invalid-instance-id`. Dust floor: amounts below
1,000 microNOID are rejected. All applicable reasons are reported per
candidate, not just the first.

## Cross-cutting middleware

Every response (including errors) carries:

- `x-request-id` — fresh `crypto.randomUUID()` per request (never echoed
  from the caller).
- Security headers: `x-content-type-options: nosniff`,
  `x-frame-options: DENY`, `referrer-policy: no-referrer`,
  `content-security-policy: default-src 'none'; frame-ancestors 'none'`,
  `cache-control: no-store`.

**CORS allowlist** — an `Origin` header present in the configured allowlist
gets `access-control-allow-origin` echoed plus `vary: Origin`; unknown (or
any, when unconfigured) origins get no CORS headers, and `OPTIONS`
preflights answer `403 FORBIDDEN`. Preflights run before auth and rate
limiting.

**Rate limiting** — fixed window, 120 requests / 60 s per client by default
(bucket key = API key id when authenticated, else the socket remote address;
`X-Forwarded-For` is deliberately ignored as spoofable). Over quota:
`429 RATE_LIMITED` with a `Retry-After` seconds header. `/health`, `/readyz`
and `/metrics` are exempt. Rejected authentication attempts additionally
consume a separate per-ADDRESS pre-auth quota (same limits) so key
brute-forcing cannot run unthrottled; valid-key traffic is never charged by
that bucket. Bucket memory is bounded (stale-window pruning + a
10,000-bucket cap).

**Auth (fail-closed)** — when API keys are configured, every request except
`/health`/`/readyz` must carry `x-rung-api-key`; a missing or wrong key is
`401 UNAUTHORIZED`. Keys are compared as SHA-256 digests via
`timingSafeEqual`. If the authenticator itself throws, the request is DENIED
with `500 INTERNAL` — never allowed through.

**Body limits kept** — 64 KiB request cap (`413 TOO_LARGE`, connection
closed after drain), `application/json` only on body routes
(`415` otherwise), unknown fields rejected, no stack traces or internals
ever returned or logged.

## Ports (dependency injection)

The API owns only interfaces, in `src/ports.ts`; defaults are process-local
so the server runs standalone. A real deployment injects them:

```ts
import { startServer } from "./src/server.ts";
import { ApiKeyAuthenticator } from "./src/auth.ts";
import { PgLadderStore } from "./adapters/pg-store.ts"; // your adapter
import { HttpNotifier } from "./adapters/http-notifier.ts";
import { AmqpJobQueue } from "./adapters/amqp-jobs.ts";

await startServer({
  store: new PgLadderStore(),          // LadderStore port
  notifier: new HttpNotifier(),        // Notifier port
  jobs: new AmqpJobQueue(),            // JobQueue port
  auth: new ApiKeyAuthenticator({ ops: "<secret>" }), // or a custom Authenticator
  allowedOrigins: ["https://rung.example"],
  rateLimit: { windowMs: 60_000, max: 300 },
});
```

- `LadderStore` (`src/store.ts` default: `InMemoryLadderStore`, non-durable,
  capped at 10,000 ladders) — CRUD + `closeRung`; throws `StoreError` with
  `NOT_FOUND`/`CONFLICT`, which the server maps to 404/409.
- `Authenticator` (`src/auth.ts` default: `ApiKeyAuthenticator` with zero
  keys = open mode) — MUST fail closed; a thrown error denies the request.
- `Notifier` (`src/defaults.ts` default: `InMemoryNotifier`, ring of 1,000
  events) — fire-and-forget sink.
- `JobQueue` (`src/defaults.ts` default: `InMemoryJobQueue`, bounded, stores
  only) — the API enqueues; execution belongs to a real worker.

## Error codes

Every error body is `{ "error": { "code": ..., "message": ..., "requestId": ... } }`.

| Code | HTTP | Meaning |
| ---- | ---- | ------- |
| `VALIDATION` | 400 | malformed body / field / terms, or wrong content-type (415) |
| `BAD_JSON` | 400 | body is not valid JSON |
| `TOO_LARGE` | 413 | body exceeds 64 KiB |
| `UNAUTHORIZED` | 401 | missing/invalid API key while auth is configured |
| `FORBIDDEN` | 403 | preflight from a non-allowlisted origin |
| `NOT_FOUND` | 404 | unknown path, ladder or rung index |
| `METHOD_NOT_ALLOWED` | 405 | wrong method on a known path |
| `CONFLICT` | 409 | rung already closed, or actor/height rule violated |
| `RATE_LIMITED` | 429 | over the rate-limit quota (see `Retry-After`) |
| `INTERNAL` | 500 | unexpected failure, incl. fail-closed auth errors (no internals leaked) |
| `UNAVAILABLE` | 503 | reserved (readiness answers 503 with a ready body) |

Core-side ladder rejections (bounds, amounts, distinct parties) are surfaced
as `VALIDATION` so clients see one code space.

## Limits and honest caveats

- Binds to `127.0.0.1` only. No chain calls. The default in-memory store,
  notifier and job queue are process-local and lose everything on restart —
  inject real ports before any multi-process or persistent deployment.
- Open auth mode is for localhost development only; configure keys before
  any shared exposure. It must NOT be exposed publicly as-is.
- Fee values and `NOMINAL_BLOCKS_PER_DAY = 2880` are planning estimates, not
  chain quotes.
- `/metrics` counters are process-local and reset on restart; they are not a
  persistent observability backend.
