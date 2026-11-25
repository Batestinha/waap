-- official.moderation, official.doas, and official.community-subgroups were absorbed
-- by official.community-admin. An installed copy registers the same service and
-- exits the account runtime. Registry retirement does not cover a local archive.
ALTER TABLE "PluginInstallation"
  DROP CONSTRAINT IF EXISTS "PluginInstallation_retired_predecessor_not_installed";

ALTER TABLE "PluginInstallation"
  ADD CONSTRAINT "PluginInstallation_retired_predecessor_not_installed"
  CHECK (
    status::text <> 'INSTALLED'
    OR "pluginId" NOT IN (
      'official.moderation',
      'official.doas',
      'official.community-subgroups'
    )
  );
