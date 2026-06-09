-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "SubownerStatus" AS ENUM ('ACTIVE', 'REVOKED');

-- CreateEnum
CREATE TYPE "OtpPurpose" AS ENUM ('NEW_SUBOWNER');

-- CreateEnum
CREATE TYPE "ScopeKind" AS ENUM ('GLOBAL', 'COMMUNITY_LIKE', 'GROUP_BUNDLE', 'STANDALONE_GROUP', 'SINGLE_GROUP');

-- CreateEnum
CREATE TYPE "EnrollmentStatus" AS ENUM ('DISCOVERED', 'ENROLLED', 'IGNORED', 'LEFT');

-- CreateEnum
CREATE TYPE "ManagementMode" AS ENUM ('OBSERVE', 'ASSIST', 'MANAGE');

-- CreateEnum
CREATE TYPE "PermissionEffect" AS ENUM ('ALLOW', 'DENY');

-- CreateEnum
CREATE TYPE "FlowSessionStatus" AS ENUM ('ACTIVE', 'COMPLETED', 'CANCELLED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "PollSelectionRule" AS ENUM ('SINGLE', 'MULTIPLE');

-- CreateEnum
CREATE TYPE "PollStatus" AS ENUM ('OPEN', 'CLOSED', 'CANCELLED', 'FINALIZED');

-- CreateEnum
CREATE TYPE "EventStatus" AS ENUM ('DRAFT', 'ACTIVE', 'CANCELLED');

-- CreateEnum
CREATE TYPE "PiwigoAuthMode" AS ENUM ('API_KEY', 'SESSION_LOGIN');

-- CreateEnum
CREATE TYPE "PiwigoLinkStatus" AS ENUM ('ACTIVE', 'REVOKED');

-- CreateEnum
CREATE TYPE "PiwigoUploadStatus" AS ENUM ('STAGED', 'UPLOADING', 'UPLOADED', 'FAILED', 'DUPLICATE');

-- CreateEnum
CREATE TYPE "ModerationActionStatus" AS ENUM ('PENDING', 'CONFIRMED', 'APPLIED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "OutboxStatus" AS ENUM ('PENDING', 'RETRYING', 'SENT', 'FAILED');

-- CreateEnum
CREATE TYPE "JobRecordStatus" AS ENUM ('PENDING', 'RUNNING', 'COMPLETED', 'FAILED');

-- CreateTable
CREATE TABLE "BotInstance" (
    "id" TEXT NOT NULL,
    "boundWid" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "firstSeenAt" TIMESTAMP(3),
    "lastReadyAt" TIMESTAMP(3),

    CONSTRAINT "BotInstance_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WaIdentity" (
    "id" TEXT NOT NULL,
    "wid" TEXT NOT NULL,
    "displayName" TEXT,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WaIdentity_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Subowner" (
    "id" TEXT NOT NULL,
    "identityId" TEXT NOT NULL,
    "grantedByIdentityId" TEXT,
    "status" "SubownerStatus" NOT NULL DEFAULT 'ACTIVE',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "Subowner_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OtpToken" (
    "id" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "purpose" "OtpPurpose" NOT NULL,
    "createdByIdentityId" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "maxAttempts" INTEGER NOT NULL DEFAULT 5,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "claimedByIdentityId" TEXT,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OtpToken_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Scope" (
    "id" TEXT NOT NULL,
    "parentScopeId" TEXT,
    "kind" "ScopeKind" NOT NULL,
    "name" TEXT NOT NULL,
    "createdByIdentityId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Scope_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GroupRegistry" (
    "id" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "enrollmentStatus" "EnrollmentStatus" NOT NULL DEFAULT 'DISCOVERED',
    "managementMode" "ManagementMode" NOT NULL DEFAULT 'OBSERVE',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GroupRegistry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ScopeGroup" (
    "id" TEXT NOT NULL,
    "scopeId" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,

    CONSTRAINT "ScopeGroup_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GroupCapabilitySnapshot" (
    "id" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,
    "botIsMember" BOOLEAN NOT NULL DEFAULT false,
    "botIsAdmin" BOOLEAN NOT NULL DEFAULT false,
    "canSend" BOOLEAN NOT NULL DEFAULT false,
    "canChangeInfo" BOOLEAN NOT NULL DEFAULT false,
    "canAddMembers" BOOLEAN NOT NULL DEFAULT false,
    "canRemoveMembers" BOOLEAN NOT NULL DEFAULT false,
    "canPromoteDemote" BOOLEAN NOT NULL DEFAULT false,
    "checkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GroupCapabilitySnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FeatureDefinition" (
    "id" TEXT NOT NULL,
    "featureId" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "description" TEXT NOT NULL,

    CONSTRAINT "FeatureDefinition_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FeatureInstance" (
    "id" TEXT NOT NULL,
    "featureId" TEXT NOT NULL,
    "scopeId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "configJson" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FeatureInstance_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Role" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "builtIn" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "Role_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Permission" (
    "id" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "description" TEXT NOT NULL,

    CONSTRAINT "Permission_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RolePermission" (
    "id" TEXT NOT NULL,
    "roleId" TEXT NOT NULL,
    "permissionId" TEXT NOT NULL,
    "effect" "PermissionEffect" NOT NULL,

    CONSTRAINT "RolePermission_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RoleAssignment" (
    "id" TEXT NOT NULL,
    "identityId" TEXT NOT NULL,
    "roleId" TEXT NOT NULL,
    "scopeId" TEXT NOT NULL,
    "grantedByIdentityId" TEXT,
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "RoleAssignment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PermissionOverride" (
    "id" TEXT NOT NULL,
    "identityId" TEXT NOT NULL,
    "permissionId" TEXT NOT NULL,
    "scopeId" TEXT NOT NULL,
    "effect" "PermissionEffect" NOT NULL,
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PermissionOverride_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Tag" (
    "id" TEXT NOT NULL,
    "identityId" TEXT NOT NULL,
    "scopeId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "assignedByIdentityId" TEXT,
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Tag_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FlowSession" (
    "id" TEXT NOT NULL,
    "flowType" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "scopeId" TEXT,
    "identityId" TEXT NOT NULL,
    "stateJson" JSONB NOT NULL DEFAULT '{}',
    "status" "FlowSessionStatus" NOT NULL DEFAULT 'ACTIVE',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FlowSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MenuOption" (
    "id" TEXT NOT NULL,
    "flowSessionId" TEXT NOT NULL,
    "optionNumber" INTEGER NOT NULL,
    "label" TEXT NOT NULL,
    "valueJson" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MenuOption_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WaMessage" (
    "id" TEXT NOT NULL,
    "waMsgId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "authorWid" TEXT,
    "fromMe" BOOLEAN NOT NULL DEFAULT false,
    "timestamp" TIMESTAMP(3) NOT NULL,
    "messageType" TEXT NOT NULL,
    "bodyHash" TEXT,
    "hasMedia" BOOLEAN NOT NULL DEFAULT false,
    "quotedMsgId" TEXT,
    "pollId" TEXT,
    "processedAt" TIMESTAMP(3),

    CONSTRAINT "WaMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WaPollVote" (
    "id" TEXT NOT NULL,
    "pollWaMsgId" TEXT NOT NULL,
    "voterWid" TEXT NOT NULL,
    "selectedOptionIdsJson" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WaPollVote_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PollRecord" (
    "id" TEXT NOT NULL,
    "waMsgId" TEXT,
    "chatId" TEXT NOT NULL,
    "scopeId" TEXT,
    "createdByIdentityId" TEXT NOT NULL,
    "question" TEXT NOT NULL,
    "optionsJson" JSONB NOT NULL,
    "selectionRule" "PollSelectionRule" NOT NULL DEFAULT 'SINGLE',
    "closesAt" TIMESTAMP(3),
    "status" "PollStatus" NOT NULL DEFAULT 'OPEN',
    "resultJson" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PollRecord_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EventRecord" (
    "id" TEXT NOT NULL,
    "scopeId" TEXT,
    "groupId" TEXT,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "location" TEXT,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3),
    "timezone" TEXT NOT NULL,
    "sourcePollId" TEXT,
    "status" "EventStatus" NOT NULL DEFAULT 'DRAFT',
    "createdByIdentityId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EventRecord_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CalendarFeed" (
    "id" TEXT NOT NULL,
    "scopeId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "CalendarFeed_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PiwigoInstance" (
    "id" TEXT NOT NULL,
    "scopeId" TEXT NOT NULL,
    "baseUrl" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "authMode" "PiwigoAuthMode" NOT NULL DEFAULT 'API_KEY',
    "encryptedSecretRef" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PiwigoInstance_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PiwigoLink" (
    "id" TEXT NOT NULL,
    "identityId" TEXT NOT NULL,
    "piwigoInstanceId" TEXT NOT NULL,
    "piwigoUsername" TEXT NOT NULL,
    "status" "PiwigoLinkStatus" NOT NULL DEFAULT 'ACTIVE',
    "encryptedSecretRef" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "PiwigoLink_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PiwigoUpload" (
    "id" TEXT NOT NULL,
    "identityId" TEXT NOT NULL,
    "scopeId" TEXT,
    "groupId" TEXT,
    "waMsgId" TEXT,
    "sha256" TEXT NOT NULL,
    "originalFilename" TEXT,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" BIGINT NOT NULL,
    "albumId" TEXT,
    "piwigoImageId" TEXT,
    "status" "PiwigoUploadStatus" NOT NULL DEFAULT 'STAGED',
    "errorMessage" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PiwigoUpload_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ModerationAction" (
    "id" TEXT NOT NULL,
    "scopeId" TEXT,
    "groupId" TEXT,
    "actorIdentityId" TEXT NOT NULL,
    "targetIdentityId" TEXT,
    "action" TEXT NOT NULL,
    "reason" TEXT,
    "status" "ModerationActionStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ModerationAction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OutboxMessage" (
    "id" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "payloadJson" JSONB NOT NULL,
    "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),

    CONSTRAINT "OutboxMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "JobRecord" (
    "id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "payloadJson" JSONB NOT NULL,
    "status" "JobRecordStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "JobRecord_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuditLog" (
    "id" TEXT NOT NULL,
    "actorIdentityId" TEXT,
    "scopeId" TEXT,
    "groupId" TEXT,
    "action" TEXT NOT NULL,
    "targetJson" JSONB,
    "metadataJson" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BotInstance_boundWid_key" ON "BotInstance"("boundWid");

-- CreateIndex
CREATE UNIQUE INDEX "WaIdentity_wid_key" ON "WaIdentity"("wid");

-- CreateIndex
CREATE INDEX "WaIdentity_lastSeenAt_idx" ON "WaIdentity"("lastSeenAt");

-- CreateIndex
CREATE UNIQUE INDEX "Subowner_identityId_key" ON "Subowner"("identityId");

-- CreateIndex
CREATE INDEX "Subowner_status_idx" ON "Subowner"("status");

-- CreateIndex
CREATE INDEX "Subowner_createdAt_idx" ON "Subowner"("createdAt");

-- CreateIndex
CREATE INDEX "OtpToken_purpose_expiresAt_idx" ON "OtpToken"("purpose", "expiresAt");

-- CreateIndex
CREATE INDEX "OtpToken_consumedAt_idx" ON "OtpToken"("consumedAt");

-- CreateIndex
CREATE INDEX "Scope_parentScopeId_idx" ON "Scope"("parentScopeId");

-- CreateIndex
CREATE INDEX "Scope_kind_idx" ON "Scope"("kind");

-- CreateIndex
CREATE UNIQUE INDEX "GroupRegistry_chatId_key" ON "GroupRegistry"("chatId");

-- CreateIndex
CREATE INDEX "GroupRegistry_enrollmentStatus_idx" ON "GroupRegistry"("enrollmentStatus");

-- CreateIndex
CREATE INDEX "GroupRegistry_managementMode_idx" ON "GroupRegistry"("managementMode");

-- CreateIndex
CREATE INDEX "ScopeGroup_groupId_idx" ON "ScopeGroup"("groupId");

-- CreateIndex
CREATE UNIQUE INDEX "ScopeGroup_scopeId_groupId_key" ON "ScopeGroup"("scopeId", "groupId");

-- CreateIndex
CREATE INDEX "GroupCapabilitySnapshot_groupId_checkedAt_idx" ON "GroupCapabilitySnapshot"("groupId", "checkedAt");

-- CreateIndex
CREATE UNIQUE INDEX "FeatureDefinition_featureId_version_key" ON "FeatureDefinition"("featureId", "version");

-- CreateIndex
CREATE INDEX "FeatureInstance_scopeId_enabled_idx" ON "FeatureInstance"("scopeId", "enabled");

-- CreateIndex
CREATE UNIQUE INDEX "FeatureInstance_featureId_scopeId_key" ON "FeatureInstance"("featureId", "scopeId");

-- CreateIndex
CREATE UNIQUE INDEX "Role_name_key" ON "Role"("name");

-- CreateIndex
CREATE UNIQUE INDEX "Permission_action_key" ON "Permission"("action");

-- CreateIndex
CREATE INDEX "RolePermission_permissionId_idx" ON "RolePermission"("permissionId");

-- CreateIndex
CREATE UNIQUE INDEX "RolePermission_roleId_permissionId_key" ON "RolePermission"("roleId", "permissionId");

-- CreateIndex
CREATE INDEX "RoleAssignment_identityId_scopeId_idx" ON "RoleAssignment"("identityId", "scopeId");

-- CreateIndex
CREATE INDEX "RoleAssignment_roleId_scopeId_idx" ON "RoleAssignment"("roleId", "scopeId");

-- CreateIndex
CREATE INDEX "RoleAssignment_revokedAt_expiresAt_idx" ON "RoleAssignment"("revokedAt", "expiresAt");

-- CreateIndex
CREATE INDEX "PermissionOverride_scopeId_effect_idx" ON "PermissionOverride"("scopeId", "effect");

-- CreateIndex
CREATE UNIQUE INDEX "PermissionOverride_identityId_permissionId_scopeId_key" ON "PermissionOverride"("identityId", "permissionId", "scopeId");

-- CreateIndex
CREATE INDEX "Tag_scopeId_key_value_idx" ON "Tag"("scopeId", "key", "value");

-- CreateIndex
CREATE INDEX "Tag_identityId_scopeId_idx" ON "Tag"("identityId", "scopeId");

-- CreateIndex
CREATE INDEX "FlowSession_chatId_identityId_status_idx" ON "FlowSession"("chatId", "identityId", "status");

-- CreateIndex
CREATE INDEX "FlowSession_expiresAt_idx" ON "FlowSession"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "MenuOption_flowSessionId_optionNumber_key" ON "MenuOption"("flowSessionId", "optionNumber");

-- CreateIndex
CREATE UNIQUE INDEX "WaMessage_waMsgId_key" ON "WaMessage"("waMsgId");

-- CreateIndex
CREATE INDEX "WaMessage_chatId_timestamp_idx" ON "WaMessage"("chatId", "timestamp");

-- CreateIndex
CREATE INDEX "WaMessage_authorWid_timestamp_idx" ON "WaMessage"("authorWid", "timestamp");

-- CreateIndex
CREATE INDEX "WaMessage_processedAt_idx" ON "WaMessage"("processedAt");

-- CreateIndex
CREATE INDEX "WaPollVote_voterWid_idx" ON "WaPollVote"("voterWid");

-- CreateIndex
CREATE UNIQUE INDEX "WaPollVote_pollWaMsgId_voterWid_key" ON "WaPollVote"("pollWaMsgId", "voterWid");

-- CreateIndex
CREATE UNIQUE INDEX "PollRecord_waMsgId_key" ON "PollRecord"("waMsgId");

-- CreateIndex
CREATE INDEX "PollRecord_chatId_status_idx" ON "PollRecord"("chatId", "status");

-- CreateIndex
CREATE INDEX "PollRecord_scopeId_status_idx" ON "PollRecord"("scopeId", "status");

-- CreateIndex
CREATE INDEX "PollRecord_closesAt_idx" ON "PollRecord"("closesAt");

-- CreateIndex
CREATE INDEX "EventRecord_scopeId_startsAt_idx" ON "EventRecord"("scopeId", "startsAt");

-- CreateIndex
CREATE INDEX "EventRecord_groupId_startsAt_idx" ON "EventRecord"("groupId", "startsAt");

-- CreateIndex
CREATE INDEX "EventRecord_status_idx" ON "EventRecord"("status");

-- CreateIndex
CREATE UNIQUE INDEX "CalendarFeed_tokenHash_key" ON "CalendarFeed"("tokenHash");

-- CreateIndex
CREATE INDEX "CalendarFeed_scopeId_enabled_idx" ON "CalendarFeed"("scopeId", "enabled");

-- CreateIndex
CREATE INDEX "PiwigoInstance_scopeId_idx" ON "PiwigoInstance"("scopeId");

-- CreateIndex
CREATE INDEX "PiwigoLink_status_idx" ON "PiwigoLink"("status");

-- CreateIndex
CREATE UNIQUE INDEX "PiwigoLink_identityId_piwigoInstanceId_key" ON "PiwigoLink"("identityId", "piwigoInstanceId");

-- CreateIndex
CREATE INDEX "PiwigoUpload_identityId_createdAt_idx" ON "PiwigoUpload"("identityId", "createdAt");

-- CreateIndex
CREATE INDEX "PiwigoUpload_status_idx" ON "PiwigoUpload"("status");

-- CreateIndex
CREATE UNIQUE INDEX "PiwigoUpload_scopeId_sha256_key" ON "PiwigoUpload"("scopeId", "sha256");

-- CreateIndex
CREATE INDEX "ModerationAction_scopeId_createdAt_idx" ON "ModerationAction"("scopeId", "createdAt");

-- CreateIndex
CREATE INDEX "ModerationAction_groupId_createdAt_idx" ON "ModerationAction"("groupId", "createdAt");

-- CreateIndex
CREATE INDEX "ModerationAction_targetIdentityId_idx" ON "ModerationAction"("targetIdentityId");

-- CreateIndex
CREATE UNIQUE INDEX "OutboxMessage_dedupeKey_key" ON "OutboxMessage"("dedupeKey");

-- CreateIndex
CREATE INDEX "OutboxMessage_status_createdAt_idx" ON "OutboxMessage"("status", "createdAt");

-- CreateIndex
CREATE INDEX "OutboxMessage_chatId_createdAt_idx" ON "OutboxMessage"("chatId", "createdAt");

-- CreateIndex
CREATE INDEX "JobRecord_type_status_idx" ON "JobRecord"("type", "status");

-- CreateIndex
CREATE INDEX "JobRecord_createdAt_idx" ON "JobRecord"("createdAt");

-- CreateIndex
CREATE INDEX "AuditLog_actorIdentityId_createdAt_idx" ON "AuditLog"("actorIdentityId", "createdAt");

-- CreateIndex
CREATE INDEX "AuditLog_scopeId_createdAt_idx" ON "AuditLog"("scopeId", "createdAt");

-- CreateIndex
CREATE INDEX "AuditLog_action_createdAt_idx" ON "AuditLog"("action", "createdAt");

-- AddForeignKey
ALTER TABLE "Subowner" ADD CONSTRAINT "Subowner_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES "WaIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Subowner" ADD CONSTRAINT "Subowner_grantedByIdentityId_fkey" FOREIGN KEY ("grantedByIdentityId") REFERENCES "WaIdentity"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OtpToken" ADD CONSTRAINT "OtpToken_createdByIdentityId_fkey" FOREIGN KEY ("createdByIdentityId") REFERENCES "WaIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OtpToken" ADD CONSTRAINT "OtpToken_claimedByIdentityId_fkey" FOREIGN KEY ("claimedByIdentityId") REFERENCES "WaIdentity"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Scope" ADD CONSTRAINT "Scope_parentScopeId_fkey" FOREIGN KEY ("parentScopeId") REFERENCES "Scope"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Scope" ADD CONSTRAINT "Scope_createdByIdentityId_fkey" FOREIGN KEY ("createdByIdentityId") REFERENCES "WaIdentity"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScopeGroup" ADD CONSTRAINT "ScopeGroup_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScopeGroup" ADD CONSTRAINT "ScopeGroup_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "GroupRegistry"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupCapabilitySnapshot" ADD CONSTRAINT "GroupCapabilitySnapshot_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "GroupRegistry"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FeatureInstance" ADD CONSTRAINT "FeatureInstance_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RolePermission" ADD CONSTRAINT "RolePermission_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "Role"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RolePermission" ADD CONSTRAINT "RolePermission_permissionId_fkey" FOREIGN KEY ("permissionId") REFERENCES "Permission"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RoleAssignment" ADD CONSTRAINT "RoleAssignment_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES "WaIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RoleAssignment" ADD CONSTRAINT "RoleAssignment_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "Role"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RoleAssignment" ADD CONSTRAINT "RoleAssignment_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RoleAssignment" ADD CONSTRAINT "RoleAssignment_grantedByIdentityId_fkey" FOREIGN KEY ("grantedByIdentityId") REFERENCES "WaIdentity"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PermissionOverride" ADD CONSTRAINT "PermissionOverride_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES "WaIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PermissionOverride" ADD CONSTRAINT "PermissionOverride_permissionId_fkey" FOREIGN KEY ("permissionId") REFERENCES "Permission"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PermissionOverride" ADD CONSTRAINT "PermissionOverride_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Tag" ADD CONSTRAINT "Tag_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES "WaIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Tag" ADD CONSTRAINT "Tag_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Tag" ADD CONSTRAINT "Tag_assignedByIdentityId_fkey" FOREIGN KEY ("assignedByIdentityId") REFERENCES "WaIdentity"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FlowSession" ADD CONSTRAINT "FlowSession_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MenuOption" ADD CONSTRAINT "MenuOption_flowSessionId_fkey" FOREIGN KEY ("flowSessionId") REFERENCES "FlowSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PollRecord" ADD CONSTRAINT "PollRecord_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PollRecord" ADD CONSTRAINT "PollRecord_createdByIdentityId_fkey" FOREIGN KEY ("createdByIdentityId") REFERENCES "WaIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventRecord" ADD CONSTRAINT "EventRecord_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventRecord" ADD CONSTRAINT "EventRecord_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "GroupRegistry"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventRecord" ADD CONSTRAINT "EventRecord_sourcePollId_fkey" FOREIGN KEY ("sourcePollId") REFERENCES "PollRecord"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventRecord" ADD CONSTRAINT "EventRecord_createdByIdentityId_fkey" FOREIGN KEY ("createdByIdentityId") REFERENCES "WaIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CalendarFeed" ADD CONSTRAINT "CalendarFeed_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PiwigoInstance" ADD CONSTRAINT "PiwigoInstance_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PiwigoLink" ADD CONSTRAINT "PiwigoLink_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES "WaIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PiwigoLink" ADD CONSTRAINT "PiwigoLink_piwigoInstanceId_fkey" FOREIGN KEY ("piwigoInstanceId") REFERENCES "PiwigoInstance"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PiwigoUpload" ADD CONSTRAINT "PiwigoUpload_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES "WaIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PiwigoUpload" ADD CONSTRAINT "PiwigoUpload_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PiwigoUpload" ADD CONSTRAINT "PiwigoUpload_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "GroupRegistry"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ModerationAction" ADD CONSTRAINT "ModerationAction_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ModerationAction" ADD CONSTRAINT "ModerationAction_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "GroupRegistry"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ModerationAction" ADD CONSTRAINT "ModerationAction_actorIdentityId_fkey" FOREIGN KEY ("actorIdentityId") REFERENCES "WaIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ModerationAction" ADD CONSTRAINT "ModerationAction_targetIdentityId_fkey" FOREIGN KEY ("targetIdentityId") REFERENCES "WaIdentity"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_actorIdentityId_fkey" FOREIGN KEY ("actorIdentityId") REFERENCES "WaIdentity"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "GroupRegistry"("id") ON DELETE SET NULL ON UPDATE CASCADE;

