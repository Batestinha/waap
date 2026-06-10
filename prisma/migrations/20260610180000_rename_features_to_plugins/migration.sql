ALTER TABLE "FeatureInstance" DROP CONSTRAINT IF EXISTS "FeatureInstance_scopeId_fkey";

ALTER TABLE "FeatureDefinition" RENAME TO "PluginDefinition";
ALTER TABLE "FeatureInstance" RENAME TO "PluginInstance";

ALTER TABLE "PluginDefinition" RENAME COLUMN "featureId" TO "pluginId";
ALTER TABLE "PluginInstance" RENAME COLUMN "featureId" TO "pluginId";

ALTER INDEX IF EXISTS "FeatureDefinition_featureId_version_key" RENAME TO "PluginDefinition_pluginId_version_key";
ALTER INDEX IF EXISTS "FeatureInstance_scopeId_enabled_idx" RENAME TO "PluginInstance_scopeId_enabled_idx";
ALTER INDEX IF EXISTS "FeatureInstance_featureId_scopeId_key" RENAME TO "PluginInstance_pluginId_scopeId_key";

ALTER TABLE "PluginDefinition" RENAME CONSTRAINT "FeatureDefinition_pkey" TO "PluginDefinition_pkey";
ALTER TABLE "PluginInstance" RENAME CONSTRAINT "FeatureInstance_pkey" TO "PluginInstance_pkey";

ALTER TABLE "PluginInstance" ADD CONSTRAINT "PluginInstance_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE CASCADE ON UPDATE CASCADE;
