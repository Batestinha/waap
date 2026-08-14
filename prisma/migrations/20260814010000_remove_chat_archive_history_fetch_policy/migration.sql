WITH rewritten AS (
  SELECT
    setting."id",
    (setting."valueJson" - 'historyFetchAllArchivedGroups') ||
      CASE
        WHEN jsonb_typeof(setting."valueJson" -> 'scopePolicies') = 'object' THEN
          jsonb_build_object(
            'scopePolicies',
            COALESCE(
              (
                SELECT jsonb_object_agg(
                  entry.key,
                  CASE
                    WHEN jsonb_typeof(entry.value) = 'object'
                      THEN entry.value - 'historyFetchEnabled'
                    ELSE entry.value
                  END
                )
                FROM jsonb_each(setting."valueJson" -> 'scopePolicies') AS entry(key, value)
              ),
              '{}'::jsonb
            )
          )
        ELSE '{}'::jsonb
      END AS "nextValueJson"
  FROM "RuntimeSetting" AS setting
  WHERE setting."key" = 'chatArchive.policy'
    AND jsonb_typeof(setting."valueJson") = 'object'
)
UPDATE "RuntimeSetting" AS setting
SET
  "valueJson" = rewritten."nextValueJson",
  "updatedAt" = CURRENT_TIMESTAMP
FROM rewritten
WHERE setting."id" = rewritten."id"
  AND setting."valueJson" IS DISTINCT FROM rewritten."nextValueJson";
