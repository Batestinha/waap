# golang:1.26.7-bookworm, reviewed 2026-08-20.
FROM docker.io/library/golang@sha256:6ef6e30f0ea5c384f6d111cf856e024e3086bbdcb1779da3f3b3fbba0aea53d2 AS whatsmeow-daemon

WORKDIR /src
ENV GOMAXPROCS=2 GOFLAGS=-p=2 GOTOOLCHAIN=local

COPY src/platform/transport/whatsmeow/go.mod src/platform/transport/whatsmeow/go.sum ./
COPY src/platform/transport/whatsmeow/internal/third_party/whatsmeow ./internal/third_party/whatsmeow
COPY ops/vendor/whatsmeow /vendor-verification
ADD --checksum=sha256:c29d7e2bd37018a7e8fca87cc594b0566fbfd25d568969648207f68b49b945af https://proxy.golang.org/go.mau.fi/whatsmeow/@v/v0.0.0-20261116172437-19d61352436f.zip /vendor-verification/upstream.zip
RUN GOTOOLCHAIN=local go run /vendor-verification/verify.go --provenance /vendor-verification/provenance.json \
    --upstream-zip /vendor-verification/upstream.zip --source /src/internal/third_party/whatsmeow
RUN WABP_VENDOR_TEST_ARCHIVE=/vendor-verification/upstream.zip \
    WABP_VENDOR_TEST_PROVENANCE=/vendor-verification/provenance.json \
    WABP_VENDOR_TEST_SOURCE=/src/internal/third_party/whatsmeow GOTOOLCHAIN=local \
    go test /vendor-verification/verify.go /vendor-verification/verify_test.go
RUN go mod download

COPY src/platform/transport/whatsmeow ./
COPY tests/fixtures/normalized-message-payloads.json /tests/fixtures/normalized-message-payloads.json
RUN go test ./... \
  && (cd internal/third_party/whatsmeow && go test .) \
  && CGO_ENABLED=0 go build -trimpath -ldflags='-s -w -buildid=' \
    -o /out/wabp-whatsmeow-daemon ./cmd/wabp-whatsmeow-daemon \
  && CGO_ENABLED=0 go build -trimpath -ldflags='-s -w -buildid=' \
    -o /out/wabp-lifecycle-broker ./cmd/wabp-lifecycle-broker
RUN mkdir -p /out/compatibility \
  && CGO_ENABLED=0 go test -c -trimpath -ldflags='-s -w' -o /out/compatibility/daemon.test ./internal/daemon \
  && (cd internal/third_party/whatsmeow && CGO_ENABLED=0 go test -c -trimpath -ldflags='-s -w' -o /out/compatibility/vendor.test .)

# docker:29.7.2-cli (Docker CLI 29.7.2, Compose 5.4.0), reviewed 2026-08-20.
FROM docker.io/library/docker@sha256:000bb62ff495f986c9f5578eb67cc2cb98b91138eda81d7762d5371eb8a497fe AS docker-cli

# node:22-bookworm-slim, reviewed 2026-08-20.
FROM docker.io/library/node@sha256:d649c27dae7ba0137b3cef5dd75baa422c08dc3d9e3fc0c23dfb172dc3cc6436 AS app

ENV PUPPETEER_SKIP_DOWNLOAD=true \
    WA_BOT_CONTAINER_RUNTIME=docker \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    PUPPETEER_ARGS=--no-sandbox,--disable-setuid-sandbox,--disable-dev-shm-usage

WORKDIR /app

