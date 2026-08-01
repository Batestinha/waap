FROM golang:1.26-bookworm AS whatsmeow-daemon

WORKDIR /src

COPY src/platform/transport/whatsmeow/go.mod src/platform/transport/whatsmeow/go.sum ./
COPY src/platform/transport/whatsmeow/internal/third_party/whatsmeow ./internal/third_party/whatsmeow
RUN go mod download

COPY src/platform/transport/whatsmeow ./
COPY tests/fixtures/normalized-message-payloads.json /tests/fixtures/normalized-message-payloads.json
RUN go test ./... \
  && (cd internal/third_party/whatsmeow && go test .) \
  && CGO_ENABLED=0 go build -o /out/wabp-whatsmeow-daemon ./cmd/wabp-whatsmeow-daemon

FROM node:22-bookworm-slim AS app

ENV PUPPETEER_SKIP_DOWNLOAD=true \
    WA_BOT_CONTAINER_RUNTIME=docker \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    PUPPETEER_ARGS=--no-sandbox,--disable-setuid-sandbox,--disable-dev-shm-usage

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    gnupg \
  && install -d -m 0755 /etc/apt/keyrings \
  && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc | gpg --dearmor -o /etc/apt/keyrings/postgresql.gpg \
  && echo "deb [signed-by=/etc/apt/keyrings/postgresql.gpg] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
  && curl -fsSL https://download.docker.com/linux/debian/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/debian bookworm stable" > /etc/apt/sources.list.d/docker.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends \
    chromium \
    dumb-init \
    docker-ce-cli \
    docker-compose-plugin \
    fonts-liberation \
    fonts-noto-color-emoji \
    postgresql-client-16 \
    redis-tools \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json .npmrc ./
COPY vendor ./vendor
RUN npm ci

COPY Dockerfile docker-compose.yml docker-compose.dev.yml docker-compose.external-infra.yml docker-compose.host-ports.yml .dockerignore .env.docker.example tsconfig.json tsconfig.operator-console.json vite.operator-console.config.ts vitest.config.ts README.md AGENTS.md ./
COPY prisma ./prisma
COPY docs ./docs
COPY language-packs ./language-packs
COPY scripts ./scripts
COPY src ./src
COPY tests ./tests
COPY --from=whatsmeow-daemon /out/wabp-whatsmeow-daemon /usr/local/bin/wabp-whatsmeow-daemon

RUN npm run prisma:generate \
  && npm run build \
  && mkdir -p /app/data/wwebjs_auth /app/data/baileys_auth /app/data/operator-console-whatsapp-web /app/data/media-storage /app/data/plugin-installations /app/data/plugin-databases /app/logs /app/tmp /app/backups \
  && chown -R node:node /app

ENV NODE_ENV=production

USER node

EXPOSE 3000 3100

ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "--expose-gc", "dist/src/runtime/accountRuntime/main.js"]
