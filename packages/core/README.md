# @rung/core

Rung ladder engine: the pure, zero-dependency TypeScript core for ladders of
Parano1d `refundable_payment` rungs (Parano1d BEYOND QUANTUM, Finance &
Payments track). No chain calls are made here; chain integration
(createObject / getObjectInstances / previewObjectCall / walletFundObject /
walletCallObject / receipt export-verify) lives in later lanes.

## What Rung is (internal mechanism, do not copy into public material)

An owner splits NOID into N ladder rungs. Each rung is one official
`refundable_payment` instance with role-swapped parties: payer = heir,
payee = owner. Before `expiry_height` the owner (payee) can collect/close;
at or after `expiry_height` the heir (payer) can recover/close. Close is
whole-instance only, no partial collection. An already-expired rung cannot be
stopped by the owner; at the exact expiry boundary the first closing call in
the block wins the race. The owner's "I'm alive" check-in is: collect every
unexpired rung (N calls, NOT atomic, resumable per rung) plus fund a fresh
ladder. Anyone can fund an instance from the same opening, so discovery must
filter dust/griefing instances. The receiving wallet must be active at close.

## Run / test

Requires Node >= 24 (native TypeScript type stripping, erasable syntax only).
Zero dependencies; nothing to install.

```
npm test        # node --test "test/*.test.ts"
```

Note: on Node 24.22.3 the directory form `node --test test/` fails with
MODULE_NOT_FOUND (runner quirk in this patch); the glob form above and bare
`node --test` both work and are what this package uses.

## API summary

All amounts/heights are integers; amounts are in microNOID. All errors are
`RungError` with a stable `code` (see `src/errors.ts`) — no string matching.

- `src/ladder.ts` — validation + deterministic terms builder.
  `validateLadderParams(params)` enforces: distinct non-empty owner/heir
  addresses, integer heights/counts/amounts, `rungCount` 1..1024,
  `silenceBlocks` 1..365 days and `periodBlocks` 1..30 days (nominal
  2880 blocks/day), total >= `rungCount` x 1,000 microNOID (dust floor),
  total divisible by `rungCount`, total <= 10^12, fee cap >=
  `MIN_FEE_CAP_MICRONOID` (currently the estimated closing fee, 5,800
  microNOID — a lower cap would strand the rung: neither party could afford
  to close it).
  `buildTerms(params)` returns rung k = 0..N-1 as
  `{ index, payer: heir, payee: owner, expiryHeight: start + silence + k*period, maxFeeMicroNoid, amountMicroNoid }`.
- `src/state.ts` — per-rung state machine `funded -> closed-by-owner /
  closed-by-heir` (closed is terminal). Guards: owner collect only at
  `height < expiry`; heir recover only at `height >= expiry`; wrong actor or
  wrong height is a typed error (`WRONG_ACTOR`-family: `OWNER_TOO_EARLY`,
  `HEIR_TOO_EARLY`, `ALREADY_CLOSED`, `NOT_FOUND`, ...). `Ladder.statusAt(h)`
  returns collectable / recoverable / closed counts and amounts.
- `src/checkin.ts` — `planCheckIn(ladder, height)` returns ordered per-rung
  actions (`collect` / `already-expired-lost` / `already-closed`).
  `remainingCheckInActions(plan, completedIndexes)` gives the resumable
  remainder. `freshLadderParams(previous, newStartHeight)` builds the refill
  ladder params (same shape, new anchor, re-validated).
- `src/fees.ts` — estimates from the fee floor
  `5,000/tx + 100/input + 700/output + 2,500/net new slot` (integer
  microNOID): `estimateFundingTxFee` (10 rungs, 1 input = 37,800),
  `estimateCloseFee` (= 5,800), `estimateCheckInFee` (collects + refill).
  These are ESTIMATES, not quotes.
- `src/discovery.ts` — `discoverInstances(candidates, terms)` filters scanned
  instances to the ladder's own rungs (payer/payee/amount/fee-cap/expiry must
  each match exactly; one match per slot), rejecting dust/griefing with
  reasons (`DUST_AMOUNT`, `PARTY_MISMATCH`, `AMOUNT_MISMATCH`,
  `FEE_CAP_MISMATCH`, `EXPIRY_MISMATCH`, `DUPLICATE_SLOT`).

## Limits (honest state)

- Pure engine only: no chain calls, no networking, no persistence.
- Kill-check fee numbers (29 Dec, occupancy < 50%) are baked into tests as
  references; real fees may differ — nothing here is a fee guarantee.
- Mainnet proof is pending NOID allocation; no users, transactions or yields
  are claimed anywhere in this package.
- Expiry is block height with the nominal 2880 blocks/day assumption; actual
  block time drift is not modeled.
- The receiving wallet must be active at close; wallet liveness is out of
  scope for this package.
