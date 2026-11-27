ALTER TABLE "AssistantModelAccount" ADD COLUMN "conversationEnabled" BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE "AssistantHumourCandidate" (
    "id" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "discoveredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "nextCheckAt" TIMESTAMP(3) NOT NULL,
    "leaseUntil" TIMESTAMP(3),
    "inputKey" TEXT,
    "result" JSONB,
    "sourceIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "cacheHits" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "AssistantHumourCandidate_pkey" PRIMARY KEY ("profileId", "id"),
    CONSTRAINT "AssistantHumourCandidate_profileId_fkey" FOREIGN KEY ("profileId")
        REFERENCES "AssistantScopePersonality"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "AssistantHumourCandidate_profileId_chatId_targetId_key"
    ON "AssistantHumourCandidate"("profileId", "chatId", "targetId");
CREATE INDEX "AssistantHumourCandidate_profileId_nextCheckAt_idx"
    ON "AssistantHumourCandidate"("profileId", "nextCheckAt");
CREATE INDEX "AssistantHumourCandidate_profileId_status_idx"
    ON "AssistantHumourCandidate"("profileId", "status");
CREATE INDEX "AssistantHumourCandidate_sourceIds_idx" ON "AssistantHumourCandidate" USING GIN ("sourceIds");

ALTER TABLE "AssistantScopeEvidence" ADD COLUMN "semanticCandidateId" TEXT;
ALTER TABLE "AssistantScopeEvidence" ADD CONSTRAINT "AssistantScopeEvidence_profileId_semanticCandidateId_fkey"
    FOREIGN KEY ("profileId", "semanticCandidateId") REFERENCES "AssistantHumourCandidate"("profileId", "id")
    ON DELETE CASCADE ON UPDATE CASCADE;
