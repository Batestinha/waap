-- Destructively purge runtime state for the removed official.community-publisher plugin.
DELETE FROM "PluginDataMigration"
WHERE "pluginId" = 'official.community-publisher';

DELETE FROM "PluginDataRecord"
WHERE "pluginId" = 'official.community-publisher';

DELETE FROM "PluginQuotaUsage"
WHERE "pluginId" = 'official.community-publisher';

DELETE FROM "PluginIdentityConfig"
WHERE "pluginId" = 'official.community-publisher';

DELETE FROM "PluginInstance"
WHERE "pluginId" = 'official.community-publisher';

DELETE FROM "PluginInstallation"
WHERE "pluginId" = 'official.community-publisher';

DELETE FROM "PluginDefinition"
WHERE "pluginId" = 'official.community-publisher';

DELETE FROM "FlowSession"
WHERE "flowType" = 'official.community-publisher.pollDraft';

DELETE FROM "JobRecord"
WHERE "type" = 'plugin.job'
  AND (
    "payloadJson"->'payload'->>'pluginId' = 'official.community-publisher'
    OR "payloadJson"->>'pluginId' = 'official.community-publisher'
    OR "payloadJson"->'payload'->>'jobName' IN (
      'community-publisher.poll.close',
      'community-publisher.outing.cleanup'
    )
    OR "payloadJson"->>'jobName' IN (
      'community-publisher.poll.close',
      'community-publisher.outing.cleanup'
    )
  );

DELETE FROM "OutboxMessage"
WHERE "dedupeKey" LIKE 'plugin:official.community-publisher:%';

DELETE FROM "Permission"
WHERE "action" IN (
  'community-publisher.configure',
  'community-publisher.delegate',
  'community-publisher.publish.poll',
  'community-publisher.publish.event',
  'community-publisher.publish.text'
);
