-- CreateEnum
CREATE TYPE "WhatsAppProviderLinkStatus" AS ENUM ('UNLINKED', 'LINKING', 'LINKED', 'MISMATCHED', 'ERROR');

-- CreateEnum
CREATE TYPE "ProviderMethodCoverageStatus" AS ENUM ('WIRED', 'PARTIAL', 'MISSING', 'NOT_APPLICABLE', 'BLOCKED');

-- CreateEnum
CREATE TYPE "ProviderMethodWorkItemStatus" AS ENUM ('APPROVED', 'IN_PROGRESS', 'IMPLEMENTED', 'BLOCKED', 'DISMISSED');

-- AlterTable
ALTER TABLE "WhatsAppAccount" ADD COLUMN "phoneNumber" TEXT,
ADD COLUMN "phoneNumberVerifiedAt" TIMESTAMP(3);

-- Repoint WhatsApp sessions to be owned by accounts.
ALTER TABLE "WhatsAppSession" DROP CONSTRAINT "WhatsAppSession_whatsAppAccountId_fkey";
ALTER TABLE "WhatsAppSession" ADD CONSTRAINT "WhatsAppSession_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateTable
CREATE TABLE "WhatsAppProviderLink" (
    "id" TEXT NOT NULL,
    "whatsAppAccountId" TEXT NOT NULL,
    "whatsAppSessionId" TEXT,
    "providerId" TEXT NOT NULL,
    "status" "WhatsAppProviderLinkStatus" NOT NULL DEFAULT 'UNLINKED',
    "role" TEXT,
    "linkedWid" TEXT,
    "authStateRef" TEXT,
    "configJson" JSONB NOT NULL DEFAULT '{}',
    "lastReadyAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WhatsAppProviderLink_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WhatsAppProviderMethodPolicy" (
    "id" TEXT NOT NULL,
    "whatsAppAccountId" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "methodName" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "preferenceOrder" INTEGER,
    "fallbackOrder" INTEGER,
    "configJson" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WhatsAppProviderMethodPolicy_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProviderMethodWorkItem" (
    "id" TEXT NOT NULL,
    "whatsAppAccountId" TEXT,
    "providerId" TEXT NOT NULL,
    "upstreamMethod" TEXT NOT NULL,
    "platformMethodName" TEXT,
    "coverageStatus" "ProviderMethodCoverageStatus" NOT NULL,
    "status" "ProviderMethodWorkItemStatus" NOT NULL DEFAULT 'APPROVED',
    "title" TEXT NOT NULL,
    "description" TEXT,
    "sourceRef" TEXT,
    "signature" TEXT,
    "category" TEXT,
    "risk" TEXT,
    "implementationJson" JSONB NOT NULL DEFAULT '{}',
    "selectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProviderMethodWorkItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "WhatsAppAccount_phoneNumber_key" ON "WhatsAppAccount"("phoneNumber");

-- CreateIndex
CREATE INDEX "WhatsAppAccount_phoneNumber_idx" ON "WhatsAppAccount"("phoneNumber");

-- CreateIndex
CREATE UNIQUE INDEX "WhatsAppProviderLink_whatsAppAccountId_providerId_key" ON "WhatsAppProviderLink"("whatsAppAccountId", "providerId");

-- CreateIndex
CREATE INDEX "WhatsAppProviderLink_providerId_status_idx" ON "WhatsAppProviderLink"("providerId", "status");

-- CreateIndex
CREATE INDEX "WhatsAppProviderLink_whatsAppSessionId_idx" ON "WhatsAppProviderLink"("whatsAppSessionId");

-- CreateIndex
CREATE INDEX "WhatsAppProviderLink_updatedAt_idx" ON "WhatsAppProviderLink"("updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "WhatsAppProviderMethodPolicy_whatsAppAccountId_providerId_methodName_key" ON "WhatsAppProviderMethodPolicy"("whatsAppAccountId", "providerId", "methodName");

-- CreateIndex
CREATE INDEX "WhatsAppProviderMethodPolicy_whatsAppAccountId_enabled_idx" ON "WhatsAppProviderMethodPolicy"("whatsAppAccountId", "enabled");

-- CreateIndex
CREATE INDEX "WhatsAppProviderMethodPolicy_providerId_methodName_idx" ON "WhatsAppProviderMethodPolicy"("providerId", "methodName");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderMethodWorkItem_providerId_upstreamMethod_key" ON "ProviderMethodWorkItem"("providerId", "upstreamMethod");

-- CreateIndex
CREATE INDEX "ProviderMethodWorkItem_whatsAppAccountId_idx" ON "ProviderMethodWorkItem"("whatsAppAccountId");

-- CreateIndex
CREATE INDEX "ProviderMethodWorkItem_providerId_coverageStatus_idx" ON "ProviderMethodWorkItem"("providerId", "coverageStatus");

-- CreateIndex
CREATE INDEX "ProviderMethodWorkItem_status_updatedAt_idx" ON "ProviderMethodWorkItem"("status", "updatedAt");

-- AddForeignKey
ALTER TABLE "WhatsAppProviderLink" ADD CONSTRAINT "WhatsAppProviderLink_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WhatsAppProviderLink" ADD CONSTRAINT "WhatsAppProviderLink_whatsAppSessionId_fkey" FOREIGN KEY ("whatsAppSessionId") REFERENCES "WhatsAppSession"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WhatsAppProviderMethodPolicy" ADD CONSTRAINT "WhatsAppProviderMethodPolicy_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProviderMethodWorkItem" ADD CONSTRAINT "ProviderMethodWorkItem_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;
