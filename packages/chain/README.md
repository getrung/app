# packages/chain — Rung chain adapter, deterministic simulator, local RPC adapter

Adapter implementing the kill-check shapes for Rung's refundable_payment
mechanism, a deterministic in-memory chain simulator, and a read-only
JSON-RPC 2.0 client for a LOCAL Parano1d node. TypeScript, erasable syntax
only, Node 24 built-ins only, zero dependencies.

**This package never touches a public chain by default.** The only network
code is the local-node RPC adapter, which is loopback-only by policy (a
remote endpoint requires the explicit `RUNG_ALLOW_REMOTE_RPC=1` flag, and
the flag is re-checked on every dispatch) and cannot sign, spend or
broadcast anything — that guarantee is unconditional and has no flag. See
"Honest limits" below.

## Run / test

```sh
npm test          # node --test "test/**/*.test.ts"
```

93 tests, all green. Note: `node --test test/` (bare directory argument) is
broken on Node v24.22.3 — the runner treats the directory as an entry
module and fails with MODULE_NOT_FOUND — so the test script uses an
explicit glob instead. Same runner, same files.

## Interface summary (`src/adapter.ts`)

One Rung ladder rung = one `refundable_payment` instance, role-swapped:
payer = heir, payee = owner. (The simulator implements the full
`ChainAdapter` interface; the RPC adapter below is a separate, narrower
read-only client for a local node and is not a `ChainAdapter`.)

- `createObject(terms)` -> objectId. Terms: `{ payer, payee, expiryHeight,
  maxFeeMicroNoid, amountMicroNoid }`. Anyone may create objects.
- `getObjectInstances(objectId)` -> `ObjectInstance[]`. All instances funded
  from that object — genuine rungs and third-party copies alike.
- `previewObjectCall(instanceId, actor, height)` -> dry-run a close at an
  arbitrary height: `{ allowed, role, action, estimatedFeeMicroNoid, reason }`.
  Never mutates; unknown instances throw `UNKNOWN_INSTANCE`.
- `walletFundObject(objectId, amount)` -> fund receipt. Funds ONE instance
  from the connected wallet; the funded amount is chosen by the funder, so
  anyone can fund a dust/lookalike instance from the same opening.
- `walletFundObjects(entries)` -> fund receipt for several instances in ONE
  tx (1 input, N+1 outputs, N net new slots). Ten rungs = 37,800 microNOID
  in fees, matching the kill-check.
- `walletCallObject(instanceId, actor)` -> call receipt. Owner (payee)
  collects strictly before expiry; heir (payer) recovers at/after expiry;
  close is whole-instance; the first closing call in a height wins and
  later calls at that height see `ALREADY_CLOSED`.
- `exportReceipt(receipt)` / `verifyReceipt(exported)` — tamper-evident
  round-trip: canonical (sorted-key) JSON payload + SHA-256 integrity;
  any payload or checksum edit is rejected with `VALIDATION`.

## Local-node RPC adapter (`src/rpc-adapter.ts`)

`Parano1dRpcAdapter` is a JSON-RPC 2.0 client for a **local** Parano1d
node. What it can and cannot do:

- **Endpoint policy.** Default endpoint `http://127.0.0.1:9601`
  (`DEFAULT_RPC_URL`), overridable via the `RUNG_RPC_URL` environment
  variable or the `url` option. Only loopback endpoints are allowed —
  `127.0.0.0/8`, `::1` / `[::1]`, `localhost` — everything else throws
  `NOT_ALLOWED` at construction, before any network object exists. A
  remote node requires the explicit `RUNG_ALLOW_REMOTE_RPC=1` environment
  flag. URLs with embedded credentials and non-http(s) schemes are
  rejected with `VALIDATION`.
