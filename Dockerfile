# golang:1.26.12-bookworm
FROM docker.io/library/golang@sha256:3b99e9aac875be108f84977411858dff8155b1ee26f154a4c025139f7b3353ff AS whatsmeow-daemon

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
    -o /out/wabp-lifecycle-broker ./cmd/wabp-lifecycle-broker \
  && CGO_ENABLED=0 go build -trimpath -ldflags='-s -w -buildid=' \
    -o /out/wabp-crew-relay ./cmd/wabp-crew-relay
RUN mkdir -p /out/compatibility \
  && CGO_ENABLED=0 go test -c -trimpath -ldflags='-s -w' -o /out/compatibility/daemon.test ./internal/daemon \
  && (cd internal/third_party/whatsmeow && CGO_ENABLED=0 go test -c -trimpath -ldflags='-s -w' -o /out/compatibility/vendor.test .)

# docker:29.10.2-cli
FROM docker.io/library/docker@sha256:7033d6e9290fd5ef08d3844decb87257ec87670a62865d5be57f8fa10bbb3a08 AS docker-cli

# node:22.24.0-bookworm-slim
FROM docker.io/library/node@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS app

ENV PUPPETEER_SKIP_DOWNLOAD=true \
    WA_BOT_CONTAINER_RUNTIME=docker \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    PUPPETEER_ARGS=--no-sandbox,--disable-setuid-sandbox,--disable-dev-shm-usage

WORKDIR /app

# PostgreSQL 16 client packages come from the append-only PGDG archive. Each
# remote input is content-addressed; both supported production architectures
# are staged so TARGETARCH cannot select unreviewed bytes.
ADD --checksum=sha256:607ffb8bf72ad7c762477de6c8f42d228dc9cac06da619e03f8596c4e5a695f5 https://apt-archive.postgresql.org/pub/repos/apt/pool/main/p/postgresql-common/postgresql-client-common_297.pgdg12+1_all.deb /tmp/wabp-packages/postgresql-client-common.deb
ADD --checksum=sha256:a2262d5fc6c9e0db1c14a4c1c9df4fd6941fc42a3b82c27ac0125ea80f25d1d6 https://apt-archive.postgresql.org/pub/repos/apt/pool/16/p/postgresql-16/libpq5_16.16-1.pgdg12+1_amd64.deb /tmp/wabp-packages/libpq5_amd64.deb
ADD --checksum=sha256:392dffceb180c034786f00426b1f71fdc810c85f4a0aba95f3260364bdf9e2b9 https://apt-archive.postgresql.org/pub/repos/apt/pool/main/p/postgresql-16/postgresql-client-16_16.16-1.pgdg12+1_amd64.deb /tmp/wabp-packages/postgresql-client-16_amd64.deb
ADD --checksum=sha256:6e44ebfd6c3c7ab6b32833045afbb580f8f5d7e7798a92d02742237774f007a2 https://apt-archive.postgresql.org/pub/repos/apt/pool/16/p/postgresql-16/libpq5_16.16-1.pgdg12+1_arm64.deb /tmp/wabp-packages/libpq5_arm64.deb
ADD --checksum=sha256:1eddb833bea6dfc3b24de5ea3b6f777ae638691c06a44dfabe67ded638fff86b https://apt-archive.postgresql.org/pub/repos/apt/pool/main/p/postgresql-16/postgresql-client-16_16.16-1.pgdg12+1_arm64.deb /tmp/wabp-packages/postgresql-client-16_arm64.deb

