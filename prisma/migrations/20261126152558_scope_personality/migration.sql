BEGIN;

-- CreateEnum
CREATE TYPE "AssistantScopeLearningMode" AS ENUM ('REVIEW', 'ACTIVE', 'PAUSED');

-- CreateTable
CREATE TABLE "AssistantScopePersonality" (
    "id" TEXT NOT NULL,
    "botIdentityId" TEXT NOT NULL,
    "scopeId" TEXT NOT NULL,
    "mode" "AssistantScopeLearningMode" NOT NULL,
    "generation" INTEGER NOT NULL DEFAULT 1,
    "summary" JSONB NOT NULL DEFAULT '[]',

    CONSTRAINT "AssistantScopePersonality_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AssistantScopeEvidence" (
    "profileId" TEXT NOT NULL,
    "sourceKey" TEXT NOT NULL,
    "memberKey" TEXT NOT NULL,
    "practice" TEXT NOT NULL,
    "weight" INTEGER NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AssistantScopeEvidence_pkey" PRIMARY KEY ("profileId","sourceKey")
);

-- CreateIndex
CREATE INDEX "AssistantScopePersonality_scopeId_idx" ON "AssistantScopePersonality"("scopeId");

-- CreateIndex
CREATE UNIQUE INDEX "AssistantScopePersonality_botIdentityId_scopeId_key" ON "AssistantScopePersonality"("botIdentityId", "scopeId");

-- CreateIndex
CREATE INDEX "AssistantScopeEvidence_profileId_practice_occurredAt_idx" ON "AssistantScopeEvidence"("profileId", "practice", "occurredAt");

-- AddForeignKey
ALTER TABLE "AssistantScopePersonality" ADD CONSTRAINT "AssistantScopePersonality_botIdentityId_fkey" FOREIGN KEY ("botIdentityId") REFERENCES "WaIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssistantScopePersonality" ADD CONSTRAINT "AssistantScopePersonality_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssistantScopeEvidence" ADD CONSTRAINT "AssistantScopeEvidence_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "AssistantScopePersonality"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Group-only consent does not grant permission to use historical evidence in sibling groups or PMs.
-- Keep those records available for rollback and scoped erasure until the operator chooses to forget.
INSERT INTO "AssistantScopePersonality" (id, "botIdentityId", "scopeId", mode)
SELECT 'scope-' || min(id), "botIdentityId", "scopeId", 'PAUSED'::"AssistantScopeLearningMode"
FROM "AssistantPersonalityRoom"
GROUP BY "botIdentityId", "scopeId";

COMMIT;
