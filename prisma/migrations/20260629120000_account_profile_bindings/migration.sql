-- Split reusable bot profiles from runnable account/profile bindings.
--
-- Existing deployments used BotProfile as both the reusable profile and the
-- concrete runnable instance. Preserve those rows by creating one binding per
-- current BotProfile, using the current BotProfile.id as the initial binding id.

CREATE TABLE "BotAccountProfileBinding" (
  "id" TEXT NOT NULL,
  "botAccountId" TEXT NOT NULL,
  "botProfileId" TEXT NOT NULL,
  "displayName" TEXT,
  "envFile" TEXT,
  "appPort" INTEGER,
  "appBaseUrl" TEXT,
  "localAuthPath" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "firstReadyAt" TIMESTAMP(3),
  "lastReadyAt" TIMESTAMP(3),

  CONSTRAINT "BotAccountProfileBinding_pkey" PRIMARY KEY ("id")
);

INSERT INTO "BotAccountProfileBinding" (
  "id",
  "botAccountId",
  "botProfileId",
  "displayName",
  "createdAt",
  "firstReadyAt",
  "lastReadyAt"
)
SELECT
  "id",
  "botAccountId",
  "id",
  "displayName",
  "createdAt",
  "firstSeenAt",
  "lastReadyAt"
FROM "BotProfile";

CREATE UNIQUE INDEX "BotAccountProfileBinding_envFile_key" ON "BotAccountProfileBinding"("envFile");
CREATE INDEX "BotAccountProfileBinding_botAccountId_idx" ON "BotAccountProfileBinding"("botAccountId");
CREATE INDEX "BotAccountProfileBinding_botProfileId_idx" ON "BotAccountProfileBinding"("botProfileId");
CREATE INDEX "BotAccountProfileBinding_updatedAt_idx" ON "BotAccountProfileBinding"("updatedAt");

ALTER TABLE "BotAccountProfileBinding" ADD CONSTRAINT "BotAccountProfileBinding_botAccountId_fkey"
  FOREIGN KEY ("botAccountId") REFERENCES "BotAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "BotAccountProfileBinding" ADD CONSTRAINT "BotAccountProfileBinding_botProfileId_fkey"
  FOREIGN KEY ("botProfileId") REFERENCES "BotProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Runtime-owned rows now belong to a binding instead of the reusable profile.
ALTER TABLE "GroupRegistry" DROP CONSTRAINT IF EXISTS "GroupRegistry_botProfileId_fkey";
ALTER TABLE "IdentityAccessRecord" DROP CONSTRAINT IF EXISTS "IdentityAccessRecord_botProfileId_fkey";
ALTER TABLE "PluginQuotaUsage" DROP CONSTRAINT IF EXISTS "PluginQuotaUsage_botProfileId_fkey";
ALTER TABLE "WaMessageMedia" DROP CONSTRAINT IF EXISTS "WaMessageMedia_botProfileId_fkey";
ALTER TABLE "WaMessageSearchDocument" DROP CONSTRAINT IF EXISTS "WaMessageSearchDocument_botProfileId_chatId_fkey";
ALTER TABLE "WaMessage" DROP CONSTRAINT IF EXISTS "WaMessage_botProfileId_fkey";
ALTER TABLE "WaChat" DROP CONSTRAINT IF EXISTS "WaChat_botProfileId_fkey";

DROP INDEX IF EXISTS "GroupRegistry_botProfileId_chatId_key";
DROP INDEX IF EXISTS "GroupRegistry_botProfileId_idx";
DROP INDEX IF EXISTS "GroupRegistry_botProfileId_enrollmentStatus_idx";
DROP INDEX IF EXISTS "GroupRegistry_botProfileId_managementMode_idx";
DROP INDEX IF EXISTS "GroupRegistry_botProfileId_participantsSyncedAt_idx";

DROP INDEX IF EXISTS "IdentityAccessRecord_botProfileId_idx";
DROP INDEX IF EXISTS "IdentityAccessRecord_botProfileId_identityId_plane_active_idx";
DROP INDEX IF EXISTS "IdentityAccessRecord_botProfileId_scopeId_plane_active_idx";
DROP INDEX IF EXISTS "IdentityAccessRecord_botProfileId_groupId_plane_active_idx";
DROP INDEX IF EXISTS "IdentityAccessRecord_botProfileId_sourceKind_active_idx";

