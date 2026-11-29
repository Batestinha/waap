-- Plugin-derived scope coverage. Additive only: the legacy inheritance writer
-- keeps working until an account switches ownership.
ALTER TABLE "ScopeGroup" ADD COLUMN "derivedByPluginId" TEXT;
ALTER TABLE "ScopeGroup" ADD COLUMN "derivedAt" TIMESTAMP(3);
CREATE INDEX "ScopeGroup_derivedByPluginId_idx" ON "ScopeGroup"("derivedByPluginId");

CREATE TABLE "TopologyCoverageGrant" (
    "id" TEXT NOT NULL,
    "runtimeBindingId" TEXT NOT NULL,
    "rootGroupId" TEXT NOT NULL,
    "pluginId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "source" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "TopologyCoverageGrant_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "TopologyCoverageGrant_rootGroupId_pluginId_key" ON "TopologyCoverageGrant"("rootGroupId", "pluginId");
CREATE INDEX "TopologyCoverageGrant_runtimeBindingId_enabled_idx" ON "TopologyCoverageGrant"("runtimeBindingId", "enabled");
CREATE INDEX "TopologyCoverageGrant_pluginId_idx" ON "TopologyCoverageGrant"("pluginId");
ALTER TABLE "TopologyCoverageGrant" ADD CONSTRAINT "TopologyCoverageGrant_rootGroupId_fkey" FOREIGN KEY ("rootGroupId") REFERENCES "GroupRegistry"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "TopologyCoverageOwnership" (
    "runtimeBindingId" TEXT NOT NULL,
    "owner" TEXT NOT NULL,
    "pluginId" TEXT,
    "revision" INTEGER,
    "receiptJson" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "TopologyCoverageOwnership_pkey" PRIMARY KEY ("runtimeBindingId")
);

CREATE TABLE "TopologyCoverageRequest" (
    "id" TEXT NOT NULL,
    "runtimeBindingId" TEXT NOT NULL,
    "rootChatId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),
    "error" TEXT,
    CONSTRAINT "TopologyCoverageRequest_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "TopologyCoverageRequest_runtimeBindingId_processedAt_createdAt_idx" ON "TopologyCoverageRequest"("runtimeBindingId", "processedAt", "createdAt");

CREATE TABLE "TopologyCoverageShadowDecision" (
    "id" TEXT NOT NULL,
    "runtimeBindingId" TEXT NOT NULL,
    "childGroupId" TEXT NOT NULL,
    "rootGroupId" TEXT NOT NULL,
    "pluginId" TEXT NOT NULL,
    "trigger" TEXT NOT NULL,
    "matched" BOOLEAN NOT NULL,
    "legacyJson" JSONB NOT NULL,
    "pluginJson" JSONB NOT NULL,
    "observedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TopologyCoverageShadowDecision_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "TopologyCoverageShadowDecision_runtimeBindingId_matched_observedAt_idx" ON "TopologyCoverageShadowDecision"("runtimeBindingId", "matched", "observedAt");
CREATE INDEX "TopologyCoverageShadowDecision_childGroupId_observedAt_idx" ON "TopologyCoverageShadowDecision"("childGroupId", "observedAt");
