UPDATE "PluginInstance"
SET
  "configJson" = "configJson" #- '{access,allowScopeMemberDownloads}',
  "updatedAt" = CURRENT_TIMESTAMP
WHERE "pluginId" = 'official.piwigo-gallery'
  AND "configJson" #> '{access,allowScopeMemberDownloads}' IS NOT NULL;

UPDATE "PluginIdentityConfig"
SET
  "configJson" = "configJson" #- '{access,allowScopeMemberDownloads}',
  "updatedAt" = CURRENT_TIMESTAMP
WHERE "pluginId" = 'official.piwigo-gallery'
  AND "configJson" #> '{access,allowScopeMemberDownloads}' IS NOT NULL;

-- Role assignments remain intact. Cascading relations remove only grants and
-- overrides for the retired command-only permission.
DELETE FROM "Permission"
WHERE "action" = 'piwigo-gallery.download';