DROP INDEX IF EXISTS "PluginQuotaUsage_botProfileId_pluginId_identityId_scopeKey_provider_periodKind_periodKey_key";
DROP INDEX IF EXISTS "PluginQuotaUsage_botProfileId_identityId_periodKind_periodKey_idx";
DROP INDEX IF EXISTS "PluginQuotaUsage_botProfileId_scopeId_periodKind_periodKey_idx";
DROP INDEX IF EXISTS "PluginQuotaUsage_botProfileId_pluginId_provider_periodKind_periodKey_idx";

DROP INDEX IF EXISTS "WaMessage_botProfileId_waMsgId_key";
DROP INDEX IF EXISTS "WaMessage_botProfileId_chatId_timestamp_idx";
DROP INDEX IF EXISTS "WaMessage_botProfileId_authorWid_timestamp_idx";
DROP INDEX IF EXISTS "WaMessage_botProfileId_processedAt_idx";

DROP INDEX IF EXISTS "WaMessageMedia_botProfileId_expiresAt_idx";
DROP INDEX IF EXISTS "WaMessageMedia_botProfileId_storedAt_idx";
DROP INDEX IF EXISTS "WaMessageMedia_botProfileId_redactedAt_idx";

DROP INDEX IF EXISTS "WaChat_botProfileId_chatId_key";
DROP INDEX IF EXISTS "WaChat_botProfileId_context_idx";
DROP INDEX IF EXISTS "WaChat_botProfileId_lastMessageAt_idx";

DROP INDEX IF EXISTS "WaMessageSearchDocument_botProfileId_chatId_timestamp_idx";
DROP INDEX IF EXISTS "WaMessageSearchDocument_botProfileId_authorWid_timestamp_idx";
DROP INDEX IF EXISTS "WaMessageSearchDocument_botProfileId_messageType_timestamp_idx";
DROP INDEX IF EXISTS "WaMessageSearchDocument_botProfileId_expiresAt_idx";
DROP INDEX IF EXISTS "WaMessageSearchDocument_botProfileId_storedAt_idx";
DROP INDEX IF EXISTS "WaMessageSearchDocument_botProfileId_redactedAt_idx";

ALTER TABLE "GroupRegistry" RENAME COLUMN "botProfileId" TO "botBindingId";
ALTER TABLE "IdentityAccessRecord" RENAME COLUMN "botProfileId" TO "botBindingId";
ALTER TABLE "PluginQuotaUsage" RENAME COLUMN "botProfileId" TO "botBindingId";
ALTER TABLE "WaMessage" RENAME COLUMN "botProfileId" TO "botBindingId";
ALTER TABLE "WaMessageMedia" RENAME COLUMN "botProfileId" TO "botBindingId";
ALTER TABLE "WaChat" RENAME COLUMN "botProfileId" TO "botBindingId";
ALTER TABLE "WaMessageSearchDocument" RENAME COLUMN "botProfileId" TO "botBindingId";

CREATE UNIQUE INDEX "GroupRegistry_botBindingId_chatId_key" ON "GroupRegistry"("botBindingId", "chatId");
CREATE INDEX "GroupRegistry_botBindingId_idx" ON "GroupRegistry"("botBindingId");
CREATE INDEX "GroupRegistry_botBindingId_enrollmentStatus_idx" ON "GroupRegistry"("botBindingId", "enrollmentStatus");
CREATE INDEX "GroupRegistry_botBindingId_managementMode_idx" ON "GroupRegistry"("botBindingId", "managementMode");
CREATE INDEX "GroupRegistry_botBindingId_participantsSyncedAt_idx" ON "GroupRegistry"("botBindingId", "participantsSyncedAt");

CREATE INDEX "IdentityAccessRecord_botBindingId_idx" ON "IdentityAccessRecord"("botBindingId");
CREATE INDEX "IdentityAccessRecord_botBindingId_identityId_plane_active_idx" ON "IdentityAccessRecord"("botBindingId", "identityId", "plane", "active");
CREATE INDEX "IdentityAccessRecord_botBindingId_scopeId_plane_active_idx" ON "IdentityAccessRecord"("botBindingId", "scopeId", "plane", "active");
CREATE INDEX "IdentityAccessRecord_botBindingId_groupId_plane_active_idx" ON "IdentityAccessRecord"("botBindingId", "groupId", "plane", "active");
CREATE INDEX "IdentityAccessRecord_botBindingId_sourceKind_active_idx" ON "IdentityAccessRecord"("botBindingId", "sourceKind", "active");

