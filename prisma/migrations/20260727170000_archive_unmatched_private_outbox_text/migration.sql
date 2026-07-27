-- Older private-chat sends could reach WhatsApp and the durable outbox without
-- producing a decoded self-message observation. Recover those retained text
-- payloads once, while leaving any real archived WhatsApp observation as the
-- authoritative record.
CREATE TEMP TABLE "_ArchivePrivateOutboxBackfill" ON COMMIT DROP AS
SELECT
  outbox."id" AS "outboxId",
  outbox."runtimeBindingId",
  outbox."chatId",
  account."wid" AS "authorWid",
  outbox."sentAt" AS "timestamp",
  outbox."payloadJson",
  outbox."payloadJson" ->> 'text' AS "bodyText",
  outbox."payloadJson" ->> 'quotedMessageId' AS "quotedMessageId"
FROM "OutboxMessage" outbox
JOIN "RuntimeBinding" binding
  ON binding."id" = outbox."runtimeBindingId"
JOIN "WhatsAppAccount" account
  ON account."id" = binding."whatsAppAccountId"
WHERE outbox."status" = 'SENT'
  AND outbox."sentAt" IS NOT NULL
  AND outbox."chatId" NOT LIKE '%@g.us'
  AND btrim(COALESCE(account."wid", '')) <> ''
  AND outbox."payloadJson" ->> 'kind' = 'text'
  AND btrim(COALESCE(outbox."payloadJson" ->> 'text', '')) <> ''
  AND NOT EXISTS (
    SELECT 1
    FROM "WaMessage" message
    JOIN "WaMessageSearchDocument" document
      ON document."waMessageId" = message."id"
    WHERE message."runtimeBindingId" = outbox."runtimeBindingId"
      AND message."chatId" = outbox."chatId"
      AND message."fromMe" = true
      AND abs(extract(epoch FROM (message."timestamp" - outbox."sentAt"))) <= 30
      AND document."bodyText" = outbox."payloadJson" ->> 'text'
  );

INSERT INTO "WaChat" (
  "id",
  "runtimeBindingId",
  "chatId",
  "context",
  "groupId",
  "displayName",
  "firstSeenAt",
  "lastMessageAt",
  "createdAt",
  "updatedAt"
)
SELECT
  'archive-outbox-chat-' || md5(backfill."runtimeBindingId" || ':' || backfill."chatId"),
  backfill."runtimeBindingId",
  backfill."chatId",
  'PRIVATE',
  NULL,
  NULL,
  min(backfill."timestamp"),
  max(backfill."timestamp"),
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM "_ArchivePrivateOutboxBackfill" backfill
GROUP BY backfill."runtimeBindingId", backfill."chatId"
ON CONFLICT ("runtimeBindingId", "chatId") DO UPDATE
SET "firstSeenAt" = LEAST("WaChat"."firstSeenAt", EXCLUDED."firstSeenAt"),
    "lastMessageAt" = GREATEST(
      COALESCE("WaChat"."lastMessageAt", EXCLUDED."lastMessageAt"),
      EXCLUDED."lastMessageAt"
    ),
    "updatedAt" = CURRENT_TIMESTAMP;

INSERT INTO "WaMessage" (
  "id",
  "runtimeBindingId",
  "waMsgId",
  "chatId",
  "authorWid",
  "fromMe",
  "timestamp",
  "messageType",
  "payloadJson",
  "bodyHash",
  "hasMedia",
  "pollId",
  "processedAt"
)
SELECT
  'archive-outbox-message-' || backfill."outboxId",
  backfill."runtimeBindingId",
  'archive-outbox:' || backfill."outboxId",
  backfill."chatId",
  backfill."authorWid",
  true,
  backfill."timestamp",
  'chat',
  backfill."payloadJson",
  NULL,
  false,
  NULL,
  NULL
FROM "_ArchivePrivateOutboxBackfill" backfill
ON CONFLICT ("runtimeBindingId", "waMsgId") DO NOTHING;

INSERT INTO "WaMessageSearchDocument" (
  "id",
  "waMessageId",
  "runtimeBindingId",
  "chatId",
  "authorWid",
  "fromMe",
  "timestamp",
  "messageType",
  "bodyText",
  "bodyLength",
  "language",
  "expiresAt",
  "storedAt",
  "redactedAt"
)
SELECT
  'archive-outbox-search-' || backfill."outboxId",
  message."id",
  backfill."runtimeBindingId",
  backfill."chatId",
  backfill."authorWid",
  true,
  backfill."timestamp",
  'chat',
  backfill."bodyText",
  char_length(backfill."bodyText"),
  NULL,
  NULL,
  CURRENT_TIMESTAMP,
  NULL
FROM "_ArchivePrivateOutboxBackfill" backfill
JOIN "WaMessage" message
  ON message."runtimeBindingId" = backfill."runtimeBindingId"
 AND message."waMsgId" = 'archive-outbox:' || backfill."outboxId"
ON CONFLICT ("waMessageId") DO NOTHING;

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
  'archive-outbox-reply-' || backfill."outboxId",
  message."id",
  backfill."quotedMessageId",
  NULL,
  NULL,
  NULL,
  NULL
FROM "_ArchivePrivateOutboxBackfill" backfill
JOIN "WaMessage" message
  ON message."runtimeBindingId" = backfill."runtimeBindingId"
 AND message."waMsgId" = 'archive-outbox:' || backfill."outboxId"
WHERE btrim(COALESCE(backfill."quotedMessageId", '')) <> ''
ON CONFLICT ("waMessageId") DO NOTHING;
