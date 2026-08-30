# syntax=docker/dockerfile:1.7

# Release-specific overlay for commit 90d9cf27. The base is the reviewed f876fe4e
# production image; f876fe4e..90d9cf27 changes only the whatsmeow daemon and the
# receipt-backfill Prisma migration copied below. Do not reuse this Dockerfile
# for a release with any TypeScript, frontend, dependency, or other runtime-file
# delta.
FROM golang@sha256:6ef6e30f0ea5c384f6d111cf856e024e3086bbdcb1779da3f3b3fbba0aea53d2 AS whatsmeow-daemon

WORKDIR /src
COPY src/platform/transport/whatsmeow/go.mod src/platform/transport/whatsmeow/go.sum ./
COPY src/platform/transport/whatsmeow/internal/third_party/whatsmeow ./internal/third_party/whatsmeow
RUN go mod download
COPY src/platform/transport/whatsmeow ./
COPY tests/fixtures/normalized-message-payloads.json /tests/fixtures/normalized-message-payloads.json
RUN go test ./... \
  && (cd internal/third_party/whatsmeow && go test .) \
  && CGO_ENABLED=0 go build -o /out/wabp-whatsmeow-daemon ./cmd/wabp-whatsmeow-daemon

FROM ghcr.io/batestinha/wabp@sha256:dc3975a0ae0bef30a819fe9662ad7c2abc8c2de331ee3b5714e61ea9cbe2757d AS app

USER root

COPY --from=whatsmeow-daemon /out/wabp-whatsmeow-daemon /usr/local/bin/wabp-whatsmeow-daemon
COPY prisma/migrations/20260830010000_backfill_whatsmeow_poll_vote_receipts/migration.sql \
  /app/prisma/migrations/20260830010000_backfill_whatsmeow_poll_vote_receipts/migration.sql

RUN test -x /usr/local/bin/wabp-whatsmeow-daemon \
  && test -s /app/prisma/migrations/20260830010000_backfill_whatsmeow_poll_vote_receipts/migration.sql \
  && test "$(id -u node)" = 1000 \
  && test "$(id -g node)" = 1000

USER node
