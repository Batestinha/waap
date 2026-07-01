-- Split the durable WhatsApp account identity from individual linked-device sessions.

CREATE TYPE "WhatsAppSessionRole" AS ENUM ('ACTIVE_ROUTED', 'ARCHIVE_ONLY', 'STANDBY', 'DISABLED');
CREATE TYPE "WhatsAppAccountRouteKind" AS ENUM ('DEFAULT', 'CHAT', 'COMMAND_PREFIX');

CREATE TABLE "WhatsAppAccount" (
  "id" TEXT NOT NULL,
  "displayName" TEXT,
  "wid" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "WhatsAppAccount_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "WhatsAppSession"
  ADD COLUMN "whatsAppAccountId" TEXT,
  ADD COLUMN "role" "WhatsAppSessionRole" NOT NULL DEFAULT 'ACTIVE_ROUTED';

INSERT INTO "WhatsAppAccount" ("id", "displayName", "wid", "createdAt", "updatedAt")
SELECT
  'wa-account-' || md5("wid"),
  COALESCE("displayName", "wid"),
  "wid",
  MIN("createdAt"),
  MAX("updatedAt")
FROM "WhatsAppSession"
WHERE "wid" IS NOT NULL
GROUP BY "wid", COALESCE("displayName", "wid");

UPDATE "WhatsAppSession" AS session
SET "whatsAppAccountId" = account."id"
FROM "WhatsAppAccount" AS account
WHERE session."wid" = account."wid";

ALTER TABLE "WhatsAppSession"
  DROP CONSTRAINT IF EXISTS "WhatsAppSession_wid_key";

CREATE TABLE "WhatsAppAccountRoute" (
  "id" TEXT NOT NULL,
  "whatsAppAccountId" TEXT NOT NULL,
  "kind" "WhatsAppAccountRouteKind" NOT NULL,
  "matchValue" TEXT NOT NULL DEFAULT '',
  "botProfileId" TEXT NOT NULL,
  "scopeId" TEXT,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "priority" INTEGER NOT NULL DEFAULT 100,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "WhatsAppAccountRoute_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "WhatsAppAccountArchiveReceipt" (
  "id" TEXT NOT NULL,
  "whatsAppAccountId" TEXT NOT NULL,
  "waMsgId" TEXT NOT NULL,
  "chatId" TEXT NOT NULL,
  "firstRuntimeBindingId" TEXT,
  "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "WhatsAppAccountArchiveReceipt_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "WhatsAppAccountProcessingReceipt" (
  "id" TEXT NOT NULL,
  "whatsAppAccountId" TEXT NOT NULL,
  "waMsgId" TEXT NOT NULL,
  "chatId" TEXT NOT NULL,
  "routedBotProfileId" TEXT NOT NULL,
  "firstRuntimeBindingId" TEXT,
  "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "WhatsAppAccountProcessingReceipt_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "WhatsAppAccount_wid_key" ON "WhatsAppAccount"("wid");
CREATE INDEX "WhatsAppAccount_updatedAt_idx" ON "WhatsAppAccount"("updatedAt");
CREATE INDEX "WhatsAppSession_whatsAppAccountId_idx" ON "WhatsAppSession"("whatsAppAccountId");
CREATE INDEX "WhatsAppSession_wid_idx" ON "WhatsAppSession"("wid");

CREATE UNIQUE INDEX "WhatsAppAccountRoute_whatsAppAccountId_kind_matchValue_key"
  ON "WhatsAppAccountRoute"("whatsAppAccountId", "kind", "matchValue");
CREATE INDEX "WhatsAppAccountRoute_whatsAppAccountId_enabled_priority_idx"
  ON "WhatsAppAccountRoute"("whatsAppAccountId", "enabled", "priority");
CREATE INDEX "WhatsAppAccountRoute_botProfileId_idx" ON "WhatsAppAccountRoute"("botProfileId");
CREATE INDEX "WhatsAppAccountRoute_scopeId_idx" ON "WhatsAppAccountRoute"("scopeId");

CREATE UNIQUE INDEX "WhatsAppAccountArchiveReceipt_whatsAppAccountId_waMsgId_key"
  ON "WhatsAppAccountArchiveReceipt"("whatsAppAccountId", "waMsgId");
CREATE INDEX "WhatsAppAccountArchiveReceipt_whatsAppAccountId_chatId_firstSeenAt_idx"
  ON "WhatsAppAccountArchiveReceipt"("whatsAppAccountId", "chatId", "firstSeenAt");
CREATE INDEX "WhatsAppAccountArchiveReceipt_firstRuntimeBindingId_idx"
  ON "WhatsAppAccountArchiveReceipt"("firstRuntimeBindingId");

CREATE UNIQUE INDEX "WhatsAppAccountProcessingReceipt_whatsAppAccountId_waMsgId_key"
  ON "WhatsAppAccountProcessingReceipt"("whatsAppAccountId", "waMsgId");
CREATE INDEX "WhatsAppAccountProcessingReceipt_whatsAppAccountId_chatId_firstSeenAt_idx"
  ON "WhatsAppAccountProcessingReceipt"("whatsAppAccountId", "chatId", "firstSeenAt");
CREATE INDEX "WhatsAppAccountProcessingReceipt_routedBotProfileId_idx"
  ON "WhatsAppAccountProcessingReceipt"("routedBotProfileId");
CREATE INDEX "WhatsAppAccountProcessingReceipt_firstRuntimeBindingId_idx"
  ON "WhatsAppAccountProcessingReceipt"("firstRuntimeBindingId");

ALTER TABLE "WhatsAppSession"
  ADD CONSTRAINT "WhatsAppSession_whatsAppAccountId_fkey"
  FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "WhatsAppAccountRoute"
  ADD CONSTRAINT "WhatsAppAccountRoute_whatsAppAccountId_fkey"
  FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WhatsAppAccountRoute"
  ADD CONSTRAINT "WhatsAppAccountRoute_botProfileId_fkey"
  FOREIGN KEY ("botProfileId") REFERENCES "BotProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WhatsAppAccountRoute"
  ADD CONSTRAINT "WhatsAppAccountRoute_scopeId_fkey"
  FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "WhatsAppAccountArchiveReceipt"
  ADD CONSTRAINT "WhatsAppAccountArchiveReceipt_whatsAppAccountId_fkey"
  FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WhatsAppAccountArchiveReceipt"
  ADD CONSTRAINT "WhatsAppAccountArchiveReceipt_firstRuntimeBindingId_fkey"
  FOREIGN KEY ("firstRuntimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "WhatsAppAccountProcessingReceipt"
  ADD CONSTRAINT "WhatsAppAccountProcessingReceipt_whatsAppAccountId_fkey"
  FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WhatsAppAccountProcessingReceipt"
  ADD CONSTRAINT "WhatsAppAccountProcessingReceipt_routedBotProfileId_fkey"
  FOREIGN KEY ("routedBotProfileId") REFERENCES "BotProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WhatsAppAccountProcessingReceipt"
  ADD CONSTRAINT "WhatsAppAccountProcessingReceipt_firstRuntimeBindingId_fkey"
  FOREIGN KEY ("firstRuntimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE SET NULL ON UPDATE CASCADE;
