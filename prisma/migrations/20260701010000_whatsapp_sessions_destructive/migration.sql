-- CreateEnum
CREATE TYPE "WhatsAppSessionState" AS ENUM ('STARTING', 'QR_WAITING', 'PAIRING_CODE_WAITING', 'READY', 'UNLINKING', 'UNLINKED', 'DISCONNECTED', 'FAILED');

-- DropForeignKey
ALTER TABLE "BotAccountProfileBinding" DROP CONSTRAINT "BotAccountProfileBinding_botAccountId_fkey";

-- DropForeignKey
ALTER TABLE "BotAccountProfileBinding" DROP CONSTRAINT "BotAccountProfileBinding_botProfileId_fkey";

-- DropForeignKey
ALTER TABLE "WhatsAppLinkSession" DROP CONSTRAINT "WhatsAppLinkSession_botAccountId_fkey";

-- DropForeignKey
ALTER TABLE "GroupRegistry" DROP CONSTRAINT "GroupRegistry_botBindingId_fkey";

-- DropForeignKey
ALTER TABLE "IdentityAccessRecord" DROP CONSTRAINT "IdentityAccessRecord_botBindingId_fkey";

-- DropForeignKey
ALTER TABLE "PluginQuotaUsage" DROP CONSTRAINT "PluginQuotaUsage_botBindingId_fkey";

-- DropForeignKey
ALTER TABLE "FlowSession" DROP CONSTRAINT "FlowSession_botBindingId_fkey";

-- DropForeignKey
ALTER TABLE "WaMessage" DROP CONSTRAINT "WaMessage_botBindingId_fkey";

-- DropForeignKey
ALTER TABLE "WaMessageMedia" DROP CONSTRAINT "WaMessageMedia_botBindingId_fkey";

-- DropForeignKey
ALTER TABLE "WaChat" DROP CONSTRAINT "WaChat_botBindingId_fkey";

-- DropForeignKey
ALTER TABLE "WaMessageSearchDocument" DROP CONSTRAINT "WaMessageSearchDocument_botBindingId_chatId_fkey";

-- DropIndex
DROP INDEX IF EXISTS "GroupRegistry_botBindingId_idx";

-- DropIndex
DROP INDEX IF EXISTS "GroupRegistry_botBindingId_enrollmentStatus_idx";

-- DropIndex
DROP INDEX IF EXISTS "GroupRegistry_botBindingId_managementMode_idx";

-- DropIndex
DROP INDEX IF EXISTS "GroupRegistry_botBindingId_chatId_key";

-- DropIndex
DROP INDEX IF EXISTS "IdentityAccessRecord_botBindingId_idx";

-- DropIndex
DROP INDEX IF EXISTS "IdentityAccessRecord_botBindingId_identityId_plane_active_idx";

-- DropIndex
DROP INDEX IF EXISTS "IdentityAccessRecord_botBindingId_scopeId_plane_active_idx";

-- DropIndex
DROP INDEX IF EXISTS "IdentityAccessRecord_botBindingId_groupId_plane_active_idx";

-- DropIndex
DROP INDEX IF EXISTS "IdentityAccessRecord_botBindingId_sourceKind_active_idx";

-- DropIndex
DROP INDEX IF EXISTS "PluginQuotaUsage_botBindingId_identityId_periodKind_periodK_idx";

-- DropIndex
DROP INDEX IF EXISTS "PluginQuotaUsage_botBindingId_scopeId_periodKind_periodKey_idx";

-- DropIndex
DROP INDEX IF EXISTS "PluginQuotaUsage_botBindingId_pluginId_provider_periodKind__idx";

-- DropIndex
DROP INDEX IF EXISTS "PluginQuotaUsage_botBindingId_pluginId_identityId_scopeKey__key";

-- DropIndex
DROP INDEX IF EXISTS "FlowSession_botBindingId_chatId_identityId_status_idx";

-- DropIndex
DROP INDEX IF EXISTS "WaMessage_botBindingId_chatId_timestamp_idx";

-- DropIndex
DROP INDEX IF EXISTS "WaMessage_botBindingId_authorWid_timestamp_idx";

-- DropIndex
DROP INDEX IF EXISTS "WaMessage_botBindingId_processedAt_idx";

-- DropIndex
DROP INDEX IF EXISTS "WaMessage_botBindingId_waMsgId_key";

-- DropIndex
DROP INDEX IF EXISTS "WaMessageMedia_botBindingId_expiresAt_idx";

-- DropIndex
DROP INDEX IF EXISTS "WaMessageMedia_botBindingId_storedAt_idx";

-- DropIndex
DROP INDEX IF EXISTS "WaMessageMedia_botBindingId_redactedAt_idx";