- **Read methods** (`paranoid_` namespace), shaped to the published node
  docs (docs.parano1d.org/reference/rpc, positional params, μNOID money
  fields, lowercase-hex hashes without 0x): `getChainInfo()` (documented
  ChainInfo schema: height, best_hash → bestBlockHash, difficulty_target,
  active_slot_count, log_slots, circulating_supply_micronoid as decimal
  string), `blockCount()`, `getTx(txId)` (documented TxInfo INDEX-POINTER
  schema: tx_hash, height, block_hash, tx_position — amount/fee fields are
  deliberately absent because getTx does not carry them; null →
  `UNKNOWN_INSTANCE`), `estimateFundFee(n)` (`paranoid_estimateFee` with
  positional `n_outputs = n + 1` for instance + change output) and
  `estimateCloseFeeRpc()` (`paranoid_estimateFeeDetailed[1, 1]`, returning
  the documented `fee_micronoid`). Every response envelope is validated
  (JSON-RPC 2.0: `"jsonrpc": "2.0"`, matching numeric `id`, exactly one of
  `result`/`error`, no batches) and every result field is re-checked
  against its expected shape; violations are `RPC_MALFORMED`. HTTP status
  is checked before decoding: a failed HTTP status carrying a RESULT
  envelope is refused (`RPC_MALFORMED`), while a valid JSON-RPC error
  envelope is still surfaced as `RPC_ERROR`.
- **Typed failures.** Node JSON-RPC errors -> `RPC_ERROR` (code and
  message preserved); request failure or timeout -> `RPC_TIMEOUT`
  (per-request, default 10,000 ms, `timeoutMs` option / per-call
  override, capped at 2^31−1 ms because Node timers clamp above that to
  1 ms); non-conforming JSON or envelope -> `RPC_MALFORMED`; an unknown
  tx id (node answers `null`) -> `UNKNOWN_INSTANCE`. Timeouts ABORT the
  in-flight request (`AbortController`), so a late response can never be
  delivered after the caller has seen `RPC_TIMEOUT`. Bodies are
  size-capped at 1 MiB and body reads are deadline-guarded against
  stalled or endless drip responses.
- **Dry-run intent previews only.** `previewFundIntent(terms)` and
  `previewCloseIntent(instanceId, amount)` build a validated local
  `SpendIntent` (kill-check fee estimate + current node height, offline
  falls back to height 0). They are read-only: nothing is signed, nothing
  is sent.
- **Spend guard fails closed.** The only signing-shaped entry point,
  `buildSpendIntent(...)`, throws `SPEND_DISABLED` unless BOTH (a)
  `RUNG_ALLOW_SPEND=1` is set explicitly AND (b) the caller passes
  `confirmAmountMicroNoid` exactly equal to `amountMicroNoid`. Even when
  both hold, the return value is a plain local intent object — **the class
  has no broadcast/spend/send method at all**, so no caller can transmit a
  transaction through it.
- **No secrets, no keys, no dependencies.** Transport is `fetch` with an
  injectable `fetchImpl` seam for tests; the env source is injectable too,
  so tests never mutate real `process.env`. Tests run against a mock
  JSON-RPC node bound to `127.0.0.1` on an ephemeral port.

Typed error codes (`ChainError.code`): `NOT_CONNECTED`, `WRONG_ACTOR`,
`TOO_EARLY`, `TOO_LATE`, `ALREADY_CLOSED`, `INACTIVE_WALLET`,
`UNKNOWN_INSTANCE`, `VALIDATION`, and the RPC lane's `SPEND_DISABLED`,
`RPC_ERROR`, `RPC_TIMEOUT`, `RPC_MALFORMED`, `NOT_ALLOWED`.

Role/height mapping: a caller that is neither payer nor payee gets
`WRONG_ACTOR`; the heir recovering before expiry gets `TOO_EARLY`; the
owner collecting at/after expiry gets `TOO_LATE`.

## Simulator semantics (`src/simulator.ts`)

