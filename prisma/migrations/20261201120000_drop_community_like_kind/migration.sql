-- Contract migration (12-01): the community scope kind is retired. 20261201040000 converted every COMMUNITY_LIKE
-- scope to GROUP_BUNDLE with memberCollection = true; nothing may still use the value. Its reversal list
-- (BotSetting migration.memberCollections.v1) can no longer be applied after this.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "Scope" WHERE "kind"::text = 'COMMUNITY_LIKE') THEN
    RAISE EXCEPTION 'COMMUNITY_LIKE scopes still exist; convert them before dropping the kind';
  END IF;
END $$;

ALTER TYPE "ScopeKind" RENAME TO "ScopeKind_old";
CREATE TYPE "ScopeKind" AS ENUM ('GLOBAL', 'GROUP_BUNDLE', 'STANDALONE_GROUP', 'SINGLE_GROUP');
ALTER TABLE "Scope" ALTER COLUMN "kind" TYPE "ScopeKind" USING ("kind"::text::"ScopeKind");
DROP TYPE "ScopeKind_old";
