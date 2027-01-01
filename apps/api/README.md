# Rung API (lane 2 backend)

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

## Test

```sh
cd apps/api
npm test                 # node --test (real HTTP on an ephemeral port)
```

## Endpoints

| Method | Path                  | Purpose |
| ------ | --------------------- | ------- |
| GET    | `/health`             | liveness + version |
| POST   | `/ladder/plan`        | validate params, return deterministic terms + fee estimates |
| POST   | `/ladder/checkin-plan`| ordered per-rung check-in actions, resumable |
| POST   | `/discovery/filter`   | screen candidate instances against expected terms |

### `GET /health`

```json
{ "ok": true, "service": "rung-api", "version": "0.1.0" }
```

### `POST /ladder/plan`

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

Response: `terms` (one per rung, rung k expires at
`startHeight + silenceBlocks + k * periodBlocks`, payer = heir, payee =
owner), `fees` (`fundingTxMicroNoid`, `closeOneRungMicroNoid`,
`fullCheckinMicroNoid`) and a `summary`. Fee numbers are estimates from the
lane-1 fee formula (5,000/tx + 100/input + 700/output + 2,500 per net new
slot), not quotes. `fullCheckinMicroNoid` assumes the worst case (all rungs
still live and collectable at check-in time).

### `POST /ladder/checkin-plan`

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

## Error codes

Every error body is `{ "error": { "code": ..., "message": ... } }`.

| Code | HTTP | Meaning |
| ---- | ---- | ------- |
| `VALIDATION` | 400 | malformed body / field / terms, or wrong content-type (415) |
| `BAD_JSON` | 400 | body is not valid JSON |
| `TOO_LARGE` | 413 | body exceeds 64 KiB |
| `METHOD_NOT_ALLOWED` | 405 | wrong method on a known path |
| `NOT_FOUND` | 404 | unknown path |
| `INTERNAL` | 500 | unexpected failure (no internals leaked) |

Core-side ladder rejections (bounds, amounts, distinct parties) are surfaced
as `VALIDATION` so clients see one code space.

## Limits and honest caveats

- Binds to `127.0.0.1` only. No chain calls, no authentication yet. It must
  NOT be exposed publicly as-is.
- Request body limit 64 KiB; `content-type` must be `application/json` on
  POST; unknown top-level fields are rejected; no stack traces or internals
  are ever returned or logged.
- Fee values and `NOMINAL_BLOCKS_PER_DAY = 2880` are planning estimates, not
  chain quotes.
