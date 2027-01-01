# Rung backend deploy runbook

Operational runbook for the Rung backend API container (`rung-api`). This is
the deploy surface: image, compose stack, environment, backup/restore, and
rollback. No secrets are stored in this repository.

## 1. What runs

- `apps/api` — zero-dependency Node 24 HTTP API, JSON only, bound to
  `127.0.0.1` inside its container. Endpoints: `/health`, `/readyz`,
  `/metrics`, `/ladder/plan`, `/ladder/checkin-plan`, `/discovery/filter`,
  and the stored-ladder surface `/ladders/...` (create, list, get,
  check-in plan/record, heir recoverable status).
- `edge` — an nginx sidecar that SHARES the API's network namespace and
  forwards to the API's loopback. Docker publishes ports at
  network-namespace level and only to a container's network address, so a
  127.0.0.1-bound service cannot be published directly; the edge listener
  (0.0.0.0:8080 inside the shared netns, which has no public interface) is
  what makes the host loopback mapping work at all. The edge is the
  reverse-proxy integration point: mount your own TLS config over
  `/etc/nginx/conf.d` (see `proxy/default.conf` for the baseline).
- The API is STATEFUL: every created ladder and every recorded rung close
  lives in the durable store at `/var/lib/rung/store` (the `rung-store`
  volume). Writes are atomic (temp file + fsync + rename) and persisted
  before the API answers, with rotating backups (`store.json.1`..`3`) one
  write behind, so a container restart — clean or crashed — loses nothing.
  If the stored data is damaged and no intact backup can recover it, the
  server REFUSES to start instead of silently serving an empty ladder set
  (§6).

## 2. Build and start

Prereqs: **Docker Engine >= 28.0.0** with the compose plugin (older engines
can let hosts on the same L2 network reach ports published to `127.0.0.1`,
which would break the host-only boundary this runbook promises for an
unauthenticated API — verify with `docker version --format
'{{.Server.Version}}'`; on older engines add host firewall rules before
starting). Node version is pinned by the image (`node:24-alpine`); no npm
install step exists (zero dependencies).

```sh
cd deploy
cp .env.example .env        # edit if needed; .env is git-ignored material
docker version --format '{{.Server.Version}}'   # must be >= 28.0.0
docker compose up -d --build
docker compose ps           # api (healthy) + edge Up
curl -fsS http://127.0.0.1:8787/health
```

The build context is the repository root (`docker-compose.yml` sets it), so
run compose from `deploy/` or pass `-f deploy/docker-compose.yml` from the
root.

Exposure model (do not weaken it):

- the API binds `127.0.0.1` in the container — never widened;
- the only host mapping is `127.0.0.1:<port>:8080` on the edge sidecar,
  which lives in the API's network namespace — never `0.0.0.0`, never a
  public interface;
- the shared network namespace DOES have a container-network address on the
  compose bridge, so any container attached to that same bridge can also
  reach the edge at `api:8080` directly. That bridge is a trusted boundary:
  never attach untrusted workloads to the `rung_default` network;
- the API's authentication posture is fail-closed in deployed mode (check
  `apps/api/src/auth.ts` and `/readyz`'s `checks.auth` before any exposure);
  it must NOT be exposed publicly as-is either way.

## 3. Environment

`deploy/.env.example` documents every supported variable; copy it to `.env`.
Never commit `.env`. Credentials (API keys, TLS material, notification
endpoints) are injected as deployment secrets (docker secrets / orchestrator
secrets), not as entries in `.env` or `.env.example`.

Ladder persistence is configured by two variables (both documented in
`.env.example`):

- `RUNG_STORE_DIR` — the durable store directory. The compose stack pins it
  to the `rung-store` volume (`/var/lib/rung/store`); the image sets the
  same default, so a bare `docker run` is persistent too. Without this
  variable a non-test server process refuses to start (fail closed: it will
  not serve ladders from memory it loses on restart).
- `RUNG_STORE_BACKEND` — optional override. `memory` runs the process-local
  in-memory store regardless of `RUNG_STORE_DIR` (explicit dev/test escape
  hatch; data dies with the process — never set it on the compose stack, the
  volume is the point of running it here). `file` requires
  `RUNG_STORE_DIR`. Anything else stops startup.

## 4. Health and logs

```sh
docker compose ps                     # STATUS must reach "Up ... (healthy)"
docker inspect --format '{{json .State.Health}}' rung-api-1
docker compose logs -n 200 api
```

The container healthcheck hits `/health` on the container loopback every 30s
(5s timeout, 3 retries, 10s start period). `/readyz` additionally reports the
store check: with the persistent backend it verifies the store directory is
still reachable (an unmounted volume reports `checks.store: "error"` and the
endpoint answers 503). A restarting/unhealthy API is an incident: check logs
first, then rollback (§7).

The API also applies its own request hygiene (30s request timeout, 64 KiB
body cap, JSON-only content type); a flood of malformed requests is expected
to surface as 4xx responses, not restarts.

**After ANY api container restart — automatic (`restart: unless-stopped`),
manual (`docker compose restart api`), or crash-restart — the edge sidecar
keeps the OLD network namespace and the published host port stays dead
(verified on this stack: `docker compose restart api` left the host mapping
resetting until the edge was recreated).** The recovery is one command and
must be part of every restart procedure:

```sh
docker compose up -d --force-recreate edge   # rejoin the fresh api netns
curl -fsS http://127.0.0.1:8787/health       # confirm the mapping lives
```