CREATE UNIQUE INDEX "PluginQuotaUsage_botBindingId_pluginId_identityId_scopeKey_provider_periodKind_periodKey_key"
  ON "PluginQuotaUsage"("botBindingId", "pluginId", "identityId", "scopeKey", "provider", "periodKind", "periodKey");
CREATE INDEX "PluginQuotaUsage_botBindingId_identityId_periodKind_periodKey_idx"
  ON "PluginQuotaUsage"("botBindingId", "identityId", "periodKind", "periodKey");
CREATE INDEX "PluginQuotaUsage_botBindingId_scopeId_periodKind_periodKey_idx"
  ON "PluginQuotaUsage"("botBindingId", "scopeId", "periodKind", "periodKey");
CREATE INDEX "PluginQuotaUsage_botBindingId_pluginId_provider_periodKind_periodKey_idx"
  ON "PluginQuotaUsage"("botBindingId", "pluginId", "provider", "periodKind", "periodKey");

CREATE UNIQUE INDEX "WaMessage_botBindingId_waMsgId_key" ON "WaMessage"("botBindingId", "waMsgId");
CREATE INDEX "WaMessage_botBindingId_chatId_timestamp_idx" ON "WaMessage"("botBindingId", "chatId", "timestamp");
CREATE INDEX "WaMessage_botBindingId_authorWid_timestamp_idx" ON "WaMessage"("botBindingId", "authorWid", "timestamp");
CREATE INDEX "WaMessage_botBindingId_processedAt_idx" ON "WaMessage"("botBindingId", "processedAt");

CREATE INDEX "WaMessageMedia_botBindingId_expiresAt_idx" ON "WaMessageMedia"("botBindingId", "expiresAt");
CREATE INDEX "WaMessageMedia_botBindingId_storedAt_idx" ON "WaMessageMedia"("botBindingId", "storedAt");
CREATE INDEX "WaMessageMedia_botBindingId_redactedAt_idx" ON "WaMessageMedia"("botBindingId", "redactedAt");

CREATE UNIQUE INDEX "WaChat_botBindingId_chatId_key" ON "WaChat"("botBindingId", "chatId");
CREATE INDEX "WaChat_botBindingId_context_idx" ON "WaChat"("botBindingId", "context");
CREATE INDEX "WaChat_botBindingId_lastMessageAt_idx" ON "WaChat"("botBindingId", "lastMessageAt");

CREATE INDEX "WaMessageSearchDocument_botBindingId_chatId_timestamp_idx"
  ON "WaMessageSearchDocument"("botBindingId", "chatId", "timestamp");
CREATE INDEX "WaMessageSearchDocument_botBindingId_authorWid_timestamp_idx"
  ON "WaMessageSearchDocument"("botBindingId", "authorWid", "timestamp");
CREATE INDEX "WaMessageSearchDocument_botBindingId_messageType_timestamp_idx"
  ON "WaMessageSearchDocument"("botBindingId", "messageType", "timestamp");
CREATE INDEX "WaMessageSearchDocument_botBindingId_expiresAt_idx"
  ON "WaMessageSearchDocument"("botBindingId", "expiresAt");
CREATE INDEX "WaMessageSearchDocument_botBindingId_storedAt_idx"
  ON "WaMessageSearchDocument"("botBindingId", "storedAt");
CREATE INDEX "WaMessageSearchDocument_botBindingId_redactedAt_idx"
  ON "WaMessageSearchDocument"("botBindingId", "redactedAt");

