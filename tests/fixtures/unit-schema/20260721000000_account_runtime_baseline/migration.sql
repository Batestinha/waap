-- CreateEnum
CREATE TYPE "ConfigRestartRequirement" AS ENUM ('NO_RESTART', 'RUNTIME_RESTART', 'PLATFORM_RESTART');
-- CreateEnum
CREATE TYPE "WhatsAppSessionState" AS ENUM ('STARTING', 'QR_WAITING', 'PAIRING_CODE_WAITING', 'READY', 'UNLINKING', 'UNLINKED', 'DISCONNECTED', 'FAILED');
-- CreateEnum
CREATE TYPE "WhatsAppSessionRole" AS ENUM ('ACTIVE_ROUTED', 'ARCHIVE_ONLY', 'STANDBY', 'DISABLED');
-- CreateTable
CREATE TABLE "WhatsAppAccount" (
    "id" TEXT NOT NULL,
    "displayName" TEXT,
    "wid" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "firstSeenAt" TIMESTAMP(3),
    "lastReadyAt" TIMESTAMP(3),

    CONSTRAINT "WhatsAppAccount_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "WhatsAppSession" (
    "id" TEXT NOT NULL,
    "whatsAppAccountId" TEXT,
    "displayName" TEXT,
    "wid" TEXT,
    "role" "WhatsAppSessionRole" NOT NULL DEFAULT 'ACTIVE_ROUTED',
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
    "whatsAppAccountId" TEXT NOT NULL,
    "whatsAppSessionId" TEXT NOT NULL,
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
-- CreateTable
CREATE TABLE "RuntimeBindingConfig" (
    "id" TEXT NOT NULL,
    "runtimeBindingId" TEXT NOT NULL,
    "configJson" JSONB NOT NULL,
    "restartRequirement" "ConfigRestartRequirement" NOT NULL DEFAULT 'NO_RESTART',
    "importedFromEnvAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RuntimeBindingConfig_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "WaIdentity" (
    "id" TEXT NOT NULL,
    "wid" TEXT NOT NULL,
    "displayName" TEXT,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WaIdentity_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "AuditLog" (
    "id" TEXT NOT NULL,
    "actorIdentityId" TEXT,
    "unitId" TEXT,
    "groupId" TEXT,
    "action" TEXT NOT NULL,
    "targetJson" JSONB,
    "metadataJson" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);
-- CreateIndex
CREATE UNIQUE INDEX "RuntimeBinding_whatsAppAccountId_key" ON "RuntimeBinding"("whatsAppAccountId");
-- CreateIndex
CREATE UNIQUE INDEX "RuntimeBindingConfig_runtimeBindingId_key" ON "RuntimeBindingConfig"("runtimeBindingId");
-- CreateIndex
CREATE INDEX "AuditLog_action_createdAt_idx" ON "AuditLog"("action", "createdAt");
-- AddForeignKey
ALTER TABLE "WhatsAppSession" ADD CONSTRAINT "WhatsAppSession_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "RuntimeBinding" ADD CONSTRAINT "RuntimeBinding_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "RuntimeBinding" ADD CONSTRAINT "RuntimeBinding_whatsAppSessionId_fkey" FOREIGN KEY ("whatsAppSessionId") REFERENCES "WhatsAppSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "RuntimeBindingConfig" ADD CONSTRAINT "RuntimeBindingConfig_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;
