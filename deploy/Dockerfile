# Rung backend API image.
#
# Build from the repository root (the API imports packages/* by relative
# path, so the context must contain the API and every package it pulls in):
#
#   docker build -f deploy/Dockerfile -t rung-api:local .
#
# Security posture:
#   - node:24-alpine base, no build toolchain, zero npm dependencies to
#     install (the backend uses Node built-ins only);
#   - runs as the image's unprivileged `node` user (uid 1000), never root;
#   - read-only root filesystem compatible: the ONLY writable path is the
#     store volume /var/lib/rung/store (ladders persist there);
#   - HEALTHCHECK hits /health on the loopback interface only.
FROM node:24-alpine

ENV NODE_ENV=production
# The API binds 127.0.0.1 inside the container; a reverse proxy shares this
# network namespace (see deploy/docker-compose.yml) or the port is published
# bound to the host loopback only.
ENV RUNG_API_PORT=8787
# Ladders persist in the store volume. Without this directory the server
# REFUSES to start in a non-test process (fail closed: it will not serve
# ladders from memory it loses on restart). See deploy/.env.example for the
# full contract, including RUNG_STORE_BACKEND=memory for ephemeral runs.
ENV RUNG_STORE_DIR=/var/lib/rung/store

WORKDIR /app

# Zero-dependency backend: no npm install step exists or is needed. Copy the
# server and EVERY package its source graph imports (relative imports reach
# into packages/), and own them to the runtime user:
#   - packages/core    ladder math + validation
#   - packages/store   durable file store (apps/api/src/store.ts)
#   - packages/auth    hashed API-key primitives
#   - packages/notify  outbox + delivery channels
#   - packages/jobs    scheduler + durable job store
#   - packages/ops     logging/audit/health helpers
#   - packages/chain   read-only chain status adapter
#   - packages/mldsa   ML-DSA check-in signature authorization
# core and store are imported by the server itself; the rest are imported by
# the integration wiring that lands with the server (copies are harmless
# until then and keep one image layout for the merged state).
COPY --chown=node:node apps/api/package.json apps/api/package.json
COPY --chown=node:node apps/api/src/ apps/api/src/
COPY --chown=node:node packages/core/package.json packages/core/package.json
COPY --chown=node:node packages/core/src/ packages/core/src/
COPY --chown=node:node packages/store/package.json packages/store/package.json
COPY --chown=node:node packages/store/src/ packages/store/src/
COPY --chown=node:node packages/auth/package.json packages/auth/package.json
COPY --chown=node:node packages/auth/src/ packages/auth/src/
COPY --chown=node:node packages/notify/package.json packages/notify/package.json
COPY --chown=node:node packages/notify/src/ packages/notify/src/
COPY --chown=node:node packages/jobs/package.json packages/jobs/package.json
COPY --chown=node:node packages/jobs/src/ packages/jobs/src/
COPY --chown=node:node packages/ops/package.json packages/ops/package.json
COPY --chown=node:node packages/ops/src/ packages/ops/src/
COPY --chown=node:node packages/chain/package.json packages/chain/package.json
COPY --chown=node:node packages/chain/src/ packages/chain/src/
COPY --chown=node:node packages/mldsa/package.json packages/mldsa/package.json
COPY --chown=node:node packages/mldsa/src/ packages/mldsa/src/

# The store volume is the only writable path. Pre-creating it owned by the
# runtime user means a fresh named volume (docker compose) inherits the
# right ownership on first use instead of root-owning it.
RUN mkdir -p /var/lib/rung/store \
  && chown node:node /var/lib/rung/store

USER node

EXPOSE 8787

# /health is the readiness surface; fetch is a Node built-in so no curl/wget
# is needed in the image. The check stays on the container loopback.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.RUNG_API_PORT||'8787')+'/health').then(r=>{process.exit(r.ok?0:1)}).catch(()=>process.exit(1))"

CMD ["node", "--experimental-strip-types", "apps/api/src/server.ts"]