# Debian dependencies are resolved only from this immutable snapshot. Exact
# top-level versions plus signed snapshot metadata lock every selected .deb and
# every transitive package hash.
RUN set -eux; \
  architecture="$(dpkg --print-architecture)"; \
  case "$architecture" in amd64|arm64) ;; *) echo "Unsupported production architecture: $architecture" >&2; exit 1 ;; esac; \
  printf '%s\n' \
    'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/20261213T000000Z bookworm main' \
    'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/20261213T000000Z bookworm-updates main' \
    'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian-security/20261213T000000Z bookworm-security main' \
    > /etc/apt/sources.list; \
  rm -f /etc/apt/sources.list.d/*; \
  apt-get update; \
  apt-get -y --no-install-recommends --with-new-pkgs --no-remove upgrade; \
  apt-get install -y --no-install-recommends \
    ca-certificates=20250419~deb12u2 \
    chromium=156.0.8078.149-1~deb12u1 \
    dumb-init=1.2.5-2 \
    ffmpeg=7:5.1.9-0+deb12u1 \
    gir1.2-gst-plugins-bad-1.0=1.22.0-4+deb12u8 \
    gir1.2-gst-plugins-base-1.0=1.22.0-3+deb12u7 \
    gstreamer1.0-nice=0.1.21-1 \
    gstreamer1.0-plugins-bad=1.22.0-4+deb12u8 \
    gstreamer1.0-plugins-good=1.22.0-5+deb12u4 \
    gstreamer1.0-pulseaudio=1.22.0-5+deb12u4 \
    gstreamer1.0-tools=1.22.0-2+deb12u1 \
    gstreamer1.0-x=1.22.0-3+deb12u7 \
    pulseaudio=16.1+dfsg1-2+b1 \
    pulseaudio-utils=16.1+dfsg1-2+b1 \
    python3-gi=3.42.2-3+b1 \
    python3-xlib=0.33-2 \
    xvfb=2:21.1.7-3+deb12u13 \
    fonts-liberation=1:1.07.4-11 \
    fonts-noto-color-emoji=2.042-0+deb12u1 \
    libjemalloc2=5.3.0-1 \
    redis-tools=5:7.0.15-1~deb12u10 \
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
COPY ops/native-provider-inventory.json ./ops/native-provider-inventory.json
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
# What a console release may change and the contracts it keeps (docs/operator-console-release.md): both role images
# carry it, so a console image can be checked against the running application image.
COPY ops/release/console-component.json ./ops/release/console-component.json
COPY tests/fixtures/whatsapp-web-compact.html tests/fixtures/whatsapp-web-workspace.tsx tests/fixtures/whatsapp-web-workspace-api.js tests/fixtures/whatsapp-web-runtime.tsx ./tests/fixtures/
COPY tests/wa ./tests/wa
COPY tests/identityAddressTestDouble.ts ./tests/
COPY tests/nativeCapabilityIntegration.test.ts tests/nativeOperationReceipts.test.ts tests/editionReleaseContext.test.ts ./tests/
COPY tests/whatsappWeb*.test.ts tests/operatorConsoleWhatsAppWebSessionService.test.ts tests/whatsappClientFactory.test.ts \
     tests/viewerPlacement.test.ts tests/viewerLanes.test.ts \
     tests/pollVote*.test.ts tests/messageLedger.test.ts tests/stickerPackConformance.test.ts \
     tests/transportFileLoader.test.ts ./tests/
COPY tests/support ./tests/support
COPY tests/fixtures/normalized-message-payloads.json ./tests/fixtures/
COPY src ./src
COPY --chmod=0644 src/platform/integrations/piwigoGalleryCallback/contracts/upload-only-boundary.v1.json ./src/platform/integrations/piwigoGalleryCallback/contracts/upload-only-boundary.v1.json
COPY --from=whatsmeow-daemon /out/wabp-whatsmeow-daemon /usr/local/bin/wabp-whatsmeow-daemon
COPY --from=whatsmeow-daemon /out/wabp-lifecycle-broker /usr/local/bin/wabp-lifecycle-broker
# The host's crew relay (crew failover); installed from the released image, never run inside it.
COPY --from=whatsmeow-daemon /out/wabp-crew-relay /usr/local/bin/wabp-crew-relay
COPY --from=whatsmeow-daemon /out/compatibility/ /usr/local/lib/wabp-compatibility/

RUN node scripts/console-component.cjs contract --root /app \
  && npm run prisma:generate \
  && npm run contracts:verify \
  && npm run plugin-sdk:build \
  && NODE_OPTIONS=--max-old-space-size=1024 npm run operator-console:build \
  && NODE_OPTIONS=--max-old-space-size=1024 npm run member-archive:build \
  && test -f dist/member-archive-client/archive.html

RUN NODE_OPTIONS=--max-old-space-size=3072 ./node_modules/.bin/tsc -p tsconfig.build.json \
  && rm -rf /app/.cache \
  && node --test ops/dependencies/library-routes.test.mjs \
  && node scripts/check-plugin-bundle.mjs --image \
  && test "$(id -u topomare-wabp)" = 62003 \
  && test "$(id -g topomare-wabp)" = 62003 \
  && mkdir -p /app/data/wwebjs_auth /app/data/operator-console-whatsapp-web /app/data/media-storage /app/data/plugin-installations /app/data/plugin-databases /app/logs /app/tmp /app/backups \
  && chown -R topomare-wabp:topomare-wabp /app

ENV NODE_ENV=production

# Ship the same provenance and patch files used to verify the native binaries.
COPY ops/vendor/whatsmeow/ /app/ops/vendor/whatsmeow/

USER topomare-wabp

EXPOSE 3000 3100

ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "scripts/account-runtime-supervisor.mjs"]
