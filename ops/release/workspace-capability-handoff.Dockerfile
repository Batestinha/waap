# syntax=docker/dockerfile:1.7

# Release-specific overlay for the Workspace Connector capability-handoff
# release. The base is the deployed receipt-reconstruction image. It already
# contains the reviewed whatsmeow receipt-order binary and append-only receipt
# migration; this overlay copies every remaining repository delta from the
# f876fe4e TypeScript image through this release and rebuilds all generated and
# compiled application output. No dependency or OS-package input changed.
FROM ghcr.io/batestinha/wabp@sha256:64ef87ccb3611fd31d35223290be0efe0b331bf67e9b63e4db89232ebb19c4de AS app

USER root

COPY README.md /app/README.md
COPY package.json /app/package.json
COPY docs/event-poll-receipt-historical-repair.md /app/docs/event-poll-receipt-historical-repair.md
COPY packages/workspace-connector-contracts/README.md /app/packages/workspace-connector-contracts/README.md
COPY packages/workspace-connector-contracts/package.json /app/packages/workspace-connector-contracts/package.json
COPY packages/workspace-connector-contracts/src/index.ts /app/packages/workspace-connector-contracts/src/index.ts
COPY prisma/migrations/20260830010000_backfill_whatsmeow_poll_vote_receipts/migration.sql \
  /app/prisma/migrations/20260830010000_backfill_whatsmeow_poll_vote_receipts/migration.sql
COPY src/platform/transport/whatsmeow/internal/daemon/poll_store.go \
  /app/src/platform/transport/whatsmeow/internal/daemon/poll_store.go
COPY src/platform/transport/whatsmeow/internal/daemon/poll_store_test.go \
  /app/src/platform/transport/whatsmeow/internal/daemon/poll_store_test.go
COPY src/plugins/official-catalog/index.json /app/src/plugins/official-catalog/index.json
COPY src/plugins/official-catalog/workspace-connector/wa-plugin.json \
  /app/src/plugins/official-catalog/workspace-connector/wa-plugin.json
COPY src/plugins/official/workspace-connector/cancellations.ts \
  /app/src/plugins/official/workspace-connector/cancellations.ts
COPY src/plugins/official/workspace-connector/commands.ts \
  /app/src/plugins/official/workspace-connector/commands.ts
COPY src/plugins/official/workspace-connector/hooks.ts \
  /app/src/plugins/official/workspace-connector/hooks.ts
COPY src/plugins/official/workspace-connector/manifest.ts \
  /app/src/plugins/official/workspace-connector/manifest.ts
COPY src/plugins/official/workspace-connector/mediaSessions.ts \
  /app/src/plugins/official/workspace-connector/mediaSessions.ts
COPY src/tools/repairEventPollReceiptHistory.ts /app/src/tools/repairEventPollReceiptHistory.ts
COPY tests/chatArchivePollReceiptMigration.test.ts /app/tests/chatArchivePollReceiptMigration.test.ts
COPY tests/eventPollReceiptRepair.test.ts /app/tests/eventPollReceiptRepair.test.ts
COPY tests/workspaceConnectorContractV2.test.ts /app/tests/workspaceConnectorContractV2.test.ts
COPY tests/workspaceConnectorSessions.test.ts /app/tests/workspaceConnectorSessions.test.ts

RUN npm run prisma:generate \
  && NODE_OPTIONS=--max-old-space-size=1536 npm run build \
  && npm --prefix packages/workspace-connector-contracts run build \
  && grep -F 'events:repair-poll-receipts' /app/package.json >/dev/null \
  && test -x /usr/local/bin/wabp-whatsmeow-daemon \
  && test -s /app/prisma/migrations/20260830010000_backfill_whatsmeow_poll_vote_receipts/migration.sql \
  && test "$(id -u node)" = 1000 \
  && test "$(id -g node)" = 1000

USER node
