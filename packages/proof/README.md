# @rung/proof

Rung proof runbook-as-code: the mainnet proof is planned, gated and verified
in code BEFORE any NOID exists, so that when the organizer allocation and the
owner's explicit approval arrive, the run is executable and safe. Zero
dependencies; Node >= 24 (native TypeScript type stripping, erasable syntax
only).

**Status: mainnet proof is BLOCKED.** It waits on (1) the organizer NOID
allocation and (2) the owner's explicit approval of the exact source,
destination, asset and amount. Nothing in this package can change that, and
nothing here pretends otherwise.

## What this package is (and is not)

- It PLANS a proof run: an ordered step list with expected fees (kill-check
  fee floor), expected state changes, and a verification check per step.
- It GATES a live run: the spend guard refuses live mode unless every
  approval condition matches exactly.
- It VERIFIES receipts: exported chain receipts are checked for shape,
  recomputed fee, actor identity, height legality and resulting state.
- It REPORTS status: ladder state at a height plus a proof-readiness
  checklist, all from values passed in.

It is NOT a signer, a wallet, a broadcaster, or an API client. There is no
code path in this package that signs, sends, or broadcasts anything. Even an
approved live run only prints the steps a human-approved external signer
would execute. The signing wallet is a human decision, outside this package,
every time.

## Run / test

```
npm test            # node --test "test/*.test.ts" — 89 tests
```

Note: on Node 24.22.3 the directory form `node --test test/` fails with
MODULE_NOT_FOUND (same runner quirk documented in packages/core); the glob
form above is what this package uses.

## CLI (prints JSON only)

```
node src/cli.ts plan           # full-variant plan with exact microNOID math
node src/cli.ts dry-run        # DEFAULT: every step + guard verdict
node src/cli.ts live           # guard-gated live attempt; signs nothing
node src/cli.ts verify <file> [context-file]
                               # verify an exported receipt JSON file
```

Exit codes: 0 success, 1 guard refusal / failed verification, 2 usage error.

**Receipt verification scope.** `verify` without a context file is PARTIAL:
it checks envelope integrity, JSON shape, the recomputed fee and
role/action/status consistency only. Actor identity, height legality
(owner strictly before expiry, heir at/after) and transferred = amount - fee
require the expected facts from a context file:

```
node src/cli.ts verify receipt.json context.json
```

The context file is a JSON object; for a call (close) receipt, a FULL
verification needs at least:

```json
{
  "expectedOwner": "<owner address>",
  "expectedHeir": "<heir address>",
  "expiryHeight": 1002880,
  "amountMicroNoid": 1000000
}
```

(`expectedInstanceId` is optional and adds an instance-identity check.)
Context fields are validated before use — a wrong-typed or unknown field is
a JSON usage error (exit 2), never a crash. Actor identity requires BOTH
role addresses: the verifier looks up the expected actor by the receipt's
role, so a context with only one of the two addresses leaves that check
undone. An empty `{}` context is refused. Scope is derived from the checks
that ACTUALLY ran — the output's `checksRun` array is the authoritative
record — and a FAILED verification is always reported as partial, never as
`full`.

Dry-run is the default command (running the CLI with no arguments is a
dry-run). A dry-run stays a dry-run even when the approval env is fully and
correctly set; `live` is the only way to request live mode, and it refuses
with a non-zero exit unless every condition below matches exactly.

## The exact approval env contract

A live run proceeds only if ALL of:

```
RUNG_PROOF_LIVE=1
RUNG_PROOF_APPROVED_MICRONOID=<plan totals.requiredBalanceMicroNoid, as a decimal string, exact>
RUNG_PROOF_APPROVED_ADDRESSES=<owner>,<heir>       # no spaces, owner first
```

- `requiredBalanceMicroNoid` is the conservative upper bound the funder must
  hold: ladder total + funding fee + the two demo close fees. On mainnet a
  close draws its fee out of the instance amount, so the real peak need may
  be lower; the approval must match the computed bound exactly anyway
  (off-by-one is a refusal).
- `RUNG_PROOF_LIVE` must be the exact string `1`. Any other value
  (`true`, `yes`, `01`, `1 `) is a typed refusal
  (`GUARD_LIVE_FLAG_INVALID`), not a silent fallback.
- Refusal codes: `GUARD_LIVE_FLAG_MISSING`, `GUARD_LIVE_FLAG_INVALID`,
  `GUARD_AMOUNT_MISMATCH`, `GUARD_ADDRESS_MISMATCH`. The refusal lists every
  failed condition, not just the first.

The demo parameters in `src/cli.ts` (`DEMO_OWNER_ADDRESS` /
`DEMO_HEIR_ADDRESS`, 10 rungs x 1,000,000 microNOID, 2,880-block silence and
period) are placeholders for local dry-runs only. A real run is planned from
owner-supplied parameters via `buildProofPlan()` — which recomputes the
approval contract, so the env values must be recomputed with it.

## Modules

- `src/plan.ts` — `buildProofPlan(input, variant)` / `buildProofVariants()`.
  `variant` fixes the rung count: `spike` = 1 rung, `full` = 10 rungs.
  Steps: fund ladder -> verify instances -> owner collect one rung (the
  "I'm alive" check-in proof) -> wait/advance note -> heir recover one rung
  at/after expiry -> export receipts. Every step carries an expected fee,
  an expected state change and a verification check. Spike caveat: with one
  rung, owner-collect and heir-recover target the SAME rung and at most one
  can execute (first-close-wins); the step notes say so, and the full
  variant demonstrates both on different rungs.
- `src/guard.ts` — `evaluateGuard(env, plan)`: the three conditions above,
  each with expected/actual and a typed failure code. Pure evaluation; no
  exceptions for mismatches, no side effects.
- `src/receipt.ts` — `verifyReceiptJson()` / `verifyReceiptText()` accept a
  bare receipt or the exported envelope `{version, integrity, receipt}`
  (SHA-256 over canonical JSON with sorted keys, same form the
  packages/chain simulator exports). Recomputes the expected fee from the
  kill-check floor (close = 5,800; funding N rungs = 5,000 + 100 +
  (N+1)x700 + Nx2,500) and checks state legality: owner (payee) only
  strictly before expiry, heir (payer) only at/after expiry, role/action
  and status consistency, transferred = amount - fee. Typed rejection codes
  (`RECEIPT_*`) distinguish tampering (integrity) from semantic
  inconsistencies (fee, actor, height, status, amount).
- `src/status.ts` — `buildLadderStatus(terms, height, statuses?)` gives
  collectable / recoverable / closed counts and amounts plus the next
  expiry; `buildReadiness({allocationReceived, approvalExact,
  adapterConnected})` is the proof-readiness checklist; `buildStatusData()`
  combines both. Every input is passed in by the caller; nothing is fetched.
- `src/errors.ts` — `ProofError` with stable codes; never string-match.

## Honest limits

- No signer, no wallet integration, no transport, no network calls of any
  kind — enforced by `test/hygiene.test.ts`, not just by documentation.
- Fees are kill-check ESTIMATES at <50% occupancy, not quotes; a real run
  must re-check actual fees before approval.
- The receipt verifier checks the receipts it is given; it cannot prove a
  receipt came from mainnet. Chain-level authenticity is the adapter lane's
  job, and the real adapter is a fail-closed stub until integration exists.
- The readiness checklist reflects booleans the caller supplies; it does not
  discover anything.
- Everything above is pending the NOID allocation and explicit owner
  approval; until then the only executed path is the dry-run.
