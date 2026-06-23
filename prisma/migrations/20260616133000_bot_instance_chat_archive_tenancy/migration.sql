-- Add bot-instance tenancy to archived chats and messages.

INSERT INTO "BotInstance" ("id")
VALUES ('docker-local')
ON CONFLICT ("id") DO NOTHING;

ALTER TABLE "WaChat" ADD COLUMN "botInstanceId" TEXT;
ALTER TABLE "WaMessage" ADD COLUMN "botInstanceId" TEXT;
ALTER TABLE "WaMessageSearchDocument" ADD COLUMN "botInstanceId" TEXT;

WITH default_bot AS (
  SELECT COALESCE(
    (SELECT "id" FROM "BotInstance" WHERE "boundWid" IS NOT NULL ORDER BY "createdAt" ASC LIMIT 1),
    (SELECT "id" FROM "BotInstance" ORDER BY "createdAt" ASC LIMIT 1),
    'docker-local'
  ) AS "id"
)
UPDATE "WaChat" AS wc
SET "botInstanceId" = COALESCE(
  (SELECT g."botInstanceId" FROM "GroupRegistry" AS g WHERE g."id" = wc."groupId"),
  (SELECT "id" FROM default_bot)
)
WHERE wc."botInstanceId" IS NULL;

WITH default_bot AS (
  SELECT COALESCE(
    (SELECT "id" FROM "BotInstance" WHERE "boundWid" IS NOT NULL ORDER BY "createdAt" ASC LIMIT 1),
    (SELECT "id" FROM "BotInstance" ORDER BY "createdAt" ASC LIMIT 1),
    'docker-local'
  ) AS "id"
)
UPDATE "WaMessage" AS wm
SET "botInstanceId" = COALESCE(
  (SELECT wc."botInstanceId" FROM "WaChat" AS wc WHERE wc."chatId" = wm."chatId" ORDER BY wc."createdAt" ASC LIMIT 1),
  (SELECT g."botInstanceId" FROM "GroupRegistry" AS g WHERE g."chatId" = wm."chatId" ORDER BY g."createdAt" ASC LIMIT 1),
  (SELECT "id" FROM default_bot)
)
WHERE wm."botInstanceId" IS NULL;

WITH default_bot AS (
  SELECT COALESCE(
    (SELECT "id" FROM "BotInstance" WHERE "boundWid" IS NOT NULL ORDER BY "createdAt" ASC LIMIT 1),
    (SELECT "id" FROM "BotInstance" ORDER BY "createdAt" ASC LIMIT 1),
    'docker-local'
  ) AS "id"
)
UPDATE "WaMessageSearchDocument" AS wmsd
SET "botInstanceId" = COALESCE(
  (SELECT wm."botInstanceId" FROM "WaMessage" AS wm WHERE wm."id" = wmsd."waMessageId"),
  (SELECT wc."botInstanceId" FROM "WaChat" AS wc WHERE wc."chatId" = wmsd."chatId" ORDER BY wc."createdAt" ASC LIMIT 1),
  (SELECT "id" FROM default_bot)
)
WHERE wmsd."botInstanceId" IS NULL;

ALTER TABLE "WaChat" ALTER COLUMN "botInstanceId" SET NOT NULL;
ALTER TABLE "WaMessage" ALTER COLUMN "botInstanceId" SET NOT NULL;
ALTER TABLE "WaMessageSearchDocument" ALTER COLUMN "botInstanceId" SET NOT NULL;

ALTER TABLE "WaMessageSearchDocument" DROP CONSTRAINT IF EXISTS "WaMessageSearchDocument_chatId_fkey";

DROP INDEX IF EXISTS "WaChat_chatId_key";
DROP INDEX IF EXISTS "WaMessage_waMsgId_key";

CREATE UNIQUE INDEX "WaChat_botInstanceId_chatId_key" ON "WaChat"("botInstanceId", "chatId");
CREATE INDEX "WaChat_botInstanceId_context_idx" ON "WaChat"("botInstanceId", "context");
CREATE INDEX "WaChat_botInstanceId_lastMessageAt_idx" ON "WaChat"("botInstanceId", "lastMessageAt");

CREATE UNIQUE INDEX "WaMessage_botInstanceId_waMsgId_key" ON "WaMessage"("botInstanceId", "waMsgId");
CREATE INDEX "WaMessage_botInstanceId_chatId_timestamp_idx" ON "WaMessage"("botInstanceId", "chatId", "timestamp");
CREATE INDEX "WaMessage_botInstanceId_authorWid_timestamp_idx" ON "WaMessage"("botInstanceId", "authorWid", "timestamp");
CREATE INDEX "WaMessage_botInstanceId_processedAt_idx" ON "WaMessage"("botInstanceId", "processedAt");

CREATE INDEX "WaMessageSearchDocument_botInstanceId_chatId_timestamp_idx"
  ON "WaMessageSearchDocument"("botInstanceId", "chatId", "timestamp");
CREATE INDEX "WaMessageSearchDocument_botInstanceId_authorWid_timestamp_idx"
  ON "WaMessageSearchDocument"("botInstanceId", "authorWid", "timestamp");
CREATE INDEX "WaMessageSearchDocument_botInstanceId_messageType_timestamp_idx"
  ON "WaMessageSearchDocument"("botInstanceId", "messageType", "timestamp");
CREATE INDEX "WaMessageSearchDocument_botInstanceId_expiresAt_idx"
  ON "WaMessageSearchDocument"("botInstanceId", "expiresAt");
CREATE INDEX "WaMessageSearchDocument_botInstanceId_storedAt_idx"
  ON "WaMessageSearchDocument"("botInstanceId", "storedAt");
CREATE INDEX "WaMessageSearchDocument_botInstanceId_redactedAt_idx"
  ON "WaMessageSearchDocument"("botInstanceId", "redactedAt");

ALTER TABLE "WaChat" ADD CONSTRAINT "WaChat_botInstanceId_fkey"
  FOREIGN KEY ("botInstanceId") REFERENCES "BotInstance"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "WaMessage" ADD CONSTRAINT "WaMessage_botInstanceId_fkey"
  FOREIGN KEY ("botInstanceId") REFERENCES "BotInstance"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "WaMessageSearchDocument" ADD CONSTRAINT "WaMessageSearchDocument_botInstanceId_chatId_fkey"
  FOREIGN KEY ("botInstanceId", "chatId") REFERENCES "WaChat"("botInstanceId", "chatId") ON DELETE CASCADE ON UPDATE CASCADE;
