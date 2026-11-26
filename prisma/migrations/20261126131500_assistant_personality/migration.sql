-- CreateEnum
CREATE TYPE "AssistantLearningMode" AS ENUM ('REVIEW', 'LOCAL', 'SHARED', 'PAUSED');

-- CreateTable
CREATE TABLE "AssistantPersonalityRoom" (
    "id" TEXT NOT NULL,
    "botIdentityId" TEXT NOT NULL,
    "scopeId" TEXT NOT NULL,
    "groupWid" TEXT NOT NULL,
    "scopeGroupId" TEXT NOT NULL,
    "mode" "AssistantLearningMode" NOT NULL,
    "generation" INTEGER NOT NULL DEFAULT 1,
    "summary" JSONB NOT NULL DEFAULT '[]',
    "portableMoves" TEXT[] DEFAULT ARRAY[]::TEXT[],

    CONSTRAINT "AssistantPersonalityRoom_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AssistantPracticeEvidence" (
    "roomId" TEXT NOT NULL,
    "sourceKey" TEXT NOT NULL,
    "memberKey" TEXT NOT NULL,
    "practice" TEXT NOT NULL,
    "weight" INTEGER NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AssistantPracticeEvidence_pkey" PRIMARY KEY ("roomId","sourceKey")
);

-- CreateIndex
CREATE INDEX "AssistantPersonalityRoom_botIdentityId_mode_idx" ON "AssistantPersonalityRoom"("botIdentityId", "mode");

-- CreateIndex
CREATE INDEX "AssistantPersonalityRoom_scopeGroupId_idx" ON "AssistantPersonalityRoom"("scopeGroupId");

-- CreateIndex
CREATE UNIQUE INDEX "AssistantPersonalityRoom_botIdentityId_scopeId_groupWid_key" ON "AssistantPersonalityRoom"("botIdentityId", "scopeId", "groupWid");

-- CreateIndex
CREATE INDEX "AssistantPracticeEvidence_roomId_practice_occurredAt_idx" ON "AssistantPracticeEvidence"("roomId", "practice", "occurredAt");

-- AddForeignKey
ALTER TABLE "AssistantPersonalityRoom" ADD CONSTRAINT "AssistantPersonalityRoom_botIdentityId_fkey" FOREIGN KEY ("botIdentityId") REFERENCES "WaIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssistantPersonalityRoom" ADD CONSTRAINT "AssistantPersonalityRoom_scopeGroupId_fkey" FOREIGN KEY ("scopeGroupId") REFERENCES "ScopeGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssistantPracticeEvidence" ADD CONSTRAINT "AssistantPracticeEvidence_roomId_fkey" FOREIGN KEY ("roomId") REFERENCES "AssistantPersonalityRoom"("id") ON DELETE CASCADE ON UPDATE CASCADE;

