# packages/chain — Rung chain adapter + deterministic simulator

Adapter implementing the kill-check shapes for Rung's refundable_payment
mechanism, plus a deterministic in-memory chain simulator. TypeScript,
erasable syntax only, Node 24 built-ins only, zero dependencies.

**This package never touches a real chain.** The real network adapter is a
fail-closed stub; see "Honest limits" below.

## Run / test

```sh
npm test          # node --test "test/**/*.test.ts"
```

57 tests, all green. Note: `node --test test/` (bare directory argument) is
broken on Node v24.22.3 — the runner treats the directory as an entry
module and fails with MODULE_NOT_FOUND — so the test script uses an
explicit glob instead. Same runner, same files.

## Interface summary (`src/adapter.ts`)

One Rung ladder rung = one `refundable_payment` instance, role-swapped:
payer = heir, payee = owner.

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

Typed error codes (`ChainError.code`): `NOT_CONNECTED`, `WRONG_ACTOR`,
`TOO_EARLY`, `TOO_LATE`, `ALREADY_CLOSED`, `INACTIVE_WALLET`,
`UNKNOWN_INSTANCE`, `VALIDATION`.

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
- `src/real-adapter.ts` — fail-closed real network adapter stub.
- `src/index.ts` — exports.
- `test/*.test.ts` — lifecycle E2E, boundaries/race, fees, wallets,
  receipts, real-adapter fail-closed, determinism.

## Honest limits

- The simulator is a model, not a chain: block production, mempools,
  transaction ordering inside a real block and re-orgs are not simulated.
  "First close wins" is modeled as first call at a given height in call
  order, which is strictly simpler than on-chain inclusion order.
- Fee numbers are floor estimates from the 29 Dec kill-check at <50%
  occupancy; real fees move with occupancy.
- **No real chain connection of any kind.** `RealChainAdapter` fails closed
  with `NOT_CONNECTED` on every method. Mainnet proof is pending the
  organizer NOID allocation + SDK access; nothing here should be read as
  having touched mainnet, testnet, keys or funds.
- Address formats, signature checks and the 1,000-microNOID per-rung
  ladder policy floor live in other layers (`packages/core`, later lanes);
  this package validates terms only structurally.