# PostgreSQL 16 client packages come from the append-only PGDG archive. Each
# remote input is content-addressed; both supported production architectures
# are staged so TARGETARCH cannot select unreviewed bytes.
ADD --checksum=sha256:a4e2461975abffae23688fc95c4fdc97fea4c4c9cc096c2c4a7a4e334dfc3353 https://apt-archive.postgresql.org/pub/repos/apt/pool/main/p/postgresql-common/postgresql-client-common_293.pgdg12+1_all.deb /tmp/wabp-packages/postgresql-client-common.deb
ADD --checksum=sha256:7e944c84fc7b82a170e5192eea61b09effa9bfab5b4299c5ba6979dd8d7bfffe https://apt-archive.postgresql.org/pub/repos/apt/pool/16/p/postgresql-16/libpq5_16.15-1.pgdg12+2_amd64.deb /tmp/wabp-packages/libpq5_amd64.deb
ADD --checksum=sha256:e4c00577ff40b59ccdf115a585a9a4e766539669473d272885325b674731dc53 https://apt-archive.postgresql.org/pub/repos/apt/pool/main/p/postgresql-16/postgresql-client-16_16.15-1.pgdg12+2_amd64.deb /tmp/wabp-packages/postgresql-client-16_amd64.deb
ADD --checksum=sha256:528992096d4148ad6be3944877be7f3eea7fcad192d59ff892bd00f7620ac395 https://apt-archive.postgresql.org/pub/repos/apt/pool/16/p/postgresql-16/libpq5_16.15-1.pgdg12+2_arm64.deb /tmp/wabp-packages/libpq5_arm64.deb
ADD --checksum=sha256:42a82b0a547c94e8b172a482961efa1d64069a9d97efbc80a6dc0bd70337e656 https://apt-archive.postgresql.org/pub/repos/apt/pool/main/p/postgresql-16/postgresql-client-16_16.15-1.pgdg12+2_arm64.deb /tmp/wabp-packages/postgresql-client-16_arm64.deb

