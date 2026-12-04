BEGIN;

-- Upgrading a covered group must never silently expand its existing action permissions.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "GroupRegistry" g
    WHERE g."enrollmentStatus" = 'ENROLLED' AND g."managementMode" <> 'MANAGE'
      AND EXISTS (SELECT 1 FROM "ScopeGroup" s WHERE s."groupId" = g.id)
  ) THEN
    RAISE EXCEPTION 'A covered group still has a restricted legacy management mode. On the previous version, detach its scope or explicitly allow its enabled plugins before upgrading.';
  END IF;
END $$;

UPDATE "IdentityAccessRecord" SET active = false
WHERE active AND "sourceKind" NOT IN ('MANAGED_GROUP_MEMBER', 'MANAGED_GROUP_ADMIN');

-- A detached link may retain an older observation of Admin for the same group.
UPDATE "IdentityAccessRecord" r SET active = false
WHERE r.active AND r."sourceKind" = 'MANAGED_GROUP_ADMIN'
  AND EXISTS (SELECT 1 FROM "ScopeGroup" s WHERE s."groupId" = r."groupId")
  AND NOT EXISTS (
    SELECT 1 FROM "ScopeGroup" s WHERE s."groupId" = r."groupId" AND s."scopeId" = r."scopeId"
  );

UPDATE "RoleAssignment" SET "revokedAt" = CURRENT_TIMESTAMP
WHERE "revokedAt" IS NULL AND "roleId" IN (SELECT id FROM "Role" WHERE "builtIn");

COMMIT;
