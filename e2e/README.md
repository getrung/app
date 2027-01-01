# Rung backend end-to-end tests

Boots the REAL API server (`apps/api/src/server.ts`) as its own process —
exactly the way `deploy/Dockerfile` runs it — and drives it over public
HTTP on an OS-assigned loopback port. Nothing is mocked: the server is a
real child process, the chain side is the real deterministic simulator
(`packages/chain`), driven directly because there is no chain RPC yet.

Zero npm dependencies: Node 24 built-ins only (`node:test`, `node:assert`,
`node:child_process`, `fetch`).

## Run

```sh
node --test --experimental-strip-types e2e.test.ts
```

## What is covered

| Test | Environment contract | Glue-gated? |
| ---- | -------------------- | ----------- |
| lifecycle: plan -> fund -> discovery -> check-in (fresh, resumed, executed) | none (open mode) | no |
| plan / discovery / transport failure contracts | none (open mode) | no |
| auth: configured keys deny without/with wrong key, allow with the right key | `RUNG_API_KEYS=keyId:secret` | no |
| auth: malformed `RUNG_API_KEYS` refuses startup (fail closed) | `RUNG_API_KEYS` (bad value) | no |
| restart: created ladder + recorded close survive a full restart on one store dir | `RUNG_STORE_DIR=<temp dir>` | **yes** (see below) |
| stored flow: stored check-in plan, recorded closes, heir recoverability | none (open mode) | no |
| ops: `/readyz`, `/metrics`, security headers, fresh request ids | none (open mode) | no |

### The glue-gated restart test

The test writes the documented environment contract: it boots the real
server with `RUNG_STORE_DIR` pointing at a fresh temp directory, creates a
ladder, records one rung close, stops the process, boots a brand-new
process on the same directory and asserts the ladder — including the
closed rung's status and `closedAtHeight`, enforceable via a `409` on
re-close — came back from disk.

The server entrypoint does not honor `RUNG_STORE_DIR` yet (the store port
wiring is the coordinator glue merge). The test detects this honestly
instead of failing against wiring nobody merged: after the create, the
`FileStore` durability contract ("every mutation is persisted BEFORE the
call returns") forbids an empty store directory. The skip is therefore
tied to exactly one condition — the directory is empty after a successful
create against a live server — and a directory-read error fails the test
instead of skipping. Once the glue is merged, the same test asserts
persistence for real: the first server is fully stopped before the second
one boots, and a persistence regression then FAILS (the probe finds files
and the restart assertions run); it cannot silently regress back into a
skip without the server first regressing to ignore `RUNG_STORE_DIR`
entirely, which the probe itself reports.

## Determinism and hygiene

- Ports are always OS-assigned (`RUNG_API_PORT=0`); no fixed port can
  collide with a concurrent run.
- Ladder parameters, heights and expected balances are static constants;
  the only random value is the per-run API-key secret.
- Metrics assertions use exact counters, which is safe because every
  request in the test is accounted for.
- Every booted server is stopped (`SIGTERM`, bounded `SIGKILL` escalation)
  in a `finally`; temp store directories are removed. Startup-failure
  contracts are asserted on a bounded `bootUntilExit` that kills the child
  if it fails to exit.
