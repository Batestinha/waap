-- Expand-only: older binaries ignore the new columns and tables.

-- Optional monthly limits per account and the context an account can take.
-- NULL means no limit, or the default context for the account's kind.
ALTER TABLE "AssistantModelAccount"
    ADD COLUMN "monthlyCallLimit" INTEGER,
    ADD COLUMN "monthlyTokenLimit" INTEGER,
    ADD COLUMN "contextTokens" INTEGER,
    ADD CONSTRAINT "AssistantModelAccount_monthlyCallLimit_check"
      CHECK ("monthlyCallLimit" IS NULL OR "monthlyCallLimit" >= 0),
    ADD CONSTRAINT "AssistantModelAccount_monthlyTokenLimit_check"
      CHECK ("monthlyTokenLimit" IS NULL OR "monthlyTokenLimit" >= 0),
    ADD CONSTRAINT "AssistantModelAccount_contextTokens_check"
      CHECK ("contextTokens" IS NULL OR "contextTokens" > 0);

-- Monthly model-call counters for the whole installation, each account and
-- each requesting feature. One row per subject and UTC month.
CREATE TABLE "AssistantModelUsage" (
    "id" TEXT NOT NULL,
    "subjectKind" TEXT NOT NULL,
    "subjectId" TEXT NOT NULL,
    "periodKey" TEXT NOT NULL,
    "calls" INTEGER NOT NULL DEFAULT 0,
    "failedCalls" INTEGER NOT NULL DEFAULT 0,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AssistantModelUsage_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AssistantModelUsage_subjectKind_check"
      CHECK ("subjectKind" IN ('installation', 'account', 'plugin')),
    CONSTRAINT "AssistantModelUsage_periodKey_check"
      CHECK ("periodKey" ~ '^[0-9]{4}-[0-9]{2}$'),
    CONSTRAINT "AssistantModelUsage_counts_check"
      CHECK ("calls" >= 0 AND "failedCalls" >= 0 AND "inputTokens" >= 0 AND "outputTokens" >= 0)
);

CREATE UNIQUE INDEX "AssistantModelUsage_subjectKind_subjectId_periodKey_key"
    ON "AssistantModelUsage"("subjectKind", "subjectId", "periodKey");
CREATE INDEX "AssistantModelUsage_periodKey_idx" ON "AssistantModelUsage"("periodKey");

-- A scope that keeps AI on local models. Children inherit it.
CREATE TABLE "AssistantScopeAiPolicy" (
    "scopeId" TEXT NOT NULL,
    "locality" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AssistantScopeAiPolicy_pkey" PRIMARY KEY ("scopeId"),
    CONSTRAINT "AssistantScopeAiPolicy_locality_check" CHECK ("locality" IN ('any', 'local-only')),
    CONSTRAINT "AssistantScopeAiPolicy_scopeId_fkey" FOREIGN KEY ("scopeId")
        REFERENCES "Scope"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
