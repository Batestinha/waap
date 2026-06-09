-- CreateTable
CREATE TABLE "OwnerOnboardingBlock" (
    "id" TEXT NOT NULL,
    "identityId" TEXT NOT NULL,
    "blockedByIdentityId" TEXT,
    "sessionId" TEXT,
    "reason" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OwnerOnboardingBlock_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "OwnerOnboardingBlock_identityId_key" ON "OwnerOnboardingBlock"("identityId");

-- CreateIndex
CREATE INDEX "OwnerOnboardingBlock_active_createdAt_idx" ON "OwnerOnboardingBlock"("active", "createdAt");

-- CreateIndex
CREATE INDEX "OwnerOnboardingBlock_blockedByIdentityId_idx" ON "OwnerOnboardingBlock"("blockedByIdentityId");

-- CreateIndex
CREATE INDEX "OwnerOnboardingBlock_sessionId_idx" ON "OwnerOnboardingBlock"("sessionId");

-- CreateTable
CREATE TABLE "OwnerOtpDecisionPoll" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "pollWaMsgId" TEXT NOT NULL,
    "recipientWid" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OwnerOtpDecisionPoll_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "OwnerOtpDecisionPoll_pollWaMsgId_key" ON "OwnerOtpDecisionPoll"("pollWaMsgId");

-- CreateIndex
CREATE INDEX "OwnerOtpDecisionPoll_sessionId_idx" ON "OwnerOtpDecisionPoll"("sessionId");

-- CreateIndex
CREATE INDEX "OwnerOtpDecisionPoll_recipientWid_idx" ON "OwnerOtpDecisionPoll"("recipientWid");

-- AddForeignKey
ALTER TABLE "OwnerOnboardingBlock" ADD CONSTRAINT "OwnerOnboardingBlock_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES "WaIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OwnerOnboardingBlock" ADD CONSTRAINT "OwnerOnboardingBlock_blockedByIdentityId_fkey" FOREIGN KEY ("blockedByIdentityId") REFERENCES "WaIdentity"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OwnerOnboardingBlock" ADD CONSTRAINT "OwnerOnboardingBlock_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "OwnerOtpSession"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OwnerOtpDecisionPoll" ADD CONSTRAINT "OwnerOtpDecisionPoll_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "OwnerOtpSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;
