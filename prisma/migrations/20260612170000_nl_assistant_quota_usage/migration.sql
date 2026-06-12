CREATE TABLE "PluginQuotaUsage" (
    "id" TEXT NOT NULL,
    "pluginId" TEXT NOT NULL,
    "identityId" TEXT NOT NULL,
    "scopeId" TEXT,
    "scopeKey" TEXT NOT NULL DEFAULT '__global__',
    "provider" TEXT NOT NULL,
    "periodKind" TEXT NOT NULL,
    "periodKey" TEXT NOT NULL,
    "requestCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PluginQuotaUsage_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "PluginQuotaUsage_pluginId_identityId_scopeKey_provider_periodKind_periodKey_key" ON "PluginQuotaUsage"("pluginId", "identityId", "scopeKey", "provider", "periodKind", "periodKey");
CREATE INDEX "PluginQuotaUsage_identityId_periodKind_periodKey_idx" ON "PluginQuotaUsage"("identityId", "periodKind", "periodKey");
CREATE INDEX "PluginQuotaUsage_scopeId_periodKind_periodKey_idx" ON "PluginQuotaUsage"("scopeId", "periodKind", "periodKey");
CREATE INDEX "PluginQuotaUsage_pluginId_provider_periodKind_periodKey_idx" ON "PluginQuotaUsage"("pluginId", "provider", "periodKind", "periodKey");

ALTER TABLE "PluginQuotaUsage" ADD CONSTRAINT "PluginQuotaUsage_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES "WaIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PluginQuotaUsage" ADD CONSTRAINT "PluginQuotaUsage_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE CASCADE ON UPDATE CASCADE;