# Debian dependencies are resolved only from this immutable snapshot. Exact
# top-level versions plus signed snapshot metadata lock every selected .deb and
# every transitive package hash.
RUN set -eux; \
  architecture="$(dpkg --print-architecture)"; \
  case "$architecture" in amd64|arm64) ;; *) echo "Unsupported production architecture: $architecture" >&2; exit 1 ;; esac; \
  printf '%s\n' \
    'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/20260820T000000Z bookworm main' \
    'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/20260820T000000Z bookworm-updates main' \
    'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian-security/20260820T000000Z bookworm-security main' \
    > /etc/apt/sources.list; \
  rm -f /etc/apt/sources.list.d/*; \
  apt-get update; \
  apt-get install -y --no-install-recommends \
    ca-certificates=20250419~deb12u1 \
    chromium=151.0.7922.137-1~deb12u1 \
    dbus-daemon=1.14.10-1~deb12u1 \
    dumb-init=1.2.5-2 \
    ffmpeg \
    gir1.2-gst-plugins-bad-1.0=1.22.0-4+deb12u7 \
    gir1.2-gst-plugins-base-1.0=1.22.0-3+deb12u6 \
    gstreamer1.0-nice=0.1.21-1 \
    gstreamer1.0-plugins-bad=1.22.0-4+deb12u7 \
    gstreamer1.0-plugins-good=1.22.0-5+deb12u3 \
    gstreamer1.0-pulseaudio=1.22.0-5+deb12u3 \
    gstreamer1.0-tools=1.22.0-2+deb12u1 \
    gstreamer1.0-x=1.22.0-3+deb12u6 \
    pulseaudio=16.1+dfsg1-2+b1 \
    pulseaudio-utils=16.1+dfsg1-2+b1 \
    python3-gi=3.42.2-3+b1 \
    python3-xlib=0.33-2 \
    xvfb=2:21.1.7-3+deb12u13 \
    fonts-liberation=1:1.07.4-11 \
    fonts-noto-color-emoji=2.042-0+deb12u1 \
    libjemalloc2=5.3.0-1 \
    redis-tools=5:7.0.15-1~deb12u9 \
    /tmp/wabp-packages/postgresql-client-common.deb \
    "/tmp/wabp-packages/libpq5_${architecture}.deb" \
    "/tmp/wabp-packages/postgresql-client-16_${architecture}.deb"; \
  rm -rf /var/lib/apt/lists/* /tmp/wabp-packages

COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose

RUN docker --version \
  && docker compose version \
  && pg_dump --version \
  && redis-cli --version

COPY package.json package-lock.json .npmrc ./
COPY vendor ./vendor
COPY patches ./patches
COPY ops/dependencies ./ops/dependencies
COPY packages/plugin-module-loader ./packages/plugin-module-loader
RUN npm ci

RUN groupadd --gid 62003 topomare-wabp \
  && useradd --uid 62003 --gid 62003 --home-dir /app --no-create-home \
    --shell /usr/sbin/nologin topomare-wabp

COPY Dockerfile docker-compose.yml docker-compose.production.yml docker-compose.dev.yml docker-compose.external-infra.yml docker-compose.host-ports.yml docker-compose.workspace-connector.yml docker-compose.topomare-mfa.yml .dockerignore .env.docker.example .env.example tsconfig.json tsconfig.build.json tsconfig.operator-console.json vite.operator-console.config.ts vite.member-archive.config.ts vitest.config.ts README.md AGENTS.md ./
COPY prisma ./prisma
COPY packages ./packages
COPY docs ./docs
COPY language-packs ./language-packs
COPY scripts ./scripts
COPY tests/fixtures/whatsapp-web-compact.html tests/fixtures/whatsapp-web-workspace.tsx tests/fixtures/whatsapp-web-workspace-api.js tests/fixtures/whatsapp-web-runtime.tsx ./tests/fixtures/
COPY tests/wa ./tests/wa
COPY tests/identityAddressTestDouble.ts tests/whatsappAdapter.test.ts ./tests/
COPY tests/whatsappWeb*.test.ts tests/operatorConsoleWhatsAppWebSessionService.test.ts tests/whatsappClientFactory.test.ts \
     tests/pollVote*.test.ts tests/messageLedger.test.ts tests/stickerPackConformance.test.ts \
     tests/transportFileLoader.test.ts tests/transportRawErrorLog.test.ts ./tests/
COPY tests/support ./tests/support
COPY tests/fixtures/normalized-message-payloads.json ./tests/fixtures/
COPY src ./src
COPY --chmod=0644 src/platform/integrations/piwigoGalleryCallback/contracts/upload-only-boundary.v1.json ./src/platform/integrations/piwigoGalleryCallback/contracts/upload-only-boundary.v1.json
COPY --from=whatsmeow-daemon /out/wabp-whatsmeow-daemon /usr/local/bin/wabp-whatsmeow-daemon
COPY --from=whatsmeow-daemon /out/wabp-lifecycle-broker /usr/local/bin/wabp-lifecycle-broker
COPY --from=whatsmeow-daemon /out/compatibility/ /usr/local/lib/wabp-compatibility/

RUN npm run prisma:generate \
  && npm run contracts:verify \
  && npm run plugin-sdk:build \
  && NODE_OPTIONS=--max-old-space-size=1024 npm run operator-console:build \
  && NODE_OPTIONS=--max-old-space-size=1024 npm run member-archive:build \
  && test -f dist/member-archive-client/archive.html

RUN NODE_OPTIONS=--max-old-space-size=3072 ./node_modules/.bin/tsc -p tsconfig.build.json \
  && rm -rf /app/.cache \
  && node scripts/check-plugin-bundle.mjs --image \
  && test "$(id -u topomare-wabp)" = 62003 \
  && test "$(id -g topomare-wabp)" = 62003 \
  && mkdir -p /app/data/wwebjs_auth /app/data/baileys_auth /app/data/operator-console-whatsapp-web /app/data/media-storage /app/data/plugin-installations /app/data/plugin-databases /app/logs /app/tmp /app/backups \
  && chown -R topomare-wabp:topomare-wabp /app

ENV NODE_ENV=production

# Ship the same provenance and patch files used to verify the native binaries.
COPY ops/vendor/whatsmeow/ /app/ops/vendor/whatsmeow/

USER topomare-wabp

EXPOSE 3000 3100

ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "scripts/account-runtime-supervisor.mjs"]
