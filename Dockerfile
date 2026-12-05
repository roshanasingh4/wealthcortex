# syntax=docker/dockerfile:1
# WealthCortex production image: one container that serves the API and the built web app on one origin.
#   docker build -t wealthcortex:local .
# See docs/deploy.md. The image holds no secrets and no data; everything is passed in at run time.
ARG NODE_VERSION=24

# ---- 1. build the web app -------------------------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS web
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/package.json
COPY web/package.json web/package.json
RUN npm ci --no-audit --no-fund
COPY web web
RUN npm run build -w web

# ---- 2. production dependencies of the server only --------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/package.json
COPY web/package.json web/package.json
RUN npm ci --omit=dev --workspace=server --include-workspace-root=false --no-audit --no-fund \
 && mkdir -p server/node_modules \
 && npm cache clean --force

# ---- 3. the image that runs -----------------------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim
LABEL org.opencontainers.image.title="WealthCortex" \
      org.opencontainers.image.description="Portfolio and wealth management platform: API and web app" \
      org.opencontainers.image.licenses="PolyForm-Shield-1.0.0"
ENV NODE_ENV=production \
    PORT=4000 \
    HOST=0.0.0.0 \
    WEB_DIST=/app/web/dist
WORKDIR /app/server
COPY --from=deps --chown=root:root /app/node_modules /app/node_modules
COPY --from=deps --chown=root:root /app/server/node_modules ./node_modules
COPY --chown=root:root server/package.json ./package.json
COPY --chown=root:root server/migrations ./migrations
COPY --chown=root:root server/src ./src
COPY --from=web --chown=root:root /app/web/dist /app/web/dist
# The code is owned by root and read-only to the process, which runs as the unprivileged "node" user (uid 1000).
USER node
EXPOSE 4000
# Liveness only. Readiness (database reachable, migrations applied) is GET /api/ready.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 4000) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# node is started directly (no npm, no shell) so that SIGTERM reaches it and requests in flight are finished.
CMD ["node", "src/server.js"]
