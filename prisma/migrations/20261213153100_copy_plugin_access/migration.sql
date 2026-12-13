BEGIN;

-- Copy the two workflows with per-person access into settings owned by their plugins.
-- The old overrides name a unit. One reusable profile can serve several units.
CREATE TEMP TABLE plugin_workflow_access ON COMMIT DROP AS
WITH lists AS (
  SELECT o."scopeId" AS unit_id, p.action,
    CASE WHEN p.action = 'assistant.allowed' THEN 'official.nl-assistant' ELSE 'official.event-manager' END AS plugin_id,
    COALESCE(jsonb_object_agg(o."identityId", floor(extract(epoch FROM o."expiresAt") * 1000))
      FILTER (WHERE o.effect = 'ALLOW'), '{}'::jsonb) AS people
  FROM "PermissionOverride" o
  JOIN "Permission" p ON p.id = o."permissionId"
  WHERE p.action = 'assistant.allowed' OR p.action LIKE 'events.create.%'
  GROUP BY o."scopeId", p.action
)
SELECT unit_id, plugin_id,
  CASE WHEN plugin_id = 'official.nl-assistant' THEN (jsonb_object_agg(action, people))->'assistant.allowed'
    ELSE jsonb_object_agg(action, people) END AS unit_access
FROM lists
GROUP BY unit_id, plugin_id;

CREATE TEMP TABLE plugin_workflow_destinations ON COMMIT DROP AS
WITH profiles AS (
  SELECT uc."unitId", link."scopeId" AS profile_id FROM "UnitChat" uc
    JOIN "GroupRegistry" g ON g."chatId" = uc."chatId"
    JOIN "ScopeGroup" link ON link."groupId" = g.id
  UNION
  SELECT u.id, s.id FROM "Unit" u JOIN "Scope" s ON s.id = u.id
)
SELECT pi.id, changes.plugin_id, changes.unit_id, changes.unit_access
FROM plugin_workflow_access changes
JOIN profiles ON profiles."unitId" = changes.unit_id
JOIN "PluginInstance" pi ON pi."scopeId" = profiles.profile_id AND pi."pluginId" = changes.plugin_id;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM plugin_workflow_access a WHERE NOT EXISTS (
      SELECT 1 FROM plugin_workflow_destinations d WHERE d.unit_id = a.unit_id AND d.plugin_id = a.plugin_id
    )
  ) THEN
    RAISE EXCEPTION 'A legacy workflow access list has no matching plugin instance on its unit';
  END IF;
END $$;

WITH changes AS (
  SELECT id, plugin_id, jsonb_object_agg(unit_id, unit_access) AS by_unit
  FROM plugin_workflow_destinations
  GROUP BY id, plugin_id
)
UPDATE "PluginInstance" pi SET
  "configJson" = CASE changes.plugin_id WHEN 'official.nl-assistant' THEN
    jsonb_set(pi."configJson", '{access}', COALESCE(pi."configJson"->'access', '{}'::jsonb) ||
      jsonb_build_object('allowedPeopleByUnit', changes.by_unit ||
        COALESCE(pi."configJson"#>'{access,allowedPeopleByUnit}', '{}'::jsonb)))
  ELSE
    jsonb_set(pi."configJson", '{creationAccessByUnit}', changes.by_unit ||
      COALESCE(pi."configJson"->'creationAccessByUnit', '{}'::jsonb))
  END,
  "updatedAt" = now()
FROM changes
WHERE pi.id = changes.id;

COMMIT;
