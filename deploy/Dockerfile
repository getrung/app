# Rung backend API image.
#
# Build from the repository root (the API imports packages/core by relative
# path, so the context must contain both):
#
#   docker build -f deploy/Dockerfile -t rung-api:local .
#
# Security posture:
#   - node:24-alpine base, no build toolchain, zero npm dependencies to
#     install (the backend uses Node built-ins only);
#   - runs as the image's unprivileged `node` user (uid 1000), never root;
#   - read-only root filesystem compatible (no writes outside the store dir);
#   - HEALTHCHECK hits /health on the loopback interface only.
FROM node:24-alpine

ENV NODE_ENV=production
# The API binds 127.0.0.1 inside the container; a reverse proxy shares this
# network namespace (see deploy/docker-compose.yml) or the port is published
# bound to the host loopback only.
ENV RUNG_API_PORT=8787

WORKDIR /app

# Zero-dependency backend: no npm install step exists or is needed. Copy only
# what the server imports, and own it to the runtime user.
COPY --chown=node:node apps/api/package.json apps/api/package.json
COPY --chown=node:node packages/core/package.json packages/core/package.json
COPY --chown=node:node apps/api/src/ apps/api/src/
COPY --chown=node:node packages/core/src/ packages/core/src/

# Reserved for the persistence lane: the store volume is the only writable
# path (the current API is stateless, but the mount must pre-exist so a
# stateful future version starts with the same layout).
RUN mkdir -p /var/lib/rung/store \
  && chown node:node /var/lib/rung/store

USER node

EXPOSE 8787

# /health is the readiness surface; fetch is a Node built-in so no curl/wget
# is needed in the image. The check stays on the container loopback.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.RUNG_API_PORT||'8787')+'/health').then(r=>{process.exit(r.ok?0:1)}).catch(()=>process.exit(1))"

CMD ["node", "--experimental-strip-types", "apps/api/src/server.ts"]
