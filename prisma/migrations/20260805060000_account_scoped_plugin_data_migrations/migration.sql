ALTER TABLE "PluginDataMigration"
  ADD COLUMN "whatsAppAccountId" TEXT NOT NULL DEFAULT '__legacy_unscoped__';

ALTER TABLE "PluginDataMigration"
  ALTER COLUMN "whatsAppAccountId" DROP DEFAULT;

DROP INDEX "PluginDataMigration_pluginId_toDataVersion_key";
DROP INDEX "PluginDataMigration_pluginId_status_idx";

CREATE UNIQUE INDEX "PluginDataMigration_whatsAppAccountId_pluginId_toDataVersion_key"
  ON "PluginDataMigration"("whatsAppAccountId", "pluginId", "toDataVersion");

CREATE INDEX "PluginDataMigration_whatsAppAccountId_pluginId_status_idx"
  ON "PluginDataMigration"("whatsAppAccountId", "pluginId", "status");
