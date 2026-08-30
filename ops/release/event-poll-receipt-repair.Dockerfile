# syntax=docker/dockerfile:1.7

# Release-specific operational overlay for the receipt-ordered historical event
# repair. The base is the deployed poll-reconstruction image; this layer adds
# only the reviewed repair tool, its npm entry point, and its focused test.
FROM ghcr.io/batestinha/wabp@sha256:64ef87ccb3611fd31d35223290be0efe0b331bf67e9b63e4db89232ebb19c4de AS app

USER root

COPY package.json /app/package.json
COPY README.md /app/README.md
COPY docs/event-poll-receipt-historical-repair.md /app/docs/event-poll-receipt-historical-repair.md
COPY src/tools/repairEventPollReceiptHistory.ts /app/src/tools/repairEventPollReceiptHistory.ts
COPY tests/eventPollReceiptRepair.test.ts /app/tests/eventPollReceiptRepair.test.ts

RUN grep -F 'events:repair-poll-receipts' /app/package.json >/dev/null \
  && npx vitest run tests/eventPollReceiptRepair.test.ts --maxWorkers=1 --minWorkers=1 \
  && test "$(id -u node)" = 1000 \
  && test "$(id -g node)" = 1000

USER node