If a crash-looping API triggers repeated restarts, expect to repeat the edge
recreate each time the API settles healthy.

## 5. Backup

The only durable state is the `rung-store` volume: `store.json` (the live
store), `store.json.1`..`store.json.3` (rotating pre-write backups) and, only
after a detected corruption, `store.json.corrupt` (parked bytes kept for
post-mortem).

```sh
# Consistent-enough snapshot for a single-container volume:
docker run --rm \
  -v rung_rung-store:/data:ro \
  -v "$PWD/backup:/backup" \
  alpine:3.21 \
  sh -c 'cd /data && tar -czf /backup/rung-store-$(date -u +%Y%m%dT%H%M%SZ).tar.gz .'

# Verify EVERY archive is non-empty and readable, one at a time (a glob
# would hand tar several filenames at once and it would treat all but the
# first as member names to find inside the first archive):
for archive in backup/rung-store-*.tar.gz; do
  tar -tzf "$archive" >/dev/null || echo "CORRUPT OR EMPTY: $archive"
done
```

`rung_rung-store` is the compose project (`name: rung`) prefixed volume name;
adjust if you override the project name (`docker compose ls` shows it).
Schedule the snapshot before any deploy, and keep at least the previous
working backup plus the one taken immediately before a state-migrating
upgrade. Store backups off-host; a backup on the same disk as the volume is
not a backup.

## 6. Restore

```sh
cd deploy
docker compose stop api
docker run --rm \
  -v rung_rung-store:/data \
  -v "$PWD/backup:/backup:ro" \
  alpine:3.21 \
  sh -c 'rm -rf /data/* && tar -xzf /backup/<backup-file>.tar.gz -C /data'
docker compose up -d
curl -fsS http://127.0.0.1:8787/health
```

The restore stops only `api`; `edge` keeps running and serves 502s until the
API is back — expected, do not "fix" it by widening the API bind.

After any restore, run a smoke pass: `/health`, `/readyz` (the store check
must report `ok`), one `/ladder/plan`, and — when a known-good ladder exists
in the restored data — one `/ladders/<id>/checkin-plan` against it (see
`e2e/` for the exact request/response shapes).

### 6.1 The API refuses to start on an unrecoverable store

Fail-closed by design: if the live store file is damaged AND no intact
backup generation can be recovered, the server exits at startup instead of
serving an empty ladder set. The damaged bytes are kept at
`store.json.corrupt` inside the volume. The response:

1. Read the container log — the failure names the store directory and the
   parked file.
2. Inspect `store.json.corrupt` (it is JSON-damage post-mortem material).
   Recover what you can; it is the only copy of what the live file held.
3. If (and only if) you have confirmed nothing is recoverable and you
   accept starting with an empty ladder set, remove the parked file and
   restart:

   ```sh
   docker compose stop api
   docker run --rm -v rung_rung-store:/data alpine:3.21 \
     rm /data/store.json.corrupt
   docker compose up -d
   ```

   Take a §5 backup archive of the volume BEFORE removing anything, so the
   failed state itself stays recoverable.
4. A store that recovers from an intact backup instead (`store.json.1`..)
   needs no operator action: the server starts on the recovered generation.
   Recovery restores the newest INTACT generation, and everything written
   after that generation is gone — with deep damage that can be more than
   the most recent write (the `.2`/`.3` generations are two and three
   writes behind). Compare the ladder list against your last §5 backup and
   reconcile.

## 7. Rollback

The API is stateful, so an image rollback must not mix newer on-disk state
with an older build. For an image-only problem (the new build is unhealthy
without touching the store format):

```sh
cd deploy
# BEFORE building the new version, preserve the currently-running image:
# `docker compose build` retags rung-api:local with the NEW image, so the
# preservation must happen first or the fallback is lost.
docker tag rung-api:local rung-api:previous

# Build and ship the new version:
docker compose build api && docker compose up -d
```

If the new version is unhealthy, roll back to the preserved tag:

```sh
cd deploy
docker compose down
docker tag rung-api:previous rung-api:local
docker compose up -d
curl -fsS http://127.0.0.1:8787/health
```

If the new version changed the on-disk state (or the rollback fails readyz
against the newer store), the rollback sequence is: stop `api`, snapshot the
current volume (§5 — this preserves the newer state for forensics), restore
the pre-upgrade backup (§6), then start the previous image. Never roll back
the image while leaving the newer state in place.

## 8. Runtime constraints in effect

`docker-compose.yml` enforces, on both services: `restart: unless-stopped`,
read-only root filesystem, all Linux capabilities dropped,
`no-new-privileges`, PID caps (128 API / 64 edge), CPU and memory limits
(1 CPU / 256 MiB API, 0.5 CPU / 128 MiB edge), log rotation (10 MiB × 3).
The edge runs entirely as the unprivileged nginx user (uid 101) — chosen so
the image's root-master → worker privilege drop (which needs capabilities the
cap_drop: ALL policy removes) is never attempted. Changing any of this
requires a runbook update in the same change.

## 9. Prohibitions

- Never publish the dev server on a public interface; exposure decisions
  start from the exposure model in §2 and the API's auth posture
  (`apps/api/src/auth.ts`), never from a bare port mapping.
- Never sign, spend, or fund on mainnet from any environment reached through
  this runbook; the chain side is a deterministic simulator only.
- Never put secrets in `.env.example`, `docker-compose.yml`, or logs.
- Never delete a `store.json.corrupt` file before its contents have been
  inspected (§6); it is the only copy of whatever the live file held.