-- DropIndex
DROP INDEX IF EXISTS "WaChat_botBindingId_context_idx";

-- DropIndex
DROP INDEX IF EXISTS "WaChat_botBindingId_lastMessageAt_idx";

-- DropIndex
DROP INDEX IF EXISTS "WaChat_botBindingId_chatId_key";

-- DropIndex
DROP INDEX IF EXISTS "WaMessageSearchDocument_botBindingId_chatId_timestamp_idx";

-- DropIndex
DROP INDEX IF EXISTS "WaMessageSearchDocument_botBindingId_authorWid_timestamp_idx";

-- DropIndex
DROP INDEX IF EXISTS "WaMessageSearchDocument_botBindingId_messageType_timestamp_idx";

-- DropIndex
DROP INDEX IF EXISTS "WaMessageSearchDocument_botBindingId_expiresAt_idx";

-- DropIndex
DROP INDEX IF EXISTS "WaMessageSearchDocument_botBindingId_storedAt_idx";

-- DropIndex
DROP INDEX IF EXISTS "WaMessageSearchDocument_botBindingId_redactedAt_idx";

-- DropIndex
DROP INDEX IF EXISTS "ActionRateLimit_botBindingId_actorWid_action_createdAt_idx";

-- DropIndex
DROP INDEX IF EXISTS "ActionRateLimit_botBindingId_actorWid_action_scopeKey_key";

-- DropIndex
DROP INDEX IF EXISTS "OutboxMessage_botBindingId_status_createdAt_idx";

-- Destructive account-to-session cutover.
-- Rows scoped by the old botBindingId cannot be safely mapped without keeping the removed account model.
TRUNCATE TABLE
  "GroupRegistry",
  "IdentityAccessRecord",
  "PluginQuotaUsage",
  "FlowSession",
  "WaMessageSearchDocument",
  "WaMessageMedia",
  "WaMessage",
  "WaChat",
  "ActionRateLimit",
  "OutboxMessage"
CASCADE;

-- AlterTable
ALTER TABLE "GroupRegistry" DROP COLUMN "botBindingId",
ADD COLUMN     "runtimeBindingId" TEXT NOT NULL;

-- AlterTable
ALTER TABLE "IdentityAccessRecord" DROP COLUMN "botBindingId",
ADD COLUMN     "runtimeBindingId" TEXT NOT NULL;

-- AlterTable
ALTER TABLE "PluginQuotaUsage" DROP COLUMN "botBindingId",
ADD COLUMN     "runtimeBindingId" TEXT NOT NULL;

-- AlterTable
ALTER TABLE "FlowSession" DROP COLUMN "botBindingId",
ADD COLUMN     "runtimeBindingId" TEXT NOT NULL;

-- AlterTable
ALTER TABLE "WaMessage" DROP COLUMN "botBindingId",
ADD COLUMN     "runtimeBindingId" TEXT NOT NULL;

-- AlterTable
ALTER TABLE "WaMessageMedia" DROP COLUMN "botBindingId",
ADD COLUMN     "runtimeBindingId" TEXT NOT NULL;

-- AlterTable
ALTER TABLE "WaChat" DROP COLUMN "botBindingId",
ADD COLUMN     "runtimeBindingId" TEXT NOT NULL;

-- AlterTable
ALTER TABLE "WaMessageSearchDocument" DROP COLUMN "botBindingId",
ADD COLUMN     "runtimeBindingId" TEXT NOT NULL;

-- AlterTable
ALTER TABLE "ActionRateLimit" DROP COLUMN "botBindingId",
ADD COLUMN     "runtimeBindingId" TEXT NOT NULL;

-- AlterTable
ALTER TABLE "OutboxMessage" DROP COLUMN "botBindingId",
ADD COLUMN     "runtimeBindingId" TEXT NOT NULL;

-- DropTable
DROP TABLE "BotAccount";

-- DropTable
DROP TABLE "BotAccountProfileBinding";

-- DropTable
DROP TABLE "WhatsAppLinkSession";

-- DropEnum
DROP TYPE "WhatsAppLinkSessionStatus";

