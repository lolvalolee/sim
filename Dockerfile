# syntax=docker/dockerfile:1
# Docaa Freight Simulator — Express + better-sqlite3 (SQLite)
FROM node:18-bookworm-slim AS deps
WORKDIR /app
# build-toolchain для нативного better-sqlite3
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 make g++ ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev || npm install --omit=dev

FROM node:18-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
COPY --from=deps /app/node_modules ./node_modules
# runtime-код: сервер, фронт, скрипты (без data/ и .env — они приходят volume/env)
COPY package.json ./
COPY server ./server
COPY public ./public
COPY scripts ./scripts
COPY assets ./assets
# каталог для SQLite (монтируется volume'ом в compose)
RUN mkdir -p /app/data
EXPOSE 3000
CMD ["node", "server/index.js"]
