-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "SubownerStatus" AS ENUM ('ACTIVE', 'REVOKED');

-- CreateEnum
CREATE TYPE "OtpPurpose" AS ENUM ('NEW_SUBOWNER');

-- CreateEnum
CREATE TYPE "OwnerOtpSessionStatus" AS ENUM ('ACTIVE', 'ACCEPTED', 'COMPLETED', 'REFUSED', 'BLOCKED', 'EXPIRED', 'FAILED');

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
CREATE TYPE "ChatContext" AS ENUM ('PRIVATE', 'GROUP');

-- CreateEnum
CREATE TYPE "PollSelectionRule" AS ENUM ('SINGLE', 'MULTIPLE');

-- CreateEnum
CREATE TYPE "FlowPromptStatus" AS ENUM ('OPEN', 'LOCKED', 'CANCELLED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "OutboxStatus" AS ENUM ('PENDING', 'RETRYING', 'SENT', 'FAILED');

-- CreateEnum
CREATE TYPE "JobRecordStatus" AS ENUM ('PENDING', 'RUNNING', 'COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "KnownAccessPlane" AS ENUM ('BOT_ADMIN', 'GROUP_ADMIN', 'GROUP_MEMBER');

-- CreateEnum
CREATE TYPE "KnownAccessSourceKind" AS ENUM ('OWNER', 'SUBOWNER', 'ROLE_ASSIGNMENT', 'PERMISSION_OVERRIDE', 'MANAGED_GROUP_MEMBER', 'MANAGED_GROUP_ADMIN', 'MANUAL');

-- CreateEnum
CREATE TYPE "LocalePreferenceSubjectKind" AS ENUM ('GLOBAL', 'SCOPE', 'GROUP', 'IDENTITY');

-- CreateEnum
CREATE TYPE "PluginSourceKind" AS ENUM ('BUNDLED', 'DIRECTORY', 'ARCHIVE', 'NPM', 'GIT', 'SIGNED_BUNDLE');

-- CreateEnum
CREATE TYPE "PluginTrustLevel" AS ENUM ('OFFICIAL', 'VERIFIED', 'LOCAL_DEV', 'UNSAFE');

-- CreateEnum
CREATE TYPE "PluginInstallationStatus" AS ENUM ('INSTALLED', 'FAILED', 'REMOVED');

-- CreateEnum
CREATE TYPE "PluginMigrationStatus" AS ENUM ('PENDING', 'RUNNING', 'APPLIED', 'FAILED');

-- CreateEnum
CREATE TYPE "ConfigRestartRequirement" AS ENUM ('NO_RESTART', 'RUNTIME_RESTART', 'PLATFORM_RESTART');

-- CreateEnum
CREATE TYPE "WhatsAppSessionState" AS ENUM ('STARTING', 'QR_WAITING', 'PAIRING_CODE_WAITING', 'READY', 'UNLINKING', 'UNLINKED', 'DISCONNECTED', 'FAILED');

-- CreateEnum
CREATE TYPE "WhatsAppSessionRole" AS ENUM ('ACTIVE_ROUTED', 'ARCHIVE_ONLY', 'STANDBY', 'DISABLED');

-- CreateTable
CREATE TABLE "WhatsAppAccount" (
    "id" TEXT NOT NULL,
    "displayName" TEXT,
    "wid" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "firstSeenAt" TIMESTAMP(3),
    "lastReadyAt" TIMESTAMP(3),

    CONSTRAINT "WhatsAppAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WhatsAppSession" (
    "id" TEXT NOT NULL,
    "whatsAppAccountId" TEXT,
    "displayName" TEXT,
    "wid" TEXT,
    "role" "WhatsAppSessionRole" NOT NULL DEFAULT 'ACTIVE_ROUTED',
    "authStrategy" TEXT NOT NULL DEFAULT 'local',
    "localAuthPath" TEXT NOT NULL,
    "state" "WhatsAppSessionState" NOT NULL DEFAULT 'STARTING',
    "qrCodeJson" JSONB,
    "pairingCodeJson" JSONB,
    "lastQrAt" TIMESTAMP(3),
    "readyAt" TIMESTAMP(3),
    "disconnectedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "logs" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WhatsAppSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RuntimeBinding" (
    "id" TEXT NOT NULL,
    "whatsAppAccountId" TEXT NOT NULL,
    "whatsAppSessionId" TEXT NOT NULL,
    "displayName" TEXT,
    "envFile" TEXT,
    "appPort" INTEGER,
    "appBaseUrl" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "firstReadyAt" TIMESTAMP(3),
    "lastReadyAt" TIMESTAMP(3),

    CONSTRAINT "RuntimeBinding_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RuntimeBindingConfig" (
    "id" TEXT NOT NULL,
    "runtimeBindingId" TEXT NOT NULL,
    "configJson" JSONB NOT NULL,
    "restartRequirement" "ConfigRestartRequirement" NOT NULL DEFAULT 'NO_RESTART',
    "importedFromEnvAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RuntimeBindingConfig_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RuntimeSetting" (
    "id" TEXT NOT NULL,
    "whatsAppAccountId" TEXT,
    "key" TEXT NOT NULL,
    "valueJson" JSONB NOT NULL,
    "restartRequirement" "ConfigRestartRequirement" NOT NULL DEFAULT 'NO_RESTART',
    "description" TEXT,
    "importedFromEnvAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RuntimeSetting_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BotSetting" (
    "key" TEXT NOT NULL,
    "valueJson" JSONB NOT NULL,
    "description" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BotSetting_pkey" PRIMARY KEY ("key")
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
CREATE TABLE "WaIdentityAlias" (
    "id" TEXT NOT NULL,
    "identityId" TEXT NOT NULL,
    "wid" TEXT NOT NULL,
    "kind" TEXT,
    "source" TEXT,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WaIdentityAlias_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WaContactSnapshot" (
    "id" TEXT NOT NULL,
    "wid" TEXT NOT NULL,
    "displayName" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "missedRefreshes" INTEGER NOT NULL DEFAULT 0,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastRefreshAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WaContactSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OwnerOtpSession" (
    "id" TEXT NOT NULL,
    "whatsAppAccountId" TEXT NOT NULL,
    "requesterIdentityId" TEXT NOT NULL,
    "status" "OwnerOtpSessionStatus" NOT NULL DEFAULT 'ACTIVE',
    "purpose" "OtpPurpose" NOT NULL,
    "otpHash" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 3,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "acceptedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OwnerOtpSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OwnerOnboardingBlock" (
    "id" TEXT NOT NULL,
    "whatsAppAccountId" TEXT NOT NULL,
    "identityId" TEXT NOT NULL,
    "blockedByIdentityId" TEXT,
    "sessionId" TEXT,
    "reason" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OwnerOnboardingBlock_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Subowner" (
    "id" TEXT NOT NULL,
    "whatsAppAccountId" TEXT NOT NULL,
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
    "whatsAppAccountId" TEXT NOT NULL,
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
    "runtimeBindingId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "enrollmentStatus" "EnrollmentStatus" NOT NULL DEFAULT 'DISCOVERED',
    "managementMode" "ManagementMode" NOT NULL DEFAULT 'OBSERVE',
    "participantsSyncedAt" TIMESTAMP(3),
    "participantSyncStatus" TEXT,
    "participantSyncError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GroupRegistry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GroupDiscoverySuppression" (
    "id" TEXT NOT NULL,
    "runtimeBindingId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "displayName" TEXT,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GroupDiscoverySuppression_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GroupCommunityMetadata" (
    "id" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,
    "linkedParentChatId" TEXT,
    "isCommunity" BOOLEAN,
    "isCommunityAnnounce" BOOLEAN,
    "metadataSource" TEXT NOT NULL,
    "metadataKeysJson" JSONB NOT NULL,
    "rawJson" JSONB,
    "observedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GroupCommunityMetadata_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CommunityInheritancePolicy" (
    "id" TEXT NOT NULL,
    "communityGroupId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "communityScopeId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CommunityInheritancePolicy_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "IdentityAccessRecord" (
    "id" TEXT NOT NULL,
    "runtimeBindingId" TEXT NOT NULL,
    "identityId" TEXT NOT NULL,
    "plane" "KnownAccessPlane" NOT NULL,
    "sourceKind" "KnownAccessSourceKind" NOT NULL,
    "sourceId" TEXT,
    "scopeId" TEXT,
    "groupId" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IdentityAccessRecord_pkey" PRIMARY KEY ("id")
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
    "botIsSuperAdmin" BOOLEAN NOT NULL DEFAULT false,
    "canSend" BOOLEAN NOT NULL DEFAULT false,
    "canChangeInfo" BOOLEAN NOT NULL DEFAULT false,
    "canAddMembers" BOOLEAN NOT NULL DEFAULT false,
    "canRemoveMembers" BOOLEAN NOT NULL DEFAULT false,
    "canPromoteDemote" BOOLEAN NOT NULL DEFAULT false,
    "canDeleteMessages" BOOLEAN NOT NULL DEFAULT false,
    "canApproveMembers" BOOLEAN NOT NULL DEFAULT false,
    "canManageInvite" BOOLEAN NOT NULL DEFAULT false,
    "canSetSubject" BOOLEAN NOT NULL DEFAULT false,
    "canSetDescription" BOOLEAN NOT NULL DEFAULT false,
    "checkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GroupCapabilitySnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PluginDefinition" (
    "id" TEXT NOT NULL,
    "pluginId" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "name" TEXT,
    "description" TEXT NOT NULL,
    "authorJson" JSONB,
    "manifestJson" JSONB,
    "compatibilityJson" JSONB,
    "dependencyJson" JSONB,
    "checksumSha256" TEXT,
    "signatureJson" JSONB,

    CONSTRAINT "PluginDefinition_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PluginInstance" (
    "id" TEXT NOT NULL,
    "pluginId" TEXT NOT NULL,
    "scopeId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "configJson" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PluginInstance_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PluginIdentityConfig" (
    "id" TEXT NOT NULL,
    "whatsAppAccountId" TEXT NOT NULL,
    "pluginId" TEXT NOT NULL,
    "identityId" TEXT NOT NULL,
    "scopeId" TEXT,
    "configJson" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PluginIdentityConfig_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PluginQuotaUsage" (
    "id" TEXT NOT NULL,
    "runtimeBindingId" TEXT NOT NULL,
    "pluginId" TEXT NOT NULL,
    "identityId" TEXT NOT NULL,
    "scopeId" TEXT,
    "scopeKey" TEXT NOT NULL DEFAULT '__global__',
    "provider" TEXT NOT NULL,
    "periodKind" TEXT NOT NULL,
    "periodKey" TEXT NOT NULL,
    "requestCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PluginQuotaUsage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AssistantThread" (
    "id" TEXT NOT NULL,
    "runtimeBindingId" TEXT NOT NULL,
    "scopeId" TEXT NOT NULL,
    "chatSurface" TEXT NOT NULL,
    "starterInvocation" TEXT NOT NULL,
    "rootMessageId" TEXT,
    "createdByWid" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "lastActivityAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AssistantThread_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AssistantThreadMessage" (
    "id" TEXT NOT NULL,
    "runtimeBindingId" TEXT NOT NULL,
    "threadId" TEXT NOT NULL,
    "parentId" TEXT,
    "scopeId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "providerMessageId" TEXT NOT NULL,
    "quotedProviderMessageId" TEXT,
    "chatId" TEXT NOT NULL,
    "actorWid" TEXT,
    "fromMe" BOOLEAN NOT NULL DEFAULT false,
    "messageType" TEXT NOT NULL,
    "text" TEXT NOT NULL DEFAULT '',
    "source" TEXT NOT NULL,
    "runId" TEXT,
    "messageTimestamp" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AssistantThreadMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PluginInstallation" (
    "id" TEXT NOT NULL,
    "pluginId" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "status" "PluginInstallationStatus" NOT NULL DEFAULT 'INSTALLED',
    "sourceKind" "PluginSourceKind" NOT NULL,
    "sourceUri" TEXT,
    "installedPath" TEXT,
    "packageName" TEXT,
    "checksumSha256" TEXT,
    "signatureJson" JSONB,
    "signerKeyId" TEXT,
    "trustLevel" "PluginTrustLevel" NOT NULL,
    "manifestJson" JSONB NOT NULL,
    "packageManifestJson" JSONB NOT NULL,
    "compatibilityJson" JSONB NOT NULL,
    "dependencyJson" JSONB NOT NULL,
    "dataVersion" TEXT,
    "installedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "removedAt" TIMESTAMP(3),
    "lastVerifiedAt" TIMESTAMP(3),
    "lastError" TEXT,

    CONSTRAINT "PluginInstallation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PluginRegistrySource" (
    "id" TEXT NOT NULL,
    "name" TEXT,
    "url" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "trustLabel" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "lastCheckedAt" TIMESTAMP(3),
    "lastStatus" TEXT,
    "lastError" TEXT,

    CONSTRAINT "PluginRegistrySource_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PluginDataRecord" (
    "id" TEXT NOT NULL,
    "pluginId" TEXT NOT NULL,
    "scopeId" TEXT,
    "key" TEXT NOT NULL,
    "valueJson" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PluginDataRecord_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PluginDataMigration" (
    "id" TEXT NOT NULL,
    "pluginId" TEXT NOT NULL,
    "fromDataVersion" TEXT,
    "toDataVersion" TEXT NOT NULL,
    "status" "PluginMigrationStatus" NOT NULL DEFAULT 'PENDING',
    "error" TEXT,
    "startedAt" TIMESTAMP(3),
    "appliedAt" TIMESTAMP(3),

    CONSTRAINT "PluginDataMigration_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LanguagePackInstallation" (
    "id" TEXT NOT NULL,
    "whatsAppAccountId" TEXT NOT NULL,
    "scopeKind" "LocalePreferenceSubjectKind" NOT NULL DEFAULT 'GLOBAL',
    "scopeId" TEXT NOT NULL DEFAULT 'global',
    "packId" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "locale" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "source" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "manifestJson" JSONB NOT NULL,
    "catalogsJson" JSONB NOT NULL,
    "installedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LanguagePackInstallation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LocalePreference" (
    "id" TEXT NOT NULL,
    "whatsAppAccountId" TEXT NOT NULL,
    "subjectKind" "LocalePreferenceSubjectKind" NOT NULL,
    "subjectId" TEXT NOT NULL,
    "locale" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LocalePreference_pkey" PRIMARY KEY ("id")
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
CREATE TABLE "FlowSession" (
    "id" TEXT NOT NULL,
    "runtimeBindingId" TEXT NOT NULL,
    "flowType" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "originChatId" TEXT,
    "originContext" "ChatContext",
    "conversationChatId" TEXT,
    "conversationContext" "ChatContext",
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
    "runtimeBindingId" TEXT NOT NULL,
    "waMsgId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "authorWid" TEXT,
    "fromMe" BOOLEAN NOT NULL DEFAULT false,
    "timestamp" TIMESTAMP(3) NOT NULL,
    "messageType" TEXT NOT NULL,
    "displayText" TEXT NOT NULL DEFAULT '',
    "payloadJson" JSONB,
    "bodyHash" TEXT,
    "hasMedia" BOOLEAN NOT NULL DEFAULT false,
    "quotedMsgId" TEXT,
    "pollId" TEXT,
    "processedAt" TIMESTAMP(3),

    CONSTRAINT "WaMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WhatsAppAccountArchiveReceipt" (
    "id" TEXT NOT NULL,
    "whatsAppAccountId" TEXT NOT NULL,
    "waMsgId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "firstRuntimeBindingId" TEXT,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WhatsAppAccountArchiveReceipt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WhatsAppAccountProcessingReceipt" (
    "id" TEXT NOT NULL,
    "whatsAppAccountId" TEXT NOT NULL,
    "waMsgId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "firstRuntimeBindingId" TEXT,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WhatsAppAccountProcessingReceipt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RuntimeLease" (
    "id" TEXT NOT NULL,
    "whatsAppAccountId" TEXT NOT NULL,
    "workflowKey" TEXT NOT NULL,
    "runtimeBindingId" TEXT NOT NULL,
    "fencingToken" INTEGER NOT NULL DEFAULT 1,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RuntimeLease_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WaMessageMedia" (
    "id" TEXT NOT NULL,
    "runtimeBindingId" TEXT NOT NULL,
    "waMessageId" TEXT NOT NULL,
    "filename" TEXT,
    "mimeType" TEXT,
    "sizeBytes" INTEGER,
    "sha256" TEXT,
    "storageKey" TEXT,
    "retentionClass" TEXT NOT NULL DEFAULT 'METADATA_ONLY',
    "expiresAt" TIMESTAMP(3),
    "storedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "redactedAt" TIMESTAMP(3),

    CONSTRAINT "WaMessageMedia_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WaChat" (
    "id" TEXT NOT NULL,
    "runtimeBindingId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "context" "ChatContext" NOT NULL,
    "groupId" TEXT,
    "displayName" TEXT,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastMessageAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WaChat_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WaMessageSearchDocument" (
    "id" TEXT NOT NULL,
    "waMessageId" TEXT NOT NULL,
    "runtimeBindingId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "authorWid" TEXT,
    "fromMe" BOOLEAN NOT NULL DEFAULT false,
    "timestamp" TIMESTAMP(3) NOT NULL,
    "messageType" TEXT NOT NULL,
    "bodyText" TEXT NOT NULL,
    "bodyLength" INTEGER NOT NULL,
    "language" TEXT,
    "expiresAt" TIMESTAMP(3),
    "storedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "redactedAt" TIMESTAMP(3),

    CONSTRAINT "WaMessageSearchDocument_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WaMessageMention" (
    "id" TEXT NOT NULL,
    "searchDocumentId" TEXT NOT NULL,
    "mentionedWid" TEXT NOT NULL,

    CONSTRAINT "WaMessageMention_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FlowPrompt" (
    "id" TEXT NOT NULL,
    "flowSessionId" TEXT,
    "stepId" TEXT,
    "purpose" TEXT NOT NULL,
    "subjectType" TEXT,
    "subjectId" TEXT,
    "question" TEXT NOT NULL,
    "optionsJson" JSONB NOT NULL,
    "eligibleVoterWidsJson" JSONB,
    "selectionRule" "PollSelectionRule" NOT NULL DEFAULT 'SINGLE',
    "minSelections" INTEGER NOT NULL DEFAULT 1,
    "maxSelections" INTEGER,
    "status" "FlowPromptStatus" NOT NULL DEFAULT 'OPEN',
    "expiresAt" TIMESTAMP(3),
    "lockedOptionIdsJson" JSONB,
    "lockedOptionLabelsJson" JSONB,
    "lockedByWid" TEXT,
    "lockedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FlowPrompt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FlowPromptMessage" (
    "id" TEXT NOT NULL,
    "flowPromptId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "pollWaMsgId" TEXT NOT NULL,
    "messageKind" TEXT NOT NULL DEFAULT 'poll',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FlowPromptMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FlowPromptVote" (
    "id" TEXT NOT NULL,
    "flowPromptId" TEXT NOT NULL,
    "flowPromptMessageId" TEXT,
    "voterWid" TEXT NOT NULL,
    "selectedOptionIdsJson" JSONB NOT NULL,
    "selectedOptionNamesJson" JSONB NOT NULL,
    "selectedOptionNumbersJson" JSONB NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'event',
    "observedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FlowPromptVote_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ActionRateLimit" (
    "id" TEXT NOT NULL,
    "runtimeBindingId" TEXT NOT NULL,
    "actorWid" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "scopeId" TEXT,
    "scopeKey" TEXT NOT NULL DEFAULT '',
    "lastAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ActionRateLimit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OutboxMessage" (
    "id" TEXT NOT NULL,
    "runtimeBindingId" TEXT NOT NULL,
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
CREATE UNIQUE INDEX "WhatsAppAccount_wid_key" ON "WhatsAppAccount"("wid");

-- CreateIndex
CREATE INDEX "WhatsAppAccount_updatedAt_idx" ON "WhatsAppAccount"("updatedAt");

-- CreateIndex
CREATE INDEX "WhatsAppSession_whatsAppAccountId_idx" ON "WhatsAppSession"("whatsAppAccountId");

-- CreateIndex
CREATE INDEX "WhatsAppSession_wid_idx" ON "WhatsAppSession"("wid");

-- CreateIndex
CREATE INDEX "WhatsAppSession_state_idx" ON "WhatsAppSession"("state");

-- CreateIndex
CREATE INDEX "WhatsAppSession_updatedAt_idx" ON "WhatsAppSession"("updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "RuntimeBinding_whatsAppAccountId_key" ON "RuntimeBinding"("whatsAppAccountId");

-- CreateIndex
CREATE UNIQUE INDEX "RuntimeBinding_envFile_key" ON "RuntimeBinding"("envFile");

-- CreateIndex
CREATE INDEX "RuntimeBinding_whatsAppAccountId_idx" ON "RuntimeBinding"("whatsAppAccountId");

-- CreateIndex
CREATE INDEX "RuntimeBinding_whatsAppSessionId_idx" ON "RuntimeBinding"("whatsAppSessionId");

-- CreateIndex
CREATE INDEX "RuntimeBinding_updatedAt_idx" ON "RuntimeBinding"("updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "RuntimeBindingConfig_runtimeBindingId_key" ON "RuntimeBindingConfig"("runtimeBindingId");

-- CreateIndex
CREATE INDEX "RuntimeBindingConfig_updatedAt_idx" ON "RuntimeBindingConfig"("updatedAt");

-- CreateIndex
CREATE INDEX "RuntimeSetting_key_idx" ON "RuntimeSetting"("key");

-- CreateIndex
CREATE INDEX "RuntimeSetting_restartRequirement_idx" ON "RuntimeSetting"("restartRequirement");

-- CreateIndex
CREATE UNIQUE INDEX "RuntimeSetting_whatsAppAccountId_key_key" ON "RuntimeSetting"("whatsAppAccountId", "key");

-- CreateIndex
CREATE UNIQUE INDEX "WaIdentity_wid_key" ON "WaIdentity"("wid");

-- CreateIndex
CREATE INDEX "WaIdentity_lastSeenAt_idx" ON "WaIdentity"("lastSeenAt");

-- CreateIndex
CREATE UNIQUE INDEX "WaIdentityAlias_wid_key" ON "WaIdentityAlias"("wid");

-- CreateIndex
CREATE INDEX "WaIdentityAlias_identityId_idx" ON "WaIdentityAlias"("identityId");

-- CreateIndex
CREATE INDEX "WaIdentityAlias_kind_idx" ON "WaIdentityAlias"("kind");

-- CreateIndex
CREATE UNIQUE INDEX "WaContactSnapshot_wid_key" ON "WaContactSnapshot"("wid");

-- CreateIndex
CREATE INDEX "WaContactSnapshot_active_lastRefreshAt_idx" ON "WaContactSnapshot"("active", "lastRefreshAt");

-- CreateIndex
CREATE INDEX "WaContactSnapshot_lastSeenAt_idx" ON "WaContactSnapshot"("lastSeenAt");

-- CreateIndex
CREATE INDEX "OwnerOtpSession_whatsAppAccountId_idx" ON "OwnerOtpSession"("whatsAppAccountId");

-- CreateIndex
CREATE INDEX "OwnerOtpSession_whatsAppAccountId_requesterIdentityId_statu_idx" ON "OwnerOtpSession"("whatsAppAccountId", "requesterIdentityId", "status", "expiresAt");

-- CreateIndex
CREATE INDEX "OwnerOtpSession_whatsAppAccountId_status_expiresAt_idx" ON "OwnerOtpSession"("whatsAppAccountId", "status", "expiresAt");

-- CreateIndex
CREATE INDEX "OwnerOtpSession_requesterIdentityId_status_expiresAt_idx" ON "OwnerOtpSession"("requesterIdentityId", "status", "expiresAt");

-- CreateIndex
CREATE INDEX "OwnerOtpSession_status_expiresAt_idx" ON "OwnerOtpSession"("status", "expiresAt");

-- CreateIndex
CREATE INDEX "OwnerOnboardingBlock_whatsAppAccountId_active_createdAt_idx" ON "OwnerOnboardingBlock"("whatsAppAccountId", "active", "createdAt");

-- CreateIndex
CREATE INDEX "OwnerOnboardingBlock_active_createdAt_idx" ON "OwnerOnboardingBlock"("active", "createdAt");

-- CreateIndex
CREATE INDEX "OwnerOnboardingBlock_blockedByIdentityId_idx" ON "OwnerOnboardingBlock"("blockedByIdentityId");

-- CreateIndex
CREATE INDEX "OwnerOnboardingBlock_sessionId_idx" ON "OwnerOnboardingBlock"("sessionId");

-- CreateIndex
CREATE UNIQUE INDEX "OwnerOnboardingBlock_whatsAppAccountId_identityId_key" ON "OwnerOnboardingBlock"("whatsAppAccountId", "identityId");

-- CreateIndex
CREATE INDEX "Subowner_whatsAppAccountId_status_idx" ON "Subowner"("whatsAppAccountId", "status");

-- CreateIndex
CREATE INDEX "Subowner_whatsAppAccountId_createdAt_idx" ON "Subowner"("whatsAppAccountId", "createdAt");

-- CreateIndex
CREATE INDEX "Subowner_status_idx" ON "Subowner"("status");

-- CreateIndex
CREATE INDEX "Subowner_createdAt_idx" ON "Subowner"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Subowner_whatsAppAccountId_identityId_key" ON "Subowner"("whatsAppAccountId", "identityId");

-- CreateIndex
CREATE INDEX "OtpToken_purpose_expiresAt_idx" ON "OtpToken"("purpose", "expiresAt");

-- CreateIndex
CREATE INDEX "OtpToken_consumedAt_idx" ON "OtpToken"("consumedAt");

-- CreateIndex
CREATE INDEX "Scope_whatsAppAccountId_idx" ON "Scope"("whatsAppAccountId");

-- CreateIndex
CREATE INDEX "Scope_whatsAppAccountId_parentScopeId_idx" ON "Scope"("whatsAppAccountId", "parentScopeId");

-- CreateIndex
CREATE INDEX "Scope_whatsAppAccountId_kind_idx" ON "Scope"("whatsAppAccountId", "kind");

-- CreateIndex
CREATE INDEX "Scope_parentScopeId_idx" ON "Scope"("parentScopeId");

-- CreateIndex
CREATE INDEX "Scope_kind_idx" ON "Scope"("kind");

-- CreateIndex
CREATE INDEX "GroupRegistry_runtimeBindingId_idx" ON "GroupRegistry"("runtimeBindingId");

-- CreateIndex
CREATE INDEX "GroupRegistry_runtimeBindingId_enrollmentStatus_idx" ON "GroupRegistry"("runtimeBindingId", "enrollmentStatus");

-- CreateIndex
CREATE INDEX "GroupRegistry_runtimeBindingId_managementMode_idx" ON "GroupRegistry"("runtimeBindingId", "managementMode");

-- CreateIndex
CREATE INDEX "GroupRegistry_enrollmentStatus_idx" ON "GroupRegistry"("enrollmentStatus");

-- CreateIndex
CREATE INDEX "GroupRegistry_managementMode_idx" ON "GroupRegistry"("managementMode");

-- CreateIndex
CREATE UNIQUE INDEX "GroupRegistry_runtimeBindingId_chatId_key" ON "GroupRegistry"("runtimeBindingId", "chatId");

-- CreateIndex
CREATE INDEX "GroupDiscoverySuppression_runtimeBindingId_idx" ON "GroupDiscoverySuppression"("runtimeBindingId");

-- CreateIndex
CREATE INDEX "GroupDiscoverySuppression_chatId_idx" ON "GroupDiscoverySuppression"("chatId");

-- CreateIndex
CREATE INDEX "GroupDiscoverySuppression_createdAt_idx" ON "GroupDiscoverySuppression"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "GroupDiscoverySuppression_runtimeBindingId_chatId_key" ON "GroupDiscoverySuppression"("runtimeBindingId", "chatId");

-- CreateIndex
CREATE UNIQUE INDEX "GroupCommunityMetadata_groupId_key" ON "GroupCommunityMetadata"("groupId");

-- CreateIndex
CREATE INDEX "GroupCommunityMetadata_linkedParentChatId_idx" ON "GroupCommunityMetadata"("linkedParentChatId");

-- CreateIndex
CREATE INDEX "GroupCommunityMetadata_isCommunity_idx" ON "GroupCommunityMetadata"("isCommunity");

-- CreateIndex
CREATE INDEX "GroupCommunityMetadata_isCommunityAnnounce_idx" ON "GroupCommunityMetadata"("isCommunityAnnounce");

-- CreateIndex
CREATE UNIQUE INDEX "CommunityInheritancePolicy_communityGroupId_key" ON "CommunityInheritancePolicy"("communityGroupId");

-- CreateIndex
CREATE INDEX "CommunityInheritancePolicy_enabled_idx" ON "CommunityInheritancePolicy"("enabled");

-- CreateIndex
CREATE INDEX "CommunityInheritancePolicy_communityScopeId_idx" ON "CommunityInheritancePolicy"("communityScopeId");

-- CreateIndex
CREATE INDEX "IdentityAccessRecord_runtimeBindingId_idx" ON "IdentityAccessRecord"("runtimeBindingId");

-- CreateIndex
CREATE INDEX "IdentityAccessRecord_runtimeBindingId_identityId_plane_acti_idx" ON "IdentityAccessRecord"("runtimeBindingId", "identityId", "plane", "active");

-- CreateIndex
CREATE INDEX "IdentityAccessRecord_runtimeBindingId_scopeId_plane_active_idx" ON "IdentityAccessRecord"("runtimeBindingId", "scopeId", "plane", "active");

-- CreateIndex
CREATE INDEX "IdentityAccessRecord_runtimeBindingId_groupId_plane_active_idx" ON "IdentityAccessRecord"("runtimeBindingId", "groupId", "plane", "active");

-- CreateIndex
CREATE INDEX "IdentityAccessRecord_runtimeBindingId_sourceKind_active_idx" ON "IdentityAccessRecord"("runtimeBindingId", "sourceKind", "active");

-- CreateIndex
CREATE INDEX "IdentityAccessRecord_identityId_plane_active_idx" ON "IdentityAccessRecord"("identityId", "plane", "active");

-- CreateIndex
CREATE INDEX "IdentityAccessRecord_scopeId_plane_active_idx" ON "IdentityAccessRecord"("scopeId", "plane", "active");

-- CreateIndex
CREATE INDEX "IdentityAccessRecord_groupId_plane_active_idx" ON "IdentityAccessRecord"("groupId", "plane", "active");

-- CreateIndex
CREATE INDEX "IdentityAccessRecord_sourceKind_active_idx" ON "IdentityAccessRecord"("sourceKind", "active");

-- CreateIndex
CREATE INDEX "ScopeGroup_groupId_idx" ON "ScopeGroup"("groupId");

-- CreateIndex
CREATE UNIQUE INDEX "ScopeGroup_scopeId_groupId_key" ON "ScopeGroup"("scopeId", "groupId");

-- CreateIndex
CREATE INDEX "GroupCapabilitySnapshot_groupId_checkedAt_idx" ON "GroupCapabilitySnapshot"("groupId", "checkedAt");

-- CreateIndex
CREATE UNIQUE INDEX "PluginDefinition_pluginId_version_key" ON "PluginDefinition"("pluginId", "version");

-- CreateIndex
CREATE INDEX "PluginInstance_scopeId_enabled_idx" ON "PluginInstance"("scopeId", "enabled");

-- CreateIndex
CREATE UNIQUE INDEX "PluginInstance_pluginId_scopeId_key" ON "PluginInstance"("pluginId", "scopeId");

-- CreateIndex
CREATE INDEX "PluginIdentityConfig_whatsAppAccountId_identityId_idx" ON "PluginIdentityConfig"("whatsAppAccountId", "identityId");

-- CreateIndex
CREATE INDEX "PluginIdentityConfig_whatsAppAccountId_scopeId_idx" ON "PluginIdentityConfig"("whatsAppAccountId", "scopeId");

-- CreateIndex
CREATE INDEX "PluginIdentityConfig_identityId_idx" ON "PluginIdentityConfig"("identityId");

-- CreateIndex
CREATE INDEX "PluginIdentityConfig_scopeId_idx" ON "PluginIdentityConfig"("scopeId");

-- CreateIndex
CREATE UNIQUE INDEX "PluginIdentityConfig_whatsAppAccountId_pluginId_identityId__key" ON "PluginIdentityConfig"("whatsAppAccountId", "pluginId", "identityId", "scopeId");

-- CreateIndex
CREATE INDEX "PluginQuotaUsage_runtimeBindingId_identityId_periodKind_per_idx" ON "PluginQuotaUsage"("runtimeBindingId", "identityId", "periodKind", "periodKey");

-- CreateIndex
CREATE INDEX "PluginQuotaUsage_runtimeBindingId_scopeId_periodKind_period_idx" ON "PluginQuotaUsage"("runtimeBindingId", "scopeId", "periodKind", "periodKey");

-- CreateIndex
CREATE INDEX "PluginQuotaUsage_runtimeBindingId_pluginId_provider_periodK_idx" ON "PluginQuotaUsage"("runtimeBindingId", "pluginId", "provider", "periodKind", "periodKey");

-- CreateIndex
CREATE INDEX "PluginQuotaUsage_identityId_periodKind_periodKey_idx" ON "PluginQuotaUsage"("identityId", "periodKind", "periodKey");

-- CreateIndex
CREATE INDEX "PluginQuotaUsage_scopeId_periodKind_periodKey_idx" ON "PluginQuotaUsage"("scopeId", "periodKind", "periodKey");

-- CreateIndex
CREATE INDEX "PluginQuotaUsage_pluginId_provider_periodKind_periodKey_idx" ON "PluginQuotaUsage"("pluginId", "provider", "periodKind", "periodKey");

-- CreateIndex
CREATE UNIQUE INDEX "PluginQuotaUsage_runtimeBindingId_pluginId_identityId_scope_key" ON "PluginQuotaUsage"("runtimeBindingId", "pluginId", "identityId", "scopeKey", "provider", "periodKind", "periodKey");

-- CreateIndex
CREATE INDEX "AssistantThread_runtimeBindingId_scopeId_lastActivityAt_idx" ON "AssistantThread"("runtimeBindingId", "scopeId", "lastActivityAt");

-- CreateIndex
CREATE INDEX "AssistantThread_runtimeBindingId_expiresAt_idx" ON "AssistantThread"("runtimeBindingId", "expiresAt");

-- CreateIndex
CREATE INDEX "AssistantThread_scopeId_expiresAt_idx" ON "AssistantThread"("scopeId", "expiresAt");

-- CreateIndex
CREATE INDEX "AssistantThreadMessage_runtimeBindingId_chatId_providerMess_idx" ON "AssistantThreadMessage"("runtimeBindingId", "chatId", "providerMessageId");

-- CreateIndex
CREATE INDEX "AssistantThreadMessage_runtimeBindingId_expiresAt_idx" ON "AssistantThreadMessage"("runtimeBindingId", "expiresAt");

-- CreateIndex
CREATE INDEX "AssistantThreadMessage_threadId_createdAt_idx" ON "AssistantThreadMessage"("threadId", "createdAt");

-- CreateIndex
CREATE INDEX "AssistantThreadMessage_parentId_idx" ON "AssistantThreadMessage"("parentId");

-- CreateIndex
CREATE INDEX "AssistantThreadMessage_scopeId_expiresAt_idx" ON "AssistantThreadMessage"("scopeId", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "AssistantThreadMessage_runtimeBindingId_providerMessageId_key" ON "AssistantThreadMessage"("runtimeBindingId", "providerMessageId");

-- CreateIndex
CREATE INDEX "PluginInstallation_pluginId_status_idx" ON "PluginInstallation"("pluginId", "status");

-- CreateIndex
CREATE INDEX "PluginInstallation_trustLevel_idx" ON "PluginInstallation"("trustLevel");

-- CreateIndex
CREATE INDEX "PluginInstallation_sourceKind_idx" ON "PluginInstallation"("sourceKind");

-- CreateIndex
CREATE UNIQUE INDEX "PluginRegistrySource_url_key" ON "PluginRegistrySource"("url");

-- CreateIndex
CREATE INDEX "PluginRegistrySource_enabled_idx" ON "PluginRegistrySource"("enabled");

-- CreateIndex
CREATE INDEX "PluginRegistrySource_updatedAt_idx" ON "PluginRegistrySource"("updatedAt");

-- CreateIndex
CREATE INDEX "PluginDataRecord_pluginId_idx" ON "PluginDataRecord"("pluginId");

-- CreateIndex
CREATE INDEX "PluginDataRecord_scopeId_idx" ON "PluginDataRecord"("scopeId");

-- CreateIndex
CREATE UNIQUE INDEX "PluginDataRecord_pluginId_scopeId_key_key" ON "PluginDataRecord"("pluginId", "scopeId", "key");

-- CreateIndex
CREATE INDEX "PluginDataMigration_pluginId_status_idx" ON "PluginDataMigration"("pluginId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "PluginDataMigration_pluginId_toDataVersion_key" ON "PluginDataMigration"("pluginId", "toDataVersion");

-- CreateIndex
CREATE INDEX "LanguagePackInstallation_whatsAppAccountId_scopeKind_scopeI_idx" ON "LanguagePackInstallation"("whatsAppAccountId", "scopeKind", "scopeId", "locale", "enabled");

-- CreateIndex
CREATE INDEX "LanguagePackInstallation_whatsAppAccountId_locale_enabled_idx" ON "LanguagePackInstallation"("whatsAppAccountId", "locale", "enabled");

-- CreateIndex
CREATE INDEX "LanguagePackInstallation_whatsAppAccountId_enabled_idx" ON "LanguagePackInstallation"("whatsAppAccountId", "enabled");

-- CreateIndex
CREATE INDEX "LanguagePackInstallation_scopeKind_scopeId_locale_enabled_idx" ON "LanguagePackInstallation"("scopeKind", "scopeId", "locale", "enabled");

-- CreateIndex
CREATE INDEX "LanguagePackInstallation_locale_enabled_idx" ON "LanguagePackInstallation"("locale", "enabled");

-- CreateIndex
CREATE INDEX "LanguagePackInstallation_enabled_idx" ON "LanguagePackInstallation"("enabled");

-- CreateIndex
CREATE UNIQUE INDEX "LanguagePackInstallation_whatsAppAccountId_scopeKind_scopeI_key" ON "LanguagePackInstallation"("whatsAppAccountId", "scopeKind", "scopeId", "packId", "version", "locale");

-- CreateIndex
CREATE INDEX "LocalePreference_whatsAppAccountId_locale_idx" ON "LocalePreference"("whatsAppAccountId", "locale");

-- CreateIndex
CREATE INDEX "LocalePreference_locale_idx" ON "LocalePreference"("locale");

-- CreateIndex
CREATE UNIQUE INDEX "LocalePreference_whatsAppAccountId_subjectKind_subjectId_key" ON "LocalePreference"("whatsAppAccountId", "subjectKind", "subjectId");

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
CREATE INDEX "FlowSession_runtimeBindingId_chatId_identityId_status_idx" ON "FlowSession"("runtimeBindingId", "chatId", "identityId", "status");

-- CreateIndex
CREATE INDEX "FlowSession_expiresAt_idx" ON "FlowSession"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "MenuOption_flowSessionId_optionNumber_key" ON "MenuOption"("flowSessionId", "optionNumber");

-- CreateIndex
CREATE INDEX "WaMessage_runtimeBindingId_chatId_timestamp_idx" ON "WaMessage"("runtimeBindingId", "chatId", "timestamp");

-- CreateIndex
CREATE INDEX "WaMessage_runtimeBindingId_authorWid_timestamp_idx" ON "WaMessage"("runtimeBindingId", "authorWid", "timestamp");

-- CreateIndex
CREATE INDEX "WaMessage_runtimeBindingId_processedAt_idx" ON "WaMessage"("runtimeBindingId", "processedAt");

-- CreateIndex
CREATE INDEX "WaMessage_chatId_timestamp_idx" ON "WaMessage"("chatId", "timestamp");

-- CreateIndex
CREATE INDEX "WaMessage_authorWid_timestamp_idx" ON "WaMessage"("authorWid", "timestamp");

-- CreateIndex
CREATE INDEX "WaMessage_processedAt_idx" ON "WaMessage"("processedAt");

-- CreateIndex
CREATE UNIQUE INDEX "WaMessage_runtimeBindingId_waMsgId_key" ON "WaMessage"("runtimeBindingId", "waMsgId");

-- CreateIndex
CREATE INDEX "WhatsAppAccountArchiveReceipt_whatsAppAccountId_chatId_firs_idx" ON "WhatsAppAccountArchiveReceipt"("whatsAppAccountId", "chatId", "firstSeenAt");

-- CreateIndex
CREATE INDEX "WhatsAppAccountArchiveReceipt_firstRuntimeBindingId_idx" ON "WhatsAppAccountArchiveReceipt"("firstRuntimeBindingId");

-- CreateIndex
CREATE UNIQUE INDEX "WhatsAppAccountArchiveReceipt_whatsAppAccountId_waMsgId_key" ON "WhatsAppAccountArchiveReceipt"("whatsAppAccountId", "waMsgId");

-- CreateIndex
CREATE INDEX "WhatsAppAccountProcessingReceipt_whatsAppAccountId_chatId_f_idx" ON "WhatsAppAccountProcessingReceipt"("whatsAppAccountId", "chatId", "firstSeenAt");

-- CreateIndex
CREATE INDEX "WhatsAppAccountProcessingReceipt_firstRuntimeBindingId_idx" ON "WhatsAppAccountProcessingReceipt"("firstRuntimeBindingId");

-- CreateIndex
CREATE UNIQUE INDEX "WhatsAppAccountProcessingReceipt_whatsAppAccountId_waMsgId_key" ON "WhatsAppAccountProcessingReceipt"("whatsAppAccountId", "waMsgId");

-- CreateIndex
CREATE INDEX "RuntimeLease_runtimeBindingId_idx" ON "RuntimeLease"("runtimeBindingId");

-- CreateIndex
CREATE INDEX "RuntimeLease_expiresAt_idx" ON "RuntimeLease"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "RuntimeLease_whatsAppAccountId_workflowKey_key" ON "RuntimeLease"("whatsAppAccountId", "workflowKey");

-- CreateIndex
CREATE INDEX "WaMessageMedia_runtimeBindingId_expiresAt_idx" ON "WaMessageMedia"("runtimeBindingId", "expiresAt");

-- CreateIndex
CREATE INDEX "WaMessageMedia_runtimeBindingId_storedAt_idx" ON "WaMessageMedia"("runtimeBindingId", "storedAt");

-- CreateIndex
CREATE INDEX "WaMessageMedia_runtimeBindingId_redactedAt_idx" ON "WaMessageMedia"("runtimeBindingId", "redactedAt");

-- CreateIndex
CREATE INDEX "WaMessageMedia_waMessageId_idx" ON "WaMessageMedia"("waMessageId");

-- CreateIndex
CREATE INDEX "WaMessageMedia_sha256_idx" ON "WaMessageMedia"("sha256");

-- CreateIndex
CREATE UNIQUE INDEX "WaChat_groupId_key" ON "WaChat"("groupId");

-- CreateIndex
CREATE INDEX "WaChat_runtimeBindingId_context_idx" ON "WaChat"("runtimeBindingId", "context");

-- CreateIndex
CREATE INDEX "WaChat_runtimeBindingId_lastMessageAt_idx" ON "WaChat"("runtimeBindingId", "lastMessageAt");

-- CreateIndex
CREATE INDEX "WaChat_context_idx" ON "WaChat"("context");

-- CreateIndex
CREATE INDEX "WaChat_lastMessageAt_idx" ON "WaChat"("lastMessageAt");

-- CreateIndex
CREATE UNIQUE INDEX "WaChat_runtimeBindingId_chatId_key" ON "WaChat"("runtimeBindingId", "chatId");

-- CreateIndex
CREATE UNIQUE INDEX "WaMessageSearchDocument_waMessageId_key" ON "WaMessageSearchDocument"("waMessageId");

-- CreateIndex
CREATE INDEX "WaMessageSearchDocument_runtimeBindingId_chatId_timestamp_idx" ON "WaMessageSearchDocument"("runtimeBindingId", "chatId", "timestamp");

-- CreateIndex
CREATE INDEX "WaMessageSearchDocument_runtimeBindingId_authorWid_timestam_idx" ON "WaMessageSearchDocument"("runtimeBindingId", "authorWid", "timestamp");

-- CreateIndex
CREATE INDEX "WaMessageSearchDocument_runtimeBindingId_messageType_timest_idx" ON "WaMessageSearchDocument"("runtimeBindingId", "messageType", "timestamp");

-- CreateIndex
CREATE INDEX "WaMessageSearchDocument_runtimeBindingId_expiresAt_idx" ON "WaMessageSearchDocument"("runtimeBindingId", "expiresAt");

-- CreateIndex
CREATE INDEX "WaMessageSearchDocument_runtimeBindingId_storedAt_idx" ON "WaMessageSearchDocument"("runtimeBindingId", "storedAt");

-- CreateIndex
CREATE INDEX "WaMessageSearchDocument_runtimeBindingId_redactedAt_idx" ON "WaMessageSearchDocument"("runtimeBindingId", "redactedAt");

-- CreateIndex
CREATE INDEX "WaMessageSearchDocument_chatId_timestamp_idx" ON "WaMessageSearchDocument"("chatId", "timestamp");

-- CreateIndex
CREATE INDEX "WaMessageSearchDocument_authorWid_timestamp_idx" ON "WaMessageSearchDocument"("authorWid", "timestamp");

-- CreateIndex
CREATE INDEX "WaMessageSearchDocument_messageType_timestamp_idx" ON "WaMessageSearchDocument"("messageType", "timestamp");

-- CreateIndex
CREATE INDEX "WaMessageSearchDocument_expiresAt_idx" ON "WaMessageSearchDocument"("expiresAt");

-- CreateIndex
CREATE INDEX "WaMessageSearchDocument_storedAt_idx" ON "WaMessageSearchDocument"("storedAt");

-- CreateIndex
CREATE INDEX "WaMessageSearchDocument_redactedAt_idx" ON "WaMessageSearchDocument"("redactedAt");

-- CreateIndex
CREATE INDEX "WaMessageMention_mentionedWid_idx" ON "WaMessageMention"("mentionedWid");

-- CreateIndex
CREATE UNIQUE INDEX "WaMessageMention_searchDocumentId_mentionedWid_key" ON "WaMessageMention"("searchDocumentId", "mentionedWid");

-- CreateIndex
CREATE INDEX "FlowPrompt_flowSessionId_stepId_status_idx" ON "FlowPrompt"("flowSessionId", "stepId", "status");

-- CreateIndex
CREATE INDEX "FlowPrompt_purpose_subjectId_status_idx" ON "FlowPrompt"("purpose", "subjectId", "status");

-- CreateIndex
CREATE INDEX "FlowPrompt_status_expiresAt_idx" ON "FlowPrompt"("status", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "FlowPromptMessage_pollWaMsgId_key" ON "FlowPromptMessage"("pollWaMsgId");

-- CreateIndex
CREATE INDEX "FlowPromptMessage_flowPromptId_idx" ON "FlowPromptMessage"("flowPromptId");

-- CreateIndex
CREATE INDEX "FlowPromptMessage_chatId_idx" ON "FlowPromptMessage"("chatId");

-- CreateIndex
CREATE INDEX "FlowPromptMessage_messageKind_idx" ON "FlowPromptMessage"("messageKind");

-- CreateIndex
CREATE INDEX "FlowPromptVote_flowPromptId_voterWid_idx" ON "FlowPromptVote"("flowPromptId", "voterWid");

-- CreateIndex
CREATE INDEX "FlowPromptVote_flowPromptMessageId_idx" ON "FlowPromptVote"("flowPromptMessageId");

-- CreateIndex
CREATE INDEX "FlowPromptVote_voterWid_idx" ON "FlowPromptVote"("voterWid");

-- CreateIndex
CREATE UNIQUE INDEX "FlowPromptVote_flowPromptMessageId_voterWid_key" ON "FlowPromptVote"("flowPromptMessageId", "voterWid");

-- CreateIndex
CREATE INDEX "ActionRateLimit_lastAttemptAt_idx" ON "ActionRateLimit"("lastAttemptAt");

-- CreateIndex
CREATE INDEX "ActionRateLimit_runtimeBindingId_actorWid_action_createdAt_idx" ON "ActionRateLimit"("runtimeBindingId", "actorWid", "action", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ActionRateLimit_runtimeBindingId_actorWid_action_scopeKey_key" ON "ActionRateLimit"("runtimeBindingId", "actorWid", "action", "scopeKey");

-- CreateIndex
CREATE UNIQUE INDEX "OutboxMessage_dedupeKey_key" ON "OutboxMessage"("dedupeKey");

-- CreateIndex
CREATE INDEX "OutboxMessage_runtimeBindingId_status_createdAt_idx" ON "OutboxMessage"("runtimeBindingId", "status", "createdAt");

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
ALTER TABLE "WhatsAppSession" ADD CONSTRAINT "WhatsAppSession_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RuntimeBinding" ADD CONSTRAINT "RuntimeBinding_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RuntimeBinding" ADD CONSTRAINT "RuntimeBinding_whatsAppSessionId_fkey" FOREIGN KEY ("whatsAppSessionId") REFERENCES "WhatsAppSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RuntimeBindingConfig" ADD CONSTRAINT "RuntimeBindingConfig_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RuntimeSetting" ADD CONSTRAINT "RuntimeSetting_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaIdentityAlias" ADD CONSTRAINT "WaIdentityAlias_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES "WaIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OwnerOtpSession" ADD CONSTRAINT "OwnerOtpSession_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OwnerOtpSession" ADD CONSTRAINT "OwnerOtpSession_requesterIdentityId_fkey" FOREIGN KEY ("requesterIdentityId") REFERENCES "WaIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OwnerOnboardingBlock" ADD CONSTRAINT "OwnerOnboardingBlock_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OwnerOnboardingBlock" ADD CONSTRAINT "OwnerOnboardingBlock_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES "WaIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OwnerOnboardingBlock" ADD CONSTRAINT "OwnerOnboardingBlock_blockedByIdentityId_fkey" FOREIGN KEY ("blockedByIdentityId") REFERENCES "WaIdentity"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OwnerOnboardingBlock" ADD CONSTRAINT "OwnerOnboardingBlock_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "OwnerOtpSession"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Subowner" ADD CONSTRAINT "Subowner_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Subowner" ADD CONSTRAINT "Subowner_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES "WaIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Subowner" ADD CONSTRAINT "Subowner_grantedByIdentityId_fkey" FOREIGN KEY ("grantedByIdentityId") REFERENCES "WaIdentity"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OtpToken" ADD CONSTRAINT "OtpToken_createdByIdentityId_fkey" FOREIGN KEY ("createdByIdentityId") REFERENCES "WaIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OtpToken" ADD CONSTRAINT "OtpToken_claimedByIdentityId_fkey" FOREIGN KEY ("claimedByIdentityId") REFERENCES "WaIdentity"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Scope" ADD CONSTRAINT "Scope_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Scope" ADD CONSTRAINT "Scope_parentScopeId_fkey" FOREIGN KEY ("parentScopeId") REFERENCES "Scope"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Scope" ADD CONSTRAINT "Scope_createdByIdentityId_fkey" FOREIGN KEY ("createdByIdentityId") REFERENCES "WaIdentity"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupRegistry" ADD CONSTRAINT "GroupRegistry_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupDiscoverySuppression" ADD CONSTRAINT "GroupDiscoverySuppression_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupCommunityMetadata" ADD CONSTRAINT "GroupCommunityMetadata_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "GroupRegistry"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CommunityInheritancePolicy" ADD CONSTRAINT "CommunityInheritancePolicy_communityGroupId_fkey" FOREIGN KEY ("communityGroupId") REFERENCES "GroupRegistry"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CommunityInheritancePolicy" ADD CONSTRAINT "CommunityInheritancePolicy_communityScopeId_fkey" FOREIGN KEY ("communityScopeId") REFERENCES "Scope"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IdentityAccessRecord" ADD CONSTRAINT "IdentityAccessRecord_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IdentityAccessRecord" ADD CONSTRAINT "IdentityAccessRecord_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES "WaIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IdentityAccessRecord" ADD CONSTRAINT "IdentityAccessRecord_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IdentityAccessRecord" ADD CONSTRAINT "IdentityAccessRecord_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "GroupRegistry"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScopeGroup" ADD CONSTRAINT "ScopeGroup_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScopeGroup" ADD CONSTRAINT "ScopeGroup_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "GroupRegistry"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupCapabilitySnapshot" ADD CONSTRAINT "GroupCapabilitySnapshot_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "GroupRegistry"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PluginInstance" ADD CONSTRAINT "PluginInstance_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PluginIdentityConfig" ADD CONSTRAINT "PluginIdentityConfig_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PluginIdentityConfig" ADD CONSTRAINT "PluginIdentityConfig_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES "WaIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PluginIdentityConfig" ADD CONSTRAINT "PluginIdentityConfig_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PluginQuotaUsage" ADD CONSTRAINT "PluginQuotaUsage_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PluginQuotaUsage" ADD CONSTRAINT "PluginQuotaUsage_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES "WaIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PluginQuotaUsage" ADD CONSTRAINT "PluginQuotaUsage_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssistantThread" ADD CONSTRAINT "AssistantThread_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssistantThread" ADD CONSTRAINT "AssistantThread_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssistantThreadMessage" ADD CONSTRAINT "AssistantThreadMessage_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssistantThreadMessage" ADD CONSTRAINT "AssistantThreadMessage_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssistantThreadMessage" ADD CONSTRAINT "AssistantThreadMessage_threadId_fkey" FOREIGN KEY ("threadId") REFERENCES "AssistantThread"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssistantThreadMessage" ADD CONSTRAINT "AssistantThreadMessage_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "AssistantThreadMessage"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LanguagePackInstallation" ADD CONSTRAINT "LanguagePackInstallation_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LocalePreference" ADD CONSTRAINT "LocalePreference_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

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
ALTER TABLE "FlowSession" ADD CONSTRAINT "FlowSession_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FlowSession" ADD CONSTRAINT "FlowSession_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MenuOption" ADD CONSTRAINT "MenuOption_flowSessionId_fkey" FOREIGN KEY ("flowSessionId") REFERENCES "FlowSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaMessage" ADD CONSTRAINT "WaMessage_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WhatsAppAccountArchiveReceipt" ADD CONSTRAINT "WhatsAppAccountArchiveReceipt_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WhatsAppAccountArchiveReceipt" ADD CONSTRAINT "WhatsAppAccountArchiveReceipt_firstRuntimeBindingId_fkey" FOREIGN KEY ("firstRuntimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WhatsAppAccountProcessingReceipt" ADD CONSTRAINT "WhatsAppAccountProcessingReceipt_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WhatsAppAccountProcessingReceipt" ADD CONSTRAINT "WhatsAppAccountProcessingReceipt_firstRuntimeBindingId_fkey" FOREIGN KEY ("firstRuntimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RuntimeLease" ADD CONSTRAINT "RuntimeLease_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RuntimeLease" ADD CONSTRAINT "RuntimeLease_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaMessageMedia" ADD CONSTRAINT "WaMessageMedia_waMessageId_fkey" FOREIGN KEY ("waMessageId") REFERENCES "WaMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaMessageMedia" ADD CONSTRAINT "WaMessageMedia_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaChat" ADD CONSTRAINT "WaChat_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaChat" ADD CONSTRAINT "WaChat_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "GroupRegistry"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaMessageSearchDocument" ADD CONSTRAINT "WaMessageSearchDocument_waMessageId_fkey" FOREIGN KEY ("waMessageId") REFERENCES "WaMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaMessageSearchDocument" ADD CONSTRAINT "WaMessageSearchDocument_runtimeBindingId_chatId_fkey" FOREIGN KEY ("runtimeBindingId", "chatId") REFERENCES "WaChat"("runtimeBindingId", "chatId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaMessageMention" ADD CONSTRAINT "WaMessageMention_searchDocumentId_fkey" FOREIGN KEY ("searchDocumentId") REFERENCES "WaMessageSearchDocument"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FlowPrompt" ADD CONSTRAINT "FlowPrompt_flowSessionId_fkey" FOREIGN KEY ("flowSessionId") REFERENCES "FlowSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FlowPromptMessage" ADD CONSTRAINT "FlowPromptMessage_flowPromptId_fkey" FOREIGN KEY ("flowPromptId") REFERENCES "FlowPrompt"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FlowPromptVote" ADD CONSTRAINT "FlowPromptVote_flowPromptId_fkey" FOREIGN KEY ("flowPromptId") REFERENCES "FlowPrompt"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FlowPromptVote" ADD CONSTRAINT "FlowPromptVote_flowPromptMessageId_fkey" FOREIGN KEY ("flowPromptMessageId") REFERENCES "FlowPromptMessage"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_actorIdentityId_fkey" FOREIGN KEY ("actorIdentityId") REFERENCES "WaIdentity"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "GroupRegistry"("id") ON DELETE SET NULL ON UPDATE CASCADE;