ALTER TABLE "GroupRegistry" ADD CONSTRAINT "GroupRegistry_botBindingId_fkey"
  FOREIGN KEY ("botBindingId") REFERENCES "BotAccountProfileBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "IdentityAccessRecord" ADD CONSTRAINT "IdentityAccessRecord_botBindingId_fkey"
  FOREIGN KEY ("botBindingId") REFERENCES "BotAccountProfileBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "PluginQuotaUsage" ADD CONSTRAINT "PluginQuotaUsage_botBindingId_fkey"
  FOREIGN KEY ("botBindingId") REFERENCES "BotAccountProfileBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "WaMessage" ADD CONSTRAINT "WaMessage_botBindingId_fkey"
  FOREIGN KEY ("botBindingId") REFERENCES "BotAccountProfileBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "WaMessageMedia" ADD CONSTRAINT "WaMessageMedia_botBindingId_fkey"
  FOREIGN KEY ("botBindingId") REFERENCES "BotAccountProfileBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "WaChat" ADD CONSTRAINT "WaChat_botBindingId_fkey"
  FOREIGN KEY ("botBindingId") REFERENCES "BotAccountProfileBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "WaMessageSearchDocument" ADD CONSTRAINT "WaMessageSearchDocument_botBindingId_chatId_fkey"
  FOREIGN KEY ("botBindingId", "chatId") REFERENCES "WaChat"("botBindingId", "chatId") ON DELETE CASCADE ON UPDATE CASCADE;

-- Runtime flow, rate-limit, and outbox rows previously had no concrete runtime
-- tenancy. Backfill them to the associated scope's profile binding when possible,
-- or to the first binding otherwise.
ALTER TABLE "FlowSession" ADD COLUMN "botBindingId" TEXT;

UPDATE "FlowSession" AS fs
SET "botBindingId" = COALESCE(
  (
    SELECT b."id"
    FROM "Scope" AS s
    JOIN "BotAccountProfileBinding" AS b ON b."botProfileId" = s."botProfileId"
    WHERE s."id" = fs."scopeId"
    ORDER BY b."createdAt" ASC
    LIMIT 1
  ),
  (SELECT "id" FROM "BotAccountProfileBinding" ORDER BY "createdAt" ASC LIMIT 1)
)
WHERE fs."botBindingId" IS NULL;

ALTER TABLE "FlowSession" ALTER COLUMN "botBindingId" SET NOT NULL;
CREATE INDEX "FlowSession_botBindingId_chatId_identityId_status_idx" ON "FlowSession"("botBindingId", "chatId", "identityId", "status");
DROP INDEX IF EXISTS "FlowSession_chatId_identityId_status_idx";
ALTER TABLE "FlowSession" ADD CONSTRAINT "FlowSession_botBindingId_fkey"
  FOREIGN KEY ("botBindingId") REFERENCES "BotAccountProfileBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ActionRateLimit" ADD COLUMN "botBindingId" TEXT;
UPDATE "ActionRateLimit"
SET "botBindingId" = (SELECT "id" FROM "BotAccountProfileBinding" ORDER BY "createdAt" ASC LIMIT 1)
WHERE "botBindingId" IS NULL;
ALTER TABLE "ActionRateLimit" ALTER COLUMN "botBindingId" SET NOT NULL;
DROP INDEX IF EXISTS "ActionRateLimit_actorWid_action_scopeKey_key";
DROP INDEX IF EXISTS "ActionRateLimit_actorWid_action_createdAt_idx";
CREATE UNIQUE INDEX "ActionRateLimit_botBindingId_actorWid_action_scopeKey_key"
  ON "ActionRateLimit"("botBindingId", "actorWid", "action", "scopeKey");
CREATE INDEX "ActionRateLimit_botBindingId_actorWid_action_createdAt_idx"
  ON "ActionRateLimit"("botBindingId", "actorWid", "action", "createdAt");

ALTER TABLE "OutboxMessage" ADD COLUMN "botBindingId" TEXT;
UPDATE "OutboxMessage"
SET "botBindingId" = (SELECT "id" FROM "BotAccountProfileBinding" ORDER BY "createdAt" ASC LIMIT 1)
WHERE "botBindingId" IS NULL;
ALTER TABLE "OutboxMessage" ALTER COLUMN "botBindingId" SET NOT NULL;
CREATE INDEX "OutboxMessage_botBindingId_status_createdAt_idx"
  ON "OutboxMessage"("botBindingId", "status", "createdAt");

-- BotProfile is now reusable behavior/config; account ownership is expressed
-- through BotAccountProfileBinding rows.
ALTER TABLE "BotProfile" DROP CONSTRAINT IF EXISTS "BotProfile_botAccountId_fkey";
DROP INDEX IF EXISTS "BotProfile_botAccountId_idx";
ALTER TABLE "BotProfile" DROP COLUMN "botAccountId";
