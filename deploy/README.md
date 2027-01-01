# Rung backend deploy runbook

Operational runbook for the Rung backend API container (`rung-api`). This is
the lane-8 deploy surface: image, compose stack, environment, backup/restore,
and rollback. No secrets are stored in this repository.

## 1. What runs

- `apps/api` — zero-dependency Node 24 HTTP API, JSON only, bound to
  `127.0.0.1` inside its container. Endpoints:
  `/health`, `/ladder/plan`, `/ladder/checkin-plan`, `/discovery/filter`.
- `edge` — an nginx sidecar that SHARES the API's network namespace and
  forwards to the API's loopback. Docker publishes ports at
  network-namespace level and only to a container's network address, so a
  127.0.0.1-bound service cannot be published directly; the edge listener
  (0.0.0.0:8080 inside the shared netns, which has no public interface) is
  what makes the host loopback mapping work at all. The edge is the
  reverse-proxy integration point: mount your own TLS config over
  `/etc/nginx/conf.d` (see `proxy/default.conf` for the baseline).
- The API is stateless today; the `rung-store` volume is mounted at
  `/var/lib/rung/store` so a stateful future version inherits the same
  layout without a migration of the compose file.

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
- the API has no auth yet: it must NOT be exposed publicly as-is.

## 3. Environment

`deploy/.env.example` documents every supported variable; copy it to `.env`.
Never commit `.env`. When authentication or persistence land, credentials are
injected as deployment secrets (docker secrets / orchestrator secrets), not
as entries in `.env` or `.env.example`.

## 4. Health and logs

```sh
docker compose ps                     # STATUS must reach "Up ... (healthy)"
docker inspect --format '{{json .State.Health}}' rung-api-1
docker compose logs -n 200 api
```

The container healthcheck hits `/health` on the container loopback every 30s
(5s timeout, 3 retries, 10s start period). A restarting/unhealthy API is an
incident: check logs first, then rollback (§7).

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

The only durable state is the `rung-store` volume (empty today; the runbook
exists so the procedure is in place before state arrives).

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

After any restore, run a smoke pass: `/health`, one `/ladder/plan`, one
`/ladder/checkin-plan` against a known-good ladder (see `e2e/` for the exact
request/response shapes).

## 7. Rollback

The API is stateless today, so rollback is image-only:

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

If a future version changes on-disk state, the rollback sequence is: stop
`api`, snapshot the current volume (§5 — this preserves the newer state for
forensics), restore the pre-upgrade backup (§6), then start the previous
image. Never roll back the image while leaving the newer state in place.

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

- Never publish the dev server on a public interface; there is no auth.
- Never sign, spend, or fund on mainnet from any environment reached through
  this runbook; the chain side is a deterministic simulator only.
- Never put secrets in `.env.example`, `docker-compose.yml`, or logs.
