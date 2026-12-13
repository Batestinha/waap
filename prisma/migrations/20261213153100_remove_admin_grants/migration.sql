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

UPDATE "FlowPrompt" SET status='CANCELLED', "nativeReplyPending"=false
  WHERE purpose='owner.onboarding' AND status IN ('PENDING_DELIVERY','OPEN');
DELETE FROM "RuntimeSetting" WHERE key='access.permissionSuspensions';
DELETE FROM "IdentityAccessRecord" WHERE plane='BOT_ADMIN' OR "sourceKind" IN ('OWNER','SUBOWNER','ROLE_ASSIGNMENT','PERMISSION_OVERRIDE');
CREATE TYPE "MembershipPlane" AS ENUM ('GROUP_ADMIN','GROUP_MEMBER');
ALTER TABLE "IdentityAccessRecord" ALTER COLUMN plane TYPE "MembershipPlane" USING plane::text::"MembershipPlane";
DROP TYPE "KnownAccessPlane";
ALTER TYPE "MembershipPlane" RENAME TO "KnownAccessPlane";
CREATE TYPE "MembershipSource" AS ENUM ('MANAGED_GROUP_MEMBER','MANAGED_GROUP_ADMIN','MANUAL');
ALTER TABLE "IdentityAccessRecord" ALTER COLUMN "sourceKind" TYPE "MembershipSource" USING "sourceKind"::text::"MembershipSource";
DROP TYPE "KnownAccessSourceKind";
ALTER TYPE "MembershipSource" RENAME TO "KnownAccessSourceKind";
-- DropForeignKey
ALTER TABLE "OwnerOtpSession" DROP CONSTRAINT "OwnerOtpSession_whatsAppAccountId_fkey";

-- DropForeignKey
ALTER TABLE "OwnerOtpSession" DROP CONSTRAINT "OwnerOtpSession_requesterIdentityId_fkey";

-- DropForeignKey
ALTER TABLE "OwnerOnboardingBlock" DROP CONSTRAINT "OwnerOnboardingBlock_whatsAppAccountId_fkey";

-- DropForeignKey
ALTER TABLE "OwnerOnboardingBlock" DROP CONSTRAINT "OwnerOnboardingBlock_identityId_fkey";

-- DropForeignKey
ALTER TABLE "OwnerOnboardingBlock" DROP CONSTRAINT "OwnerOnboardingBlock_blockedByIdentityId_fkey";

-- DropForeignKey
ALTER TABLE "OwnerOnboardingBlock" DROP CONSTRAINT "OwnerOnboardingBlock_sessionId_fkey";

-- DropForeignKey
ALTER TABLE "Subowner" DROP CONSTRAINT "Subowner_whatsAppAccountId_fkey";

-- DropForeignKey
ALTER TABLE "Subowner" DROP CONSTRAINT "Subowner_identityId_fkey";

-- DropForeignKey
ALTER TABLE "Subowner" DROP CONSTRAINT "Subowner_grantedByIdentityId_fkey";

-- DropForeignKey
ALTER TABLE "OtpToken" DROP CONSTRAINT "OtpToken_createdByIdentityId_fkey";

-- DropForeignKey
ALTER TABLE "OtpToken" DROP CONSTRAINT "OtpToken_claimedByIdentityId_fkey";

-- DropForeignKey
ALTER TABLE "PermissionSuspension" DROP CONSTRAINT "PermissionSuspension_runtimeBindingId_fkey";

-- DropForeignKey
ALTER TABLE "PermissionSuspension" DROP CONSTRAINT "PermissionSuspension_scopeId_fkey";

-- DropForeignKey
ALTER TABLE "PermissionSuspension" DROP CONSTRAINT "PermissionSuspension_identityId_fkey";

-- DropForeignKey
ALTER TABLE "RolePermission" DROP CONSTRAINT "RolePermission_roleId_fkey";

-- DropForeignKey
ALTER TABLE "RolePermission" DROP CONSTRAINT "RolePermission_permissionId_fkey";

-- DropForeignKey
ALTER TABLE "RoleAssignment" DROP CONSTRAINT "RoleAssignment_identityId_fkey";

-- DropForeignKey
ALTER TABLE "RoleAssignment" DROP CONSTRAINT "RoleAssignment_roleId_fkey";

-- DropForeignKey
ALTER TABLE "RoleAssignment" DROP CONSTRAINT "RoleAssignment_scopeId_fkey";

-- DropForeignKey
ALTER TABLE "RoleAssignment" DROP CONSTRAINT "RoleAssignment_grantedByIdentityId_fkey";

-- DropForeignKey
ALTER TABLE "PermissionOverride" DROP CONSTRAINT "PermissionOverride_identityId_fkey";

-- DropForeignKey
ALTER TABLE "PermissionOverride" DROP CONSTRAINT "PermissionOverride_permissionId_fkey";

-- DropForeignKey
ALTER TABLE "PermissionOverride" DROP CONSTRAINT "PermissionOverride_scopeId_fkey";

-- DropTable
DROP TABLE "OwnerOtpSession";

-- DropTable
DROP TABLE "OwnerOnboardingBlock";

-- DropTable
DROP TABLE "Subowner";

-- DropTable
DROP TABLE "OtpToken";

-- DropTable
DROP TABLE "PermissionSuspension";

-- DropTable
DROP TABLE "Role";

-- DropTable
DROP TABLE "Permission";

-- DropTable
DROP TABLE "RolePermission";

-- DropTable
DROP TABLE "RoleAssignment";

-- DropTable
DROP TABLE "PermissionOverride";

-- DropEnum
DROP TYPE "SubownerStatus";

-- DropEnum
DROP TYPE "OtpPurpose";

-- DropEnum
DROP TYPE "OwnerOtpSessionStatus";

-- DropEnum
DROP TYPE "PermissionEffect";


COMMIT;
