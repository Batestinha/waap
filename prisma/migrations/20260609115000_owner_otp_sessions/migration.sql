-- CreateEnum
CREATE TYPE "OwnerOtpSessionStatus" AS ENUM ('ACTIVE', 'ACCEPTED', 'COMPLETED', 'REFUSED', 'BLOCKED', 'EXPIRED', 'FAILED');

-- CreateTable
CREATE TABLE "OwnerOtpSession" (
    "id" TEXT NOT NULL,
    "requesterIdentityId" TEXT NOT NULL,
    "status" "OwnerOtpSessionStatus" NOT NULL DEFAULT 'ACTIVE',
    "purpose" "OtpPurpose" NOT NULL,
    "otpHash" TEXT,
    "decisionPollWaMsgId" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 3,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "acceptedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OwnerOtpSession_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OwnerOtpSession_requesterIdentityId_status_expiresAt_idx" ON "OwnerOtpSession"("requesterIdentityId", "status", "expiresAt");

-- CreateIndex
CREATE INDEX "OwnerOtpSession_status_expiresAt_idx" ON "OwnerOtpSession"("status", "expiresAt");

-- AddForeignKey
ALTER TABLE "OwnerOtpSession" ADD CONSTRAINT "OwnerOtpSession_requesterIdentityId_fkey" FOREIGN KEY ("requesterIdentityId") REFERENCES "WaIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE;
