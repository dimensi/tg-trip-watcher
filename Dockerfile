FROM node:24-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS dependencies
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --no-audit

FROM dependencies AS builder
COPY src ./src
COPY assets/reports ./assets/reports
RUN npm run build && npm prune --omit=dev --no-audit

FROM node:24-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
WORKDIR /app
ARG TRIP_BUILD_REVISION
ENV NODE_ENV=production
ENV TRIP_BUILD_REVISION=$TRIP_BUILD_REVISION
COPY package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/assets/reports ./assets/reports
COPY assets/mini-app ./assets/mini-app
RUN install -d -m 0700 -o node -g node /app/data /tmp/tg-trip-watcher
USER node
VOLUME ["/app/data"]
HEALTHCHECK --interval=30s --timeout=5s --retries=3 --start-period=20s CMD ["node", "dist/ops/healthcheck.js"]
CMD ["sh", "-c", "umask 077 && rm -f /tmp/tg-trip-watcher/ops.sock && exec node dist/index.js"]
