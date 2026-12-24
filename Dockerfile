FROM node:22-bookworm-slim AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build

FROM node:22-bookworm-slim AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV PULT_PATCHER_PYTHON=python3
ENV PULT_TRUST_PROXY=1

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 openjdk-17-jdk-headless ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*

COPY --from=builder --chown=node:node /app/package.json /app/package-lock.json ./
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/.next ./.next
COPY --from=builder --chown=node:node /app/next.config.ts ./next.config.ts
COPY --from=builder --chown=node:node /app/src/panel/app.html ./src/panel/app.html
COPY --from=builder --chown=node:node /app/migrations ./migrations
COPY --from=builder --chown=node:node /app/scripts ./scripts
COPY --from=builder --chown=node:node /app/companion ./companion
COPY --from=builder --chown=node:node /app/sdk ./sdk

RUN python3 sdk/patcher/patcher.py tools \
  && chown -R node:node /app/sdk/patcher/tools

USER node
EXPOSE 3000

CMD ["sh", "-c", "node scripts/migrate.mjs && npm run start -- --hostname 0.0.0.0 --port 3000"]
