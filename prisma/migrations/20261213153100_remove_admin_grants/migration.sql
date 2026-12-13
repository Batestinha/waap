BEGIN;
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
