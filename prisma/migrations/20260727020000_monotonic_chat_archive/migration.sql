-- Recover retained outbound text payloads that were previously represented
-- only by an empty self-message echo. Restrict the conversion to an
-- unambiguous one-to-one match within 30 seconds; uncertain rows are left for
-- transport history replay.
CREATE TEMP TABLE "_ArchiveOutboundTextBackfill" ON COMMIT DROP AS
WITH candidates AS (
  SELECT
    outbox."id" AS "outboxId",
    message."id" AS "waMessageId",
    outbox."payloadJson" ->> 'text' AS "bodyText",
    outbox."payloadJson" AS "payloadJson",
    outbox."payloadJson" ->> 'quotedMessageId' AS "quotedMessageId",
    count(*) OVER (PARTITION BY outbox."id") AS "outboxCandidateCount",
    count(*) OVER (PARTITION BY message."id") AS "messageCandidateCount"
  FROM "OutboxMessage" outbox
  JOIN "WaMessage" message
    ON message."runtimeBindingId" = outbox."runtimeBindingId"
   AND message."chatId" = outbox."chatId"
   AND message."fromMe" = true
   AND message."hasMedia" = false
   AND abs(extract(epoch FROM (message."timestamp" - outbox."sentAt"))) <= 30
  JOIN "WaMessageSearchDocument" document
    ON document."waMessageId" = message."id"
   AND btrim(document."bodyText") = ''
  WHERE outbox."status" = 'SENT'
    AND outbox."sentAt" IS NOT NULL
    AND outbox."payloadJson" ->> 'kind' = 'text'
    AND btrim(COALESCE(outbox."payloadJson" ->> 'text', '')) <> ''
)
SELECT "outboxId", "waMessageId", "bodyText", "payloadJson", "quotedMessageId"
FROM candidates
WHERE "outboxCandidateCount" = 1
  AND "messageCandidateCount" = 1;

UPDATE "WaMessage" message
SET "messageType" = 'chat',
    "payloadJson" = backfill."payloadJson"
FROM "_ArchiveOutboundTextBackfill" backfill
WHERE message."id" = backfill."waMessageId";

UPDATE "WaMessageSearchDocument" document
SET "messageType" = 'chat',
    "bodyText" = backfill."bodyText",
    "bodyLength" = char_length(backfill."bodyText"),
    "storedAt" = CURRENT_TIMESTAMP
FROM "_ArchiveOutboundTextBackfill" backfill
WHERE document."waMessageId" = backfill."waMessageId";

INSERT INTO "WaMessageReply" (
  "id",
  "waMessageId",
  "targetWaMsgId",
  "targetAuthorWid",
  "targetMessageType",
  "targetBodyText",
  "targetHasMedia"
)
SELECT
  'archive-outbox-reply-' || backfill."waMessageId",
  backfill."waMessageId",
  backfill."quotedMessageId",
  NULL,
  NULL,
  NULL,
  NULL
FROM "_ArchiveOutboundTextBackfill" backfill
WHERE btrim(COALESCE(backfill."quotedMessageId", '')) <> ''
ON CONFLICT ("waMessageId") DO UPDATE
SET "targetWaMsgId" = EXCLUDED."targetWaMsgId";

-- Archive rows are now the idempotency boundary. A later observation of the
-- same WhatsApp message may enrich an incomplete earlier observation.
DROP TABLE "WhatsAppAccountArchiveReceipt";
