# syntax=docker/dockerfile:1

# Node 24.22+ fixes native addon cleanup hooks during garbage collection.
ARG NODE_IMAGE=node:24.22.3-slim

FROM ${NODE_IMAGE} AS client-deps
WORKDIR /app/client
COPY client/package*.json ./
RUN npm ci

FROM ${NODE_IMAGE} AS client-build
WORKDIR /app
COPY --from=client-deps /app/client/node_modules ./client/node_modules
COPY VERSION ./VERSION
COPY client ./client
RUN npm test --prefix client \
  && npm run build --prefix client

FROM ${NODE_IMAGE} AS server-deps
WORKDIR /app/server
COPY server/package*.json ./
# better-sqlite3 v13 bundles N-API binaries; avoid npm's implicit node-gyp rebuild.
RUN npm ci --omit=dev --ignore-scripts \
  && npm cache clean --force

FROM server-deps AS server-test
COPY server ./
RUN npm test

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
  HOST=0.0.0.0 \
  DATA_DIR=/app/data \
  SESSION_COOKIE_SECURE=true \
  PORT=3000
WORKDIR /app
RUN groupadd --gid 10001 nodeapp \
  && useradd --uid 10001 --gid nodeapp --home-dir /app --no-create-home --shell /usr/sbin/nologin nodeapp \
  && mkdir -p /app/data \
  && chown nodeapp:nodeapp /app/data
COPY --from=server-test /app/server/node_modules ./server/node_modules
COPY server ./server
COPY --from=client-build /app/client/dist ./client/dist
USER nodeapp
EXPOSE 3000
CMD ["node", "server/index.js"]
