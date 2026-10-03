ALTER TABLE "ScopeGroup"
ADD COLUMN "directlyAttached" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "inheritedFromCommunityGroupId" TEXT;

-- Preserve the scope selected by the old community mapping as an ordinary,
-- directly attached community scope.
INSERT INTO "ScopeGroup" ("id", "scopeId", "groupId", "directlyAttached")
SELECT
  'migrated_' || md5(policy."communityGroupId" || ':' || policy."communityScopeId"),
  policy."communityScopeId",
  policy."communityGroupId",
  true
FROM "CommunityInheritancePolicy" AS policy
WHERE policy."communityScopeId" IS NOT NULL
ON CONFLICT ("scopeId", "groupId") DO UPDATE
SET "directlyAttached" = true;

-- Existing rows do not have provenance. Associate links matching the old
-- community mapping with their parent community. An auto-enrollment audit
-- proves the link was created by inheritance; links without that evidence stay
-- directly attached so the migration never removes ambiguous operator data.
UPDATE "ScopeGroup" AS link
SET
  "inheritedFromCommunityGroupId" = parent."id",
  "directlyAttached" = CASE
    WHEN EXISTS (
      SELECT 1
      FROM "AuditLog" AS audit
      WHERE audit."groupId" = child."id"
        AND audit."scopeId" = link."scopeId"
        AND audit."action" = 'group.community.auto_enrolled'
    ) THEN false
    ELSE link."directlyAttached"
  END
FROM "GroupRegistry" AS child
JOIN "GroupCommunityMetadata" AS metadata
  ON metadata."groupId" = child."id"
JOIN "GroupRegistry" AS parent
  ON parent."runtimeBindingId" = child."runtimeBindingId"
  AND parent."chatId" = metadata."linkedParentChatId"
JOIN "CommunityInheritancePolicy" AS policy
  ON policy."communityGroupId" = parent."id"
WHERE link."groupId" = child."id"
  AND link."scopeId" = policy."communityScopeId";

-- A policy that was already off should not retain links known to be inherited.
DELETE FROM "ScopeGroup" AS link
USING "CommunityInheritancePolicy" AS policy
WHERE link."inheritedFromCommunityGroupId" = policy."communityGroupId"
  AND policy."enabled" = false
  AND link."directlyAttached" = false;

UPDATE "ScopeGroup" AS link
SET "inheritedFromCommunityGroupId" = NULL
FROM "CommunityInheritancePolicy" AS policy
WHERE link."inheritedFromCommunityGroupId" = policy."communityGroupId"
  AND policy."enabled" = false
  AND link."directlyAttached" = true;

DROP INDEX "CommunityInheritancePolicy_communityScopeId_idx";

ALTER TABLE "CommunityInheritancePolicy"
DROP CONSTRAINT "CommunityInheritancePolicy_communityScopeId_fkey",
DROP COLUMN "communityScopeId";

CREATE INDEX "ScopeGroup_inheritedFromCommunityGroupId_idx"
ON "ScopeGroup"("inheritedFromCommunityGroupId");

ALTER TABLE "ScopeGroup"
ADD CONSTRAINT "ScopeGroup_inheritedFromCommunityGroupId_fkey"
FOREIGN KEY ("inheritedFromCommunityGroupId")
REFERENCES "GroupRegistry"("id")
ON DELETE CASCADE
ON UPDATE CASCADE;

ALTER TABLE "ScopeGroup"
ADD CONSTRAINT "ScopeGroup_has_attachment_source"
CHECK ("directlyAttached" = true OR "inheritedFromCommunityGroupId" IS NOT NULL);
