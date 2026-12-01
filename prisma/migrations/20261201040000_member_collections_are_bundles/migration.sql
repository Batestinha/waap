-- Neutral host 3C (12-01): a community is an ordinary collection whose people are members (memberCollection,
-- 20261201030000). The COMMUNITY_LIKE kind no longer means anything to the host or to Group Administration 1.5.1,
-- so those scopes become GROUP_BUNDLE, keeping their IDs and their memberCollection marker.
-- The converted IDs are kept in BotSetting "migration.memberCollections.v1" so this can be reversed exactly:
--   UPDATE "Scope" SET "kind" = 'COMMUNITY_LIKE' WHERE id IN (SELECT jsonb_array_elements_text("valueJson"->'scopeIds') FROM "BotSetting" WHERE key = 'migration.memberCollections.v1');
INSERT INTO "BotSetting" ("key", "valueJson", "description", "createdAt", "updatedAt")
SELECT 'migration.memberCollections.v1',
       jsonb_build_object('scopeIds', COALESCE(jsonb_agg("id" ORDER BY "id"), '[]'::jsonb), 'migratedAt', now()),
       'Scopes converted from COMMUNITY_LIKE to GROUP_BUNDLE by 20261201040000 (reversal list).',
       now(), now()
FROM "Scope" WHERE "kind" = 'COMMUNITY_LIKE'
ON CONFLICT ("key") DO NOTHING;
UPDATE "Scope" SET "memberCollection" = true, "kind" = 'GROUP_BUNDLE' WHERE "kind" = 'COMMUNITY_LIKE';
