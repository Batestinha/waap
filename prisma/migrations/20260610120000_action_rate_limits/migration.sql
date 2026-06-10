-- CreateTable
CREATE TABLE "ActionRateLimit" (
    "id" TEXT NOT NULL,
    "actorWid" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "scopeId" TEXT,
    "scopeKey" TEXT NOT NULL DEFAULT '',
    "lastAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ActionRateLimit_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ActionRateLimit_actorWid_action_scopeKey_key" ON "ActionRateLimit"("actorWid", "action", "scopeKey");

-- CreateIndex
CREATE INDEX "ActionRateLimit_lastAttemptAt_idx" ON "ActionRateLimit"("lastAttemptAt");

-- CreateIndex
CREATE INDEX "ActionRateLimit_actorWid_action_createdAt_idx" ON "ActionRateLimit"("actorWid", "action", "createdAt");