- **Height**: explicit and monotonic (`advanceTo` / `advanceBlocks`);
  going backwards is a `VALIDATION` error.
- **Wallets**: registered with a starting balance via `createWallet`;
  active unless marked otherwise. Funding uses the connected wallet
  (`connectWallet`); closing uses the explicit `actor`, which is also the
  receiver (owner collects to the payee, heir recovers to the payer), so
  the receiving wallet must be active or the close is rejected with
  `INACTIVE_WALLET`.
- **Fees** (kill-check floor `5,000/tx + 100/input + 700/output +
  2,500/net-new-slot`, estimates not quotes):
  - funding N instances in one tx: `5,000 + 100 + (N+1)*700 + N*2,500`
    → 10 rungs = **37,800 microNOID**;
  - close: **5,800 microNOID**, charged out of the instance amount; the
    receiver nets `amount - fee`; a close is rejected when the instance's
    fee cap is below the close fee.
- **Balances**: tracked per address; funding debits `amount + fee` from the
  funder, closing credits `amount - fee` to the closer.
- **Dust/griefing**: anyone can fund an object's opening with any positive
  amount; dust instances coexist with genuine rungs and are distinguishable
  by terms (`instanceMatchesTerms` compares payer, payee, expiry, fee cap
  and amount). The griefer pays their own funding cost; nothing is
  refunded to them.
- **Determinism**: ids come from per-simulator counters (`obj-`, `inst-`,
  `tx-` + 6 digits, optional `idPrefix`); there is no `Date.now()` and no
  randomness at all. The same call sequence on a fresh simulator produces
  identical ids, receipts and balances — asserted byte-for-byte in the
  determinism tests.
- Receipts carry `kind, txId, height, actor, feeMicroNoid` plus the
  per-kind fields (funded instances and resulting state for a fund; role,
  action, transferred amount and resulting instance status for a call).

## Files

- `src/adapter.ts` — interface, shapes, fee helpers, terms validation.
- `src/simulator.ts` — the deterministic in-memory implementation.
- `src/real-adapter.ts` — fail-closed real network adapter stub (no RPC).
- `src/rpc-adapter.ts` — local-node JSON-RPC 2.0 client, read-only +
  dry-run intents, fail-closed spend guard.
- `src/index.ts` — exports.
- `test/*.test.ts` — lifecycle E2E, boundaries/race, fees, wallets,
  receipts, real-adapter fail-closed, determinism, RPC adapter
  (success / RPC error / timeout / malformed JSON / loopback policy /
  spend guard against a 127.0.0.1 mock node).

## Honest limits

- The simulator is a model, not a chain: block production, mempools,
  transaction ordering inside a real block and re-orgs are not simulated.
  "First close wins" is modeled as first call at a given height in call
  order, which is strictly simpler than on-chain inclusion order.
- Fee numbers are floor estimates from the 29 Dec kill-check at <50%
  occupancy; real fees move with occupancy.
- **No public testnet and no mainnet connection of any kind.** There is no
  public Parano1d testnet to point at; `RealChainAdapter` fails closed
  with `NOT_CONNECTED` on every method, and the RPC adapter is loopback-only
  by policy (the only exception is the explicit `RUNG_ALLOW_REMOTE_RPC=1`
  opt-in, which is still read-only — nothing in this package can sign,
  spend or broadcast regardless of flags). Mainnet proof is pending the
  organizer NOID allocation + SDK access; nothing here should be read as
  having touched mainnet, testnet, keys or funds, and no transaction was
  ever broadcast.
- Address formats, signature checks and the 1,000-microNOID per-rung
  ladder policy floor live in other layers (`packages/core`, later lanes);
  this package validates terms only structurally.
- The RPC adapter assumes the documented `paranoid_` method names and
  result shapes; it validates defensively (`RPC_MALFORMED`) rather than
  trusting the node, but real-node field semantics (e.g. fee-source rules
  for closes) are unverified until NOID allocation.
