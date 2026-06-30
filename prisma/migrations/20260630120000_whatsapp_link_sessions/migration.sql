-- CreateEnum
CREATE TYPE "WhatsAppLinkSessionStatus" AS ENUM ('STARTING', 'QR_WAITING', 'PAIRING_CODE_WAITING', 'READY', 'UNLINKING', 'UNLINKED', 'DISCONNECTED', 'STOPPED', 'FAILED');

-- CreateTable
CREATE TABLE "WhatsAppLinkSession" (
    "id" TEXT NOT NULL,
    "botAccountId" TEXT NOT NULL,
    "status" "WhatsAppLinkSessionStatus" NOT NULL DEFAULT 'STARTING',
    "qrCodeJson" JSONB,
    "pairingCodeJson" JSONB,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastQrAt" TIMESTAMP(3),
    "readyAt" TIMESTAMP(3),
    "stoppedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "lastError" TEXT,
    "logs" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WhatsAppLinkSession_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "WhatsAppLinkSession_botAccountId_status_idx" ON "WhatsAppLinkSession"("botAccountId", "status");

-- CreateIndex
CREATE INDEX "WhatsAppLinkSession_updatedAt_idx" ON "WhatsAppLinkSession"("updatedAt");

-- AddForeignKey
ALTER TABLE "WhatsAppLinkSession" ADD CONSTRAINT "WhatsAppLinkSession_botAccountId_fkey" FOREIGN KEY ("botAccountId") REFERENCES "BotAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;
