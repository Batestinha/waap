CREATE TEMP TABLE "_wa_message_id_rewrites" AS
SELECT
  "id",
  "runtimeBindingId",
  "chatId",
  "waMsgId" AS "oldWaMsgId",
  CASE
    WHEN "waMsgId" ~ '^(true|false)_[^_]+_[^_]+(_.+)?$' THEN "waMsgId"
    WHEN "chatId" LIKE '%@g.us' AND "authorWid" IS NOT NULL AND btrim("authorWid") <> '' THEN
      (CASE WHEN "fromMe" THEN 'true' ELSE 'false' END) || '_' || "chatId" || '_' || "waMsgId" || '_' || "authorWid"
    ELSE
      (CASE WHEN "fromMe" THEN 'true' ELSE 'false' END) || '_' || "chatId" || '_' || "waMsgId"
  END AS "newWaMsgId"
FROM "WaMessage";

UPDATE "WaMessage" AS message
SET "quotedMsgId" = rewrite."newWaMsgId"
FROM "_wa_message_id_rewrites" AS rewrite
WHERE message."runtimeBindingId" = rewrite."runtimeBindingId"
  AND message."chatId" = rewrite."chatId"
  AND message."quotedMsgId" = rewrite."oldWaMsgId"
  AND rewrite."oldWaMsgId" <> rewrite."newWaMsgId";

DELETE FROM "WhatsAppAccountArchiveReceipt" AS receipt
USING "_wa_message_id_rewrites" AS rewrite
WHERE receipt."waMsgId" = rewrite."oldWaMsgId"
  AND receipt."chatId" = rewrite."chatId"
  AND rewrite."oldWaMsgId" <> rewrite."newWaMsgId"
  AND EXISTS (
    SELECT 1
    FROM "WhatsAppAccountArchiveReceipt" AS target
    WHERE target."whatsAppAccountId" = receipt."whatsAppAccountId"
      AND target."waMsgId" = rewrite."newWaMsgId"
      AND target."id" <> receipt."id"
  );

UPDATE "WhatsAppAccountArchiveReceipt" AS receipt
SET "waMsgId" = rewrite."newWaMsgId"
FROM "_wa_message_id_rewrites" AS rewrite
WHERE receipt."waMsgId" = rewrite."oldWaMsgId"
  AND receipt."chatId" = rewrite."chatId"
  AND rewrite."oldWaMsgId" <> rewrite."newWaMsgId";

DELETE FROM "WhatsAppAccountProcessingReceipt" AS receipt
USING "_wa_message_id_rewrites" AS rewrite
WHERE receipt."waMsgId" = rewrite."oldWaMsgId"
  AND receipt."chatId" = rewrite."chatId"
  AND rewrite."oldWaMsgId" <> rewrite."newWaMsgId"
  AND EXISTS (
    SELECT 1
    FROM "WhatsAppAccountProcessingReceipt" AS target
    WHERE target."whatsAppAccountId" = receipt."whatsAppAccountId"
      AND target."waMsgId" = rewrite."newWaMsgId"
      AND target."id" <> receipt."id"
  );

UPDATE "WhatsAppAccountProcessingReceipt" AS receipt
SET "waMsgId" = rewrite."newWaMsgId"
FROM "_wa_message_id_rewrites" AS rewrite
WHERE receipt."waMsgId" = rewrite."oldWaMsgId"
  AND receipt."chatId" = rewrite."chatId"
  AND rewrite."oldWaMsgId" <> rewrite."newWaMsgId";

DELETE FROM "WaMessageSearchDocument" AS document
USING "_wa_message_id_rewrites" AS rewrite,
      "WaMessage" AS target
WHERE document."waMessageId" = rewrite."id"
  AND target."runtimeBindingId" = rewrite."runtimeBindingId"
  AND target."waMsgId" = rewrite."newWaMsgId"
  AND target."id" <> rewrite."id"
  AND EXISTS (
    SELECT 1
    FROM "WaMessageSearchDocument" AS target_document
    WHERE target_document."waMessageId" = target."id"
  );

UPDATE "WaMessageSearchDocument" AS document
SET "waMessageId" = target."id"
FROM "_wa_message_id_rewrites" AS rewrite,
     "WaMessage" AS target
WHERE document."waMessageId" = rewrite."id"
  AND target."runtimeBindingId" = rewrite."runtimeBindingId"
  AND target."waMsgId" = rewrite."newWaMsgId"
  AND target."id" <> rewrite."id";

UPDATE "WaMessageMedia" AS media
SET "waMessageId" = target."id"
FROM "_wa_message_id_rewrites" AS rewrite,
     "WaMessage" AS target
WHERE media."waMessageId" = rewrite."id"
  AND target."runtimeBindingId" = rewrite."runtimeBindingId"
  AND target."waMsgId" = rewrite."newWaMsgId"
  AND target."id" <> rewrite."id";

DELETE FROM "WaMessage" AS message
USING "_wa_message_id_rewrites" AS rewrite,
      "WaMessage" AS target
WHERE message."id" = rewrite."id"
  AND target."runtimeBindingId" = rewrite."runtimeBindingId"
  AND target."waMsgId" = rewrite."newWaMsgId"
  AND target."id" <> rewrite."id";

UPDATE "WaMessage" AS message
SET "waMsgId" = rewrite."newWaMsgId"
FROM "_wa_message_id_rewrites" AS rewrite
WHERE message."id" = rewrite."id"
  AND message."waMsgId" = rewrite."oldWaMsgId"
  AND rewrite."oldWaMsgId" <> rewrite."newWaMsgId";