-- CreateTable
CREATE TABLE "WhatsAppSession" (
    "id" TEXT NOT NULL,
    "displayName" TEXT,
    "wid" TEXT,
    "authStrategy" TEXT NOT NULL DEFAULT 'local',
    "localAuthPath" TEXT NOT NULL,
    "state" "WhatsAppSessionState" NOT NULL DEFAULT 'STARTING',
    "qrCodeJson" JSONB,
    "pairingCodeJson" JSONB,
    "lastQrAt" TIMESTAMP(3),
    "readyAt" TIMESTAMP(3),
    "disconnectedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "logs" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WhatsAppSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RuntimeBinding" (
    "id" TEXT NOT NULL,
    "whatsAppSessionId" TEXT NOT NULL,
    "botProfileId" TEXT NOT NULL,
    "displayName" TEXT,
    "envFile" TEXT,
    "appPort" INTEGER,
    "appBaseUrl" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "firstReadyAt" TIMESTAMP(3),
    "lastReadyAt" TIMESTAMP(3),

    CONSTRAINT "RuntimeBinding_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "WhatsAppSession_wid_key" ON "WhatsAppSession"("wid");

-- CreateIndex
CREATE INDEX "WhatsAppSession_state_idx" ON "WhatsAppSession"("state");

-- CreateIndex
CREATE INDEX "WhatsAppSession_updatedAt_idx" ON "WhatsAppSession"("updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "RuntimeBinding_envFile_key" ON "RuntimeBinding"("envFile");

-- CreateIndex
CREATE INDEX "RuntimeBinding_whatsAppSessionId_idx" ON "RuntimeBinding"("whatsAppSessionId");

-- CreateIndex
CREATE INDEX "RuntimeBinding_botProfileId_idx" ON "RuntimeBinding"("botProfileId");

-- CreateIndex
CREATE INDEX "RuntimeBinding_updatedAt_idx" ON "RuntimeBinding"("updatedAt");

-- CreateIndex
CREATE INDEX "GroupRegistry_runtimeBindingId_idx" ON "GroupRegistry"("runtimeBindingId");

-- CreateIndex
CREATE INDEX "GroupRegistry_runtimeBindingId_enrollmentStatus_idx" ON "GroupRegistry"("runtimeBindingId", "enrollmentStatus");

-- CreateIndex
CREATE INDEX "GroupRegistry_runtimeBindingId_managementMode_idx" ON "GroupRegistry"("runtimeBindingId", "managementMode");

-- CreateIndex
CREATE UNIQUE INDEX "GroupRegistry_runtimeBindingId_chatId_key" ON "GroupRegistry"("runtimeBindingId", "chatId");

-- CreateIndex
CREATE INDEX "IdentityAccessRecord_runtimeBindingId_idx" ON "IdentityAccessRecord"("runtimeBindingId");

-- CreateIndex
CREATE INDEX "IdentityAccessRecord_runtimeBindingId_identityId_plane_acti_idx" ON "IdentityAccessRecord"("runtimeBindingId", "identityId", "plane", "active");

-- CreateIndex
CREATE INDEX "IdentityAccessRecord_runtimeBindingId_scopeId_plane_active_idx" ON "IdentityAccessRecord"("runtimeBindingId", "scopeId", "plane", "active");

-- CreateIndex
CREATE INDEX "IdentityAccessRecord_runtimeBindingId_groupId_plane_active_idx" ON "IdentityAccessRecord"("runtimeBindingId", "groupId", "plane", "active");

-- CreateIndex
CREATE INDEX "IdentityAccessRecord_runtimeBindingId_sourceKind_active_idx" ON "IdentityAccessRecord"("runtimeBindingId", "sourceKind", "active");

-- CreateIndex
CREATE INDEX "PluginQuotaUsage_runtimeBindingId_identityId_periodKind_per_idx" ON "PluginQuotaUsage"("runtimeBindingId", "identityId", "periodKind", "periodKey");

-- CreateIndex
CREATE INDEX "PluginQuotaUsage_runtimeBindingId_scopeId_periodKind_period_idx" ON "PluginQuotaUsage"("runtimeBindingId", "scopeId", "periodKind", "periodKey");

-- CreateIndex
CREATE INDEX "PluginQuotaUsage_runtimeBindingId_pluginId_provider_periodK_idx" ON "PluginQuotaUsage"("runtimeBindingId", "pluginId", "provider", "periodKind", "periodKey");

-- CreateIndex
CREATE UNIQUE INDEX "PluginQuotaUsage_runtimeBindingId_pluginId_identityId_scope_key" ON "PluginQuotaUsage"("runtimeBindingId", "pluginId", "identityId", "scopeKey", "provider", "periodKind", "periodKey");

-- CreateIndex
CREATE INDEX "FlowSession_runtimeBindingId_chatId_identityId_status_idx" ON "FlowSession"("runtimeBindingId", "chatId", "identityId", "status");

-- CreateIndex
CREATE INDEX "WaMessage_runtimeBindingId_chatId_timestamp_idx" ON "WaMessage"("runtimeBindingId", "chatId", "timestamp");

-- CreateIndex
CREATE INDEX "WaMessage_runtimeBindingId_authorWid_timestamp_idx" ON "WaMessage"("runtimeBindingId", "authorWid", "timestamp");

-- CreateIndex
CREATE INDEX "WaMessage_runtimeBindingId_processedAt_idx" ON "WaMessage"("runtimeBindingId", "processedAt");

-- CreateIndex
CREATE UNIQUE INDEX "WaMessage_runtimeBindingId_waMsgId_key" ON "WaMessage"("runtimeBindingId", "waMsgId");

-- CreateIndex
CREATE INDEX "WaMessageMedia_runtimeBindingId_expiresAt_idx" ON "WaMessageMedia"("runtimeBindingId", "expiresAt");

-- CreateIndex
CREATE INDEX "WaMessageMedia_runtimeBindingId_storedAt_idx" ON "WaMessageMedia"("runtimeBindingId", "storedAt");

-- CreateIndex
CREATE INDEX "WaMessageMedia_runtimeBindingId_redactedAt_idx" ON "WaMessageMedia"("runtimeBindingId", "redactedAt");

-- CreateIndex
CREATE INDEX "WaChat_runtimeBindingId_context_idx" ON "WaChat"("runtimeBindingId", "context");

-- CreateIndex
CREATE INDEX "WaChat_runtimeBindingId_lastMessageAt_idx" ON "WaChat"("runtimeBindingId", "lastMessageAt");

-- CreateIndex
CREATE UNIQUE INDEX "WaChat_runtimeBindingId_chatId_key" ON "WaChat"("runtimeBindingId", "chatId");

-- CreateIndex
CREATE INDEX "WaMessageSearchDocument_runtimeBindingId_chatId_timestamp_idx" ON "WaMessageSearchDocument"("runtimeBindingId", "chatId", "timestamp");

-- CreateIndex
CREATE INDEX "WaMessageSearchDocument_runtimeBindingId_authorWid_timestam_idx" ON "WaMessageSearchDocument"("runtimeBindingId", "authorWid", "timestamp");

-- CreateIndex
CREATE INDEX "WaMessageSearchDocument_runtimeBindingId_messageType_timest_idx" ON "WaMessageSearchDocument"("runtimeBindingId", "messageType", "timestamp");

-- CreateIndex
CREATE INDEX "WaMessageSearchDocument_runtimeBindingId_expiresAt_idx" ON "WaMessageSearchDocument"("runtimeBindingId", "expiresAt");

-- CreateIndex
CREATE INDEX "WaMessageSearchDocument_runtimeBindingId_storedAt_idx" ON "WaMessageSearchDocument"("runtimeBindingId", "storedAt");

-- CreateIndex
CREATE INDEX "WaMessageSearchDocument_runtimeBindingId_redactedAt_idx" ON "WaMessageSearchDocument"("runtimeBindingId", "redactedAt");

-- CreateIndex
CREATE INDEX "ActionRateLimit_runtimeBindingId_actorWid_action_createdAt_idx" ON "ActionRateLimit"("runtimeBindingId", "actorWid", "action", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ActionRateLimit_runtimeBindingId_actorWid_action_scopeKey_key" ON "ActionRateLimit"("runtimeBindingId", "actorWid", "action", "scopeKey");

-- CreateIndex
CREATE INDEX "OutboxMessage_runtimeBindingId_status_createdAt_idx" ON "OutboxMessage"("runtimeBindingId", "status", "createdAt");

-- AddForeignKey
ALTER TABLE "RuntimeBinding" ADD CONSTRAINT "RuntimeBinding_whatsAppSessionId_fkey" FOREIGN KEY ("whatsAppSessionId") REFERENCES "WhatsAppSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RuntimeBinding" ADD CONSTRAINT "RuntimeBinding_botProfileId_fkey" FOREIGN KEY ("botProfileId") REFERENCES "BotProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupRegistry" ADD CONSTRAINT "GroupRegistry_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IdentityAccessRecord" ADD CONSTRAINT "IdentityAccessRecord_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PluginQuotaUsage" ADD CONSTRAINT "PluginQuotaUsage_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FlowSession" ADD CONSTRAINT "FlowSession_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaMessage" ADD CONSTRAINT "WaMessage_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaMessageMedia" ADD CONSTRAINT "WaMessageMedia_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaChat" ADD CONSTRAINT "WaChat_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaMessageSearchDocument" ADD CONSTRAINT "WaMessageSearchDocument_runtimeBindingId_chatId_fkey" FOREIGN KEY ("runtimeBindingId", "chatId") REFERENCES "WaChat"("runtimeBindingId", "chatId") ON DELETE CASCADE ON UPDATE CASCADE;
