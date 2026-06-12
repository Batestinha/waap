CREATE TABLE "PluginIdentityConfig" (
    "id" TEXT NOT NULL,
    "pluginId" TEXT NOT NULL,
    "identityId" TEXT NOT NULL,
    "scopeId" TEXT,
    "configJson" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PluginIdentityConfig_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "PluginIdentityConfig_pluginId_identityId_scopeId_key" ON "PluginIdentityConfig"("pluginId", "identityId", "scopeId");
CREATE UNIQUE INDEX "PluginIdentityConfig_pluginId_identityId_user_key" ON "PluginIdentityConfig"("pluginId", "identityId") WHERE "scopeId" IS NULL;
CREATE INDEX "PluginIdentityConfig_identityId_idx" ON "PluginIdentityConfig"("identityId");
CREATE INDEX "PluginIdentityConfig_scopeId_idx" ON "PluginIdentityConfig"("scopeId");

ALTER TABLE "PluginIdentityConfig" ADD CONSTRAINT "PluginIdentityConfig_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES "WaIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PluginIdentityConfig" ADD CONSTRAINT "PluginIdentityConfig_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE CASCADE ON UPDATE CASCADE;
