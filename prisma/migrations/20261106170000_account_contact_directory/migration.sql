-- AlterTable
ALTER TABLE "OutboxMessage" ADD COLUMN     "operatorPrincipalId" TEXT,
ADD COLUMN     "providerMessageId" TEXT;

-- CreateTable
CREATE TABLE "OperatorConsoleAttachment" (
    "id" TEXT NOT NULL,
    "runtimeBindingId" TEXT NOT NULL,
    "filename" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OperatorConsoleAttachment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WhatsAppAccountContact" (
    "id" TEXT NOT NULL,
    "whatsAppAccountId" TEXT NOT NULL,
    "wid" TEXT NOT NULL,
    "displayName" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "missedRefreshes" INTEGER NOT NULL DEFAULT 0,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastRefreshAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WhatsAppAccountContact_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OperatorConsoleAttachment_expiresAt_idx" ON "OperatorConsoleAttachment"("expiresAt");

-- CreateIndex
CREATE INDEX "WhatsAppAccountContact_whatsAppAccountId_active_lastRefresh_idx" ON "WhatsAppAccountContact"("whatsAppAccountId", "active", "lastRefreshAt");

-- CreateIndex
CREATE UNIQUE INDEX "WhatsAppAccountContact_whatsAppAccountId_wid_key" ON "WhatsAppAccountContact"("whatsAppAccountId", "wid");

