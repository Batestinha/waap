import { AccountPluginIdentityAccess } from '../../platform/pluginRuntime/runtime/pluginIdentityAccess';
import type { ScopeClockContext } from '../../platform/governance/scopes/scopeClock';
import { createPluginGroupTimezoneResolver } from '../../platform/pluginRuntime/runtime/pluginGroupTimezones';
import { basename, extname } from 'node:path';
import { z } from 'zod';
import {
  OutboxDeliveryClass,
  PluginRuntimeActivationState,
  PluginRuntimeConsumerKind,
  Prisma,
  type PrismaClient,
  WhatsAppProviderLinkStatus,
  WhatsAppSessionState
} from '@prisma/client';
import { loadConfigWithDbOverrides, RuntimeConfigService } from '../../platform/config/configModel';
import { loadRuntimeEnv } from '../../platform/config/env';
import {
  assertExplicitAccountRuntimeIdentity,
  resolveRuntimeAdminTokenForStartup
} from '../../platform/config/runtimeConfig';
import { ensureRuntimeBinding } from '../../platform/tenancy/accountTenant';
import { logger } from '../../platform/logging/logger';
import { createServer, defaultRuntimeStatus, type RuntimeAdminActionRegistry, type RuntimeStatus } from './httpServer';
import {
  createSingleFlightRuntimeReadinessReconciler,
  runtimeReadinessIdentityIsCurrent,
  runtimeStatusSnapshot
} from './runtimeStatusSnapshot';
import { executeCommunitySubgroupLinkProbeAction } from './communitySubgroupLinkProbeAction';
import { executeCommunitySubgroupLinkRearmAction } from './communitySubgroupLinkRearmAction';
import { provisionRuntimeCommunitySubgroup } from './communitySubgroupProvisioning';
import { OutboxService } from '../../platform/outbox/outboxService';
import {
  createOutboxDeliveryQueue,
  createOutboxDeliveryWorker,
  createOutboxWakeCallback,
  enqueueOutboxWakeIfNeeded,
  getOutboxQueueName
} from '../../platform/outbox/outboxDeliveryQueue';
import { createRuntimeTransport } from '../../platform/transport/factory';
import {
  mentionsFromWids,
  type NormalizedMessage,
  type NormalizedParticipantChangeEvent,
  quotedMessageIdFromQuotePolicy,
  requiredQuotePolicy,
  type TransportAdapter,
  type TransportFile,
  type TransportReadyInfo,
  type TransportStatusSnapshot
} from '../../platform/transport/transportTypes';
import { CommandRouter } from '../../adminBot/router/commandRouter';
import { CommandGuard } from '../../adminBot/router/commandGuard';
import { commandResponseText, executeParsedCommand, routeReplyOrCommand } from '../../adminBot/router/replyRouter';
import { parseCommand } from '../../adminBot/router/commandParser';
import { coreFlowControlCommand } from '../../platform/commands/reservedCommands';
import { PrivateManagedTargetFlow } from '../../adminBot/router/privateManagedTargetFlow';
import { HelpNavigationPrompt } from '../../adminBot/router/helpNavigationPrompt';
import {
  privateManagedTargetLabels,
  PrivateManagedTargetResolver,
  type PrivateManagedTarget
} from '../../adminBot/router/privateManagedTargetResolver';
import { createJobQueue, createAssistantContinuationQueue, enqueuePluginJob } from '../../platform/jobs/queue';
import { createBotJobWorker } from '../../platform/jobs/botJobProcessor';
import { recoverStartupJobs } from '../../platform/jobs/startupRecovery';
import { registerHelpCommand, resolveHelpPrincipals } from '../../adminBot/router/help';
import { buildHelpCatalog } from '../../adminBot/router/helpCatalog';
import { assertHelpCoverage } from '../../adminBot/router/helpCoverage';
import { OWNER_ONBOARDING_DECISION_PURPOSE, OwnerManager } from '../../platform/governance/owners/ownerManager';
import { registerOwnerCommands } from '../../adminBot/commands/ownerCommands';
import { SubownerManager } from '../../platform/governance/subowners/subownerManager';
import { registerSubownerCommands } from '../../adminBot/commands/subownerCommands';
import { PermissionManager } from '../../platform/governance/permissions/permissionManager';
import { registerPermissionCommands } from '../../adminBot/commands/permissionCommands';
import { AccountManager } from '../../platform/governance/accounts/accountManager';
import { registerAccountCommands } from '../../adminBot/commands/accountCommands';
import { GroupManager, type GroupScopeCoveredEvent } from '../../platform/governance/groups/groupManager';
import {
  markDismantledGroupsLeftForArchiveLineage,
  type DismantleManagedGroupResult
} from '../../platform/governance/groups/groupLifecycle';
import {
  dismantleCommunityWithArchiveReplay,
  dismantleManagedGroupWithArchiveReplay
} from '../../platform/governance/groups/groupDismantleRunner';
import { registerGroupCommands } from '../../adminBot/commands/groupCommands';
import { ScopeManager } from '../../platform/governance/scopes/scopeManager';
import { registerScopeCommands } from '../../adminBot/commands/scopeCommands';
import { AuditService, registerAuditCommands } from '../../platform/audit';
import { OpsService, registerOpsCommands } from '../../platform/operations';
import { PluginManager } from '../../platform/pluginRuntime/manager/pluginManager';
import { createDurablePluginRemovalCoordinator } from '../../platform/pluginRuntime/manager/pluginRemovalState';
import { registerPluginCommands } from '../../adminBot/commands/pluginCommands';
import { registerChatArchiveCommands } from '../../adminBot/commands/chatArchiveCommands';
import { BUNDLED_PLUGIN_SOURCES } from '../../platform/pluginRuntime/registry';
import { pluginLoadPolicyFromConfig, pluginManagerOptionsFromConfig } from '../../platform/pluginRuntime/manager/pluginConfig';
import { PluginRuntimeLoader } from '../../platform/pluginRuntime/manager/pluginRuntimeLoader';
import { installedOfficialCatalogPluginSources } from '../../platform/pluginRuntime/manager/officialCatalogRuntime';
import { migrateOfficialPluginIds } from '../../platform/pluginRuntime/manager/officialPluginIdMigration';
import type { PluginAction } from '../../platform/pluginRuntime/runtime/pluginActionTypes';
import { PluginActionExecutor } from '../../platform/pluginRuntime/runtime/pluginActionExecutor';
import {
  formatGroupFallbackMentionText,
  normalizeGroupFallbackMentionWids,
  textDocumentGroupFallbackKey
} from '../../platform/pluginRuntime/runtime/groupFallbackFormatting';
import {
  assertNativeControlTargetsExcludeBot,
  nativeControlById,
  nativeControlByRuntimeActionId,
  parseNativeControlValue
} from '../../platform/whatsappControls/nativeControls';
import { groupLiveDetail } from './groupLiveDetail';
import { createPluginCommunityOperations } from '../../platform/pluginRuntime/runtime/pluginCommunityOperations';
import { createPluginDatabaseRegistry } from '../../platform/pluginRuntime/runtime/pluginDatabase';
import { PluginEventDispatcher } from '../../platform/pluginRuntime/runtime/pluginEventDispatcher';
import { resolvePluginParticipantIdentities } from '../../platform/pluginRuntime/runtime/pluginParticipantIdentity';
import { PluginExternalActionRegistry } from '../../platform/pluginRuntime/runtime/pluginExternalActionRegistry';
import { PluginServiceRegistry } from '../../platform/pluginRuntime/runtime/pluginServiceRegistry';
import { workflowAuthorizer } from '../../platform/workflows/authorization';
import type { PluginRuntimeContext } from '../../platform/pluginRuntime/runtime/pluginRuntimeContext';
import { PluginScopeResolver } from '../../platform/pluginRuntime/runtime/pluginScopeResolver';
import {
  PluginRuntimeActivationSession,
  createPluginRuntimeActivationRequester
} from '../../platform/pluginRuntime/runtime/pluginRuntimeActivationSession';
import { reconcilePluginOwnedDataAtRuntimeStartup } from '../../platform/pluginRuntime/runtime/pluginOwnedDataStartupReconciler';
import { RuntimeIngressDrain } from '../../platform/pluginRuntime/runtime/runtimeIngressDrain';
import { runPluginRuntimeStartupAfterIdentityVerification } from '../../platform/pluginRuntime/runtime/verifiedRuntimeStartup';
import { accountRuntimePluginConsumerKey } from '../../platform/pluginRuntime/runtime/pluginRuntimeRevisionService';
import { createRedisPluginEphemeralStoreFactory, type PluginEphemeralStore } from '../../platform/pluginRuntime/runtime/pluginEphemeralStore';
import { LocalPluginMediaStore } from '../../platform/pluginRuntime/runtime/pluginMediaStore';
import { PrismaPluginDataStore } from '../../platform/pluginRuntime/manager/pluginDataStore';
import type { PluginGroupDismantleSource } from '../../platform/pluginRuntime/types';
import { FlowEngine, type FlowPromptLock } from '../../adminBot/flows/flowEngine';
import { ContactCacheService } from '../../platform/governance/authz/contactCache';
import { IdentityAccessService } from '../../platform/governance/authz/accessPlanes';
import { PolicyEngine } from '../../platform/governance/authz/policyEngine';
import { KnownAccountService } from '../../platform/governance/authz/knownAccounts';
import {
  messageWithActor,
  requireStableIdentityAddress,
  resolveMessageActor,
  type MessageActor
} from '../../platform/identity/messageActor';
import { IdentityAddressService } from '../../platform/identity/identityAddressService';
import { MessageLedger } from '../../platform/transport/messageLedger';
import { WhatsAppAccountRoutingService } from '../../platform/whatsapp/accountRouting';
import { admitInboundMessage } from './inboundMessageAdmission';
import { messageMentionsIdentity } from './botIdentityEnvelope';
import {
  ARCHIVE_RETENTION_SWEEP_INTERVAL_MS,
  runArchiveRetentionSweep
} from './archiveRetention';
import {
  ChatArchiveAccessService,
  ChatArchiveExportService,
  ChatArchiveService,
  createChatArchiveTransport,
  LocalChatArchiveMediaStore,
  type ChatArchiveEligibleWriteResult,
  type ChatArchiveExportFormat,
  type ChatArchiveReplayResult
} from '../../platform/chatArchive';
import { PrismaAuditLogger } from '../../platform/audit/auditLog';
import { prisma } from '../../platform/db/prisma';
import { I18nService, registerLanguageCommands } from '../../platform/i18n';
import { scheduleContactRefresh } from '../../platform/jobs/contactRefresh';
import { assertContainerRuntime } from '../../platform/runtime/containerRuntime';
import {
  AssistantRunRegistry,
  MemoryAssistantAmbientContextStore,
  PrismaAssistantThreadStore,
  isAssistantHelpQuery,
  parseAssistantConfig,
  projectAssistantHelpSnapshot,
  rememberOutboundAssistantThreadMessage,
  resolveAssistantQuoteThread,
  type AssistantAmbientMessageRecord,
  type AssistantChatSurface,
  type AssistantInvocationKind,
  type AssistantTool
} from '../../platform/nlAssistant';
import { assistantManifest } from '../../plugins/official/nl-assistant/manifest';
import { askAssistant, askAssistantHelp } from '../../plugins/official/nl-assistant/service';
import { cancelPendingAssistantToolApprovals } from '../../plugins/official/nl-assistant/execution';
import { explainManagedAssistantAccess } from '../../plugins/official/nl-assistant/accessPolicy';
import { selectPrivateAssistantManagedTarget } from './privateAssistantTargetSelection';
import { PrivateAssistantScopeFlow } from './privateAssistantScopeFlow';
import { adoptEventLifecycle } from '../../plugins/official/community-events/adoption';
import { cancelEventLifecycle } from '../../plugins/official/community-events/cancellation';
import { replayInitialEventCalendarHint } from './eventCalendarHintReplay';
import { publishEventCalendarFromOperator } from './eventCalendarPublication';
import { recoverEventJobs } from '../../plugins/official/community-events/hooks';
import { EVENTS_JOBS, EVENTS_PLUGIN_ID } from '../../plugins/official/community-events/manifest';
import {
  enqueueEventPreCreateProvisioningRecovery,
  resumeEventProvisioningFromOperator
} from '../../plugins/official/community-events/provisioningRecovery';
import {
  replaceRejectedEventChildFromOperator
} from '../../plugins/official/community-events/legacyChildReplacement';
import {
  eventsDatabase,
  getEvent,
  getEventRequiredCreatorReference,
  retryEventArtifactDeletionCleanup
} from '../../plugins/official/community-events/store';
import { requireOfficialCommandRuntime } from '../../plugins/official/shared';
import { parseSendGroupHistoryConfig } from '../../plugins/official/send-group-history/config';
import { deliverConfiguredGroupHistoryManually } from './sendGroupHistoryManualDelivery';
import { addressBookSyncManifest } from '../../plugins/official/address-book-sync/manifest';
import { parseAddressBookSyncConfig, type AddressBookSyncConfig } from '../../plugins/official/address-book-sync/config';
import {
  ADDRESS_BOOK_SYNC_PLUGIN_ID,
  planAddressBookSync
} from '../../plugins/official/address-book-sync/sync';
import {
  findAddressBookSyncRepairCandidates,
  planAddressBookSyncRepairs
} from '../../plugins/official/address-book-sync/repair';
import type { PluginCommandExecutionInput, PluginCommandExecutionResult } from '../../platform/pluginRuntime/runtime/pluginCommandExecution';
import type {
  PluginCancellationRegistration,
  PluginCommandContext,
  PluginExternalActionRegistrationContext,
  PluginServiceRegistrationContext
} from '../../platform/pluginRuntime/types';
import { executeVerifiedAdminRoleMutation, type AdminRoleOperation } from './adminRoleMutation';
import { replayTargetChats } from './chatArchiveReplayTargets';
import { cleanWhatsAppAccountDisplayName, formattedPhoneNumber } from '../../platform/whatsapp/accountService';
import { piwigoGalleryCallbackOidcConfigFromAppConfig } from '../../platform/integrations/piwigoGalleryCallback/config';
import { PrismaPiwigoGalleryCallbackReceiptStore } from '../../platform/integrations/piwigoGalleryCallback/receiptStore';
import { PiwigoGalleryCallbackService } from '../../platform/integrations/piwigoGalleryCallback/service';
import { PiwigoGalleryCallbackTokenVerifier } from '../../platform/integrations/piwigoGalleryCallback/tokenVerifier';
import { topomareRegistrationLinkOidcConfigFromAppConfig } from '../../platform/integrations/topomareRegistrationLink/config';
import { TopomareRegistrationLinkService } from '../../platform/integrations/topomareRegistrationLink/service';
import { topomareMfaWhatsappConfigFromAppConfig } from '../../platform/integrations/topomareMfaWhatsapp/config';
import { PrismaTopomareMfaWhatsappReceiptStore } from '../../platform/integrations/topomareMfaWhatsapp/receiptStore';
import { loadTopomareMfaReleaseBinding } from '../../platform/integrations/topomareMfaWhatsapp/releaseReceipt';
import {
  hasTopomareMfaWhatsappAuthoritativeAccountIdentity,
  isTopomareMfaWhatsappTransportReady,
  TopomareMfaWhatsappService
} from '../../platform/integrations/topomareMfaWhatsapp/service';

const SEND_GROUP_HISTORY_PLUGIN_ID = 'official.send-group-history';
const COMMUNITY_PERMANENT_MEMBER_TAG_PLUGIN_ID = 'official.community-permanent-member-tag';
const COMMUNITY_MEMBER_TAG_RECONCILE_JOB = 'reconcile-covered-groups';
const ADDRESS_BOOK_SYNC_BACKFILL_RESULT_LIMIT = 200;
const PRIMARY_TRANSPORT_PROVIDER_REFRESH_INTERVAL_MS = 10_000;
const GROUP_CAPABILITY_REFRESH_INTERVAL_MS = 60_000;
const GROUP_PARTICIPANT_REFRESH_INTERVAL_MS = 15 * 60 * 1000;
const OBJECT_STATE_ARCHIVE_RECOVERY_INTERVAL_MS = 30_000;
const OBJECT_STATE_ARCHIVE_RECOVERY_BATCH_SIZE = 250;
const GROUP_PARTICIPANT_SYNC_ACTIONS = new Set<NormalizedParticipantChangeEvent['action']>([
  'join',
  'leave',
  'add',
  'remove',
  'promote',
  'demote'
]);

type RuntimePluginCancellationRegistration = PluginCancellationRegistration & {
  pluginId: string;
};

let startupPluginRuntimeActivation: PluginRuntimeActivationSession | undefined;

async function main(): Promise<void> {
  assertContainerRuntime('Bot instance runtime', 'managed account runtime or docker compose up bot with explicit account env');
  const loadedEnv = loadRuntimeEnv().env;
  assertExplicitAccountRuntimeIdentity(loadedEnv);
  const config = await loadConfigWithDbOverrides({
    ...loadedEnv,
    BOT_INTERNAL_ADMIN_TOKEN: resolveRuntimeAdminTokenForStartup(loadedEnv)
  });
  await ensureRuntimeBinding(prisma, config.RUNTIME_BINDING_ID, config.WHATSAPP_SESSION_ID, config.WHATSAPP_ACCOUNT_ID);
  const runtimeConfig = new RuntimeConfigService(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
  const identityAddresses = new IdentityAddressService(prisma, config.WA_PRIMARY_TRANSPORT_PROVIDER, logger);
  const runtimeTransport = createRuntimeTransport(config, {
    methodPolicy: await runtimeConfig.providerMethodPolicy(),
    groupControlPolicy: () => runtimeConfig.cachedGroupControlGovernorPolicy(),
    identityAddresses
  });
  identityAddresses.bindSource(runtimeTransport);
  const chatArchive = new ChatArchiveService(prisma, config.WHATSAPP_ACCOUNT_ID, {
    mediaStore: new LocalChatArchiveMediaStore(config.MEDIA_STORAGE_DIR),
    runtimeBindingId: config.RUNTIME_BINDING_ID,
    archiveShadowStore: runtimeTransport,
    identityAddresses
  });
  const transport: TransportAdapter = createChatArchiveTransport(runtimeTransport, {
    archive: chatArchive,
    policy: () => runtimeConfig.cachedChatArchivePolicy(config)
  });

  const pluginMediaStore = new LocalPluginMediaStore({
    rootDir: config.MEDIA_STORAGE_DIR,
    transport,
    logger
  });
  const queue = createJobQueue(config);
  const assistantContinuationQueue = createAssistantContinuationQueue(config);
  const outboxQueue = createOutboxDeliveryQueue(config);
  const outbox = new OutboxService(
    prisma,
    new PrismaAuditLogger(prisma),
    config.RUNTIME_BINDING_ID,
    { wake: createOutboxWakeCallback(outboxQueue) }
  );
  const i18n = new I18nService({ db: prisma, whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID });
  const chatArchiveAccess = new ChatArchiveAccessService(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
  const chatArchiveExporter = new ChatArchiveExportService(chatArchive, chatArchiveAccess);
  await migrateOfficialPluginIds(prisma, {
    pluginDatabaseDir: config.PLUGIN_DATABASE_DIR,
    whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID
  });
  await i18n.refreshSourceBackedLanguagePacks({ allAccounts: true });
  await i18n.loadInstalledLanguagePacks();
  const activePluginRuntime = await PluginRuntimeActivationSession.begin({
    db: prisma,
    consumerKey: accountRuntimePluginConsumerKey(config.RUNTIME_BINDING_ID),
    consumerKind: PluginRuntimeConsumerKind.ACCOUNT_RUNTIME,
    runtimeBindingId: config.RUNTIME_BINDING_ID,
    whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID,
    logger
  });
  startupPluginRuntimeActivation = activePluginRuntime;
  const officialCatalogPlugins = await installedOfficialCatalogPluginSources(prisma);
  const pluginRuntime = await new PluginRuntimeLoader({
    db: prisma,
    bundledPlugins: [...BUNDLED_PLUGIN_SOURCES, ...officialCatalogPlugins],
    policy: pluginLoadPolicyFromConfig(config)
  }).loadPlugins();
  const loadedPlugins = pluginRuntime.plugins;
  const loadedPluginManifests = loadedPlugins.map((plugin) => plugin.manifest);
  const pluginManager = new PluginManager(
    prisma,
    loadedPluginManifests,
    new PrismaAuditLogger(prisma),
    {
      ...pluginManagerOptionsFromConfig(config),
      runtimeBindingId: config.RUNTIME_BINDING_ID,
      runtimePluginSources: pluginRuntime.pluginRecords,
      runSourceBackedDataMigrations: true,
      coordinatePluginRemoval: createDurablePluginRemovalCoordinator(prisma),
      requestRuntimeActivation: createPluginRuntimeActivationRequester({ db: prisma })
    }
  );
  await pluginManager.prepareSourceBackedDatabases();
  for (const manifest of loadedPluginManifests) {
    i18n.registerDefaultCatalog(i18n.getDefaultLocale(), manifest.messageNamespace, manifest.defaultMessages);
  }
  const router = new CommandRouter(
    new CommandGuard(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID),
    new PrismaAuditLogger(),
    true,
    i18n,
    identityAddresses
  );
  const ownerManager = new OwnerManager(config, prisma, new PrismaAuditLogger(prisma), i18n, identityAddresses);
  const subownerManager = new SubownerManager(prisma, new PrismaAuditLogger(prisma), config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
  const permissionManager = new PermissionManager(prisma, new PrismaAuditLogger(prisma), config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
  const accountManager = new AccountManager(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
  let pluginEventDispatcher: PluginEventDispatcher | undefined;
  const dispatchGroupScopeCovered = async (event: GroupScopeCoveredEvent) => {
    await pluginEventDispatcher?.dispatchGroupScopeCovered({
      scopeId: event.scopeId,
      groupId: event.groupId,
      groupWid: event.groupWid,
      ...(event.groupDisplayName ? { groupDisplayName: event.groupDisplayName } : {}),
      managementMode: event.managementMode,
      source: event.source,
      communityGroupWid: event.communityGroupWid,
      linkedParentChatId: event.linkedParentChatId,
      previousEnrollmentStatus: event.previousEnrollmentStatus,
      newEnrollmentStatus: event.newEnrollmentStatus,
      previousManagementMode: event.previousManagementMode,
      newManagementMode: event.newManagementMode
    });
  };
  const groupManager = new GroupManager(prisma, new PrismaAuditLogger(prisma), config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID, {
    onGroupScopeCovered: dispatchGroupScopeCovered
  });
  const pluginCommunityOperations = createPluginCommunityOperations({
    db: prisma,
    whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID,
    runtimeBindingId: config.RUNTIME_BINDING_ID,
    config,
    runtimeConfig,
    groups: groupManager,
    transport,
    identityAddresses,
    chatArchive
  });
  const scopeManager = new ScopeManager(prisma, config.WHATSAPP_ACCOUNT_ID);
  const auditService = new AuditService();
  const opsService = new OpsService(prisma, config.WHATSAPP_ACCOUNT_ID);
  const pluginPolicy = new PolicyEngine(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
  const explainPluginPermission = async (
    input: Parameters<NonNullable<PluginRuntimeContext['explainPermission']>>[0]
  ) => {
    const { actorIdentityId, targetIdentityId, ...permissionInput } = input;
    const targetAddress = targetIdentityId
      ? await identityAddresses.resolveStableIdentityById(targetIdentityId)
      : undefined;
    return pluginPolicy.explainIdentity({
      actorIdentityId,
      ...permissionInput,
      ...(targetAddress ? { targetWid: targetAddress.canonicalWid } : {})
    });
  };
  const pluginEphemeralStores = createRedisPluginEphemeralStoreFactory(config.REDIS_URL);
  const finalizeGroupDismantle = async (
    result: DismantleManagedGroupResult,
    source: PluginGroupDismantleSource
  ) => {
    await markDismantledGroupsLeftForArchiveLineage({ groups: groupManager, transport, result });
    await pluginEventDispatcher?.dispatchGroupDismantled({ result, source });
  };
  const runGroupDismantle = async (input: {
    chatId: string;
    scopeId?: string | undefined;
    source: PluginGroupDismantleSource;
  }) => {
    const result = await dismantleManagedGroupWithArchiveReplay({
      config,
      runtimeConfig,
      chatArchive,
      groups: groupManager,
      transport,
      identityAddresses,
      chatId: input.chatId,
      ...(input.scopeId ? { scopeId: input.scopeId } : {})
    });
    await pluginEventDispatcher?.dispatchGroupDismantled({ result, source: input.source });
    return result;
  };
  const runCommunityDismantle = async (input: {
    chatId: string;
    scopeId?: string | undefined;
    source: PluginGroupDismantleSource;
  }) => {
    const result = await dismantleCommunityWithArchiveReplay({
      config,
      runtimeConfig,
      chatArchive,
      groups: groupManager,
      transport,
      identityAddresses,
      chatId: input.chatId,
      ...(input.scopeId ? { scopeId: input.scopeId } : {})
    });
    await pluginEventDispatcher?.dispatchGroupDismantled({ result, source: input.source });
    return result;
  };
  const pluginActionExecutor = new PluginActionExecutor({
    transport,
    queue,
    audit: new PrismaAuditLogger(prisma),
    outbox,
    groups: groupManager,
    identityAddresses,
    afterGroupDismantle: finalizeGroupDismantle,
    dismantleManagedGroup: runGroupDismantle,
    dismantleCommunity: runCommunityDismantle,
    afterMessageSend: async (sent) => {
      if (sent.pluginId !== assistantManifest.pluginId || sent.action.type !== 'message.sendText') {
        return;
      }
      const messageId = sent.result.messageId?.trim();
      const sourceMessage = sent.sourceMessage;
      if (!messageId || !sourceMessage) {
        return;
      }
      const botWid = currentBotWid ?? await transport.getCurrentBotWid().catch(() => currentBotWid ?? 'unknown@system');
      const chatId = sent.result.deliveryChatId ??
        sent.result.privateDeliveryFallback?.chatId ??
        sent.result.remoteChatId ??
        sent.action.chatId;
      const quotedMessageId = sent.action.quotedMessageId ?? quotedMessageIdFromQuotePolicy(sent.action.quotePolicy);
      const assistantMessage: NormalizedMessage = {
        id: messageId,
        chatId,
        authorWid: botWid,
        senderWid: botWid,
        fromMe: true,
        timestamp: new Date(),
        type: 'chat',
        body: sent.action.text,
        hasMedia: false,
        links: [],
        ...(quotedMessageId ? { replyTo: { messageId: quotedMessageId } } : {}),
        mentions: [],
        context: chatId.endsWith('@g.us') ? 'group' : 'private'
      };
      await messageLedger.remember(assistantMessage).catch((error) => {
        logger.debug({ error, messageId, chatId }, 'Unable to remember outbound assistant message in ledger');
      });
      await rememberOutboundAssistantThreadMessage({
        store: assistantThreadStore,
        message: assistantMessage,
        source: 'plugin_action_send'
      }).catch((error) => {
        logger.debug({ error, messageId, chatId }, 'Unable to remember outbound assistant quote-thread message after send');
      });
    }
  });
  const assistantEphemeralStore = pluginEphemeralStores.create(assistantManifest.pluginId);
  const assistantThreadStore = new PrismaAssistantThreadStore(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
  const assistantAmbientStore = new MemoryAssistantAmbientContextStore();
  await assistantThreadStore.deleteExpired().catch((error) => {
    logger.warn({ error }, 'Unable to delete expired assistant thread graph rows');
    return 0;
  });
  const assistantRunRegistry = new AssistantRunRegistry();
  const resolveAssistantQuoteThreadForRuntime = (input: {
    scopeId: string;
    message: NormalizedMessage;
    actor: MessageActor;
    question: string;
  }) => resolveAssistantQuoteThread({
    ...input,
    store: assistantThreadStore
  });
  const resolveAssistantAmbientConversationForRuntime = async (
    input: Parameters<MemoryAssistantAmbientContextStore['resolve']>[0]
  ) => {
    const archivedMessages = await chatArchive.listMessages({
      chatId: input.message.chatId,
      fromMe: false,
      hasText: true,
      excludeCommandLike: true,
      includeCommunityRootGroups: true,
      until: new Date(input.message.timestamp.getTime() + 1),
      limit: input.maxMessages + 1,
      order: 'desc'
    }).catch((error) => {
      logger.warn({
        error,
        chatId: input.message.chatId,
        messageId: input.message.id
      }, 'Unable to load persisted assistant ambient messages');
      return [];
    });
    const supplementalRecords: AssistantAmbientMessageRecord[] = archivedMessages.flatMap((message) => {
      if (!message.authorWid || message.waMsgId === input.message.id) {
        return [];
      }
      return [{
        chatId: message.chatId,
        waMsgId: message.waMsgId,
        authorWid: message.authorWid,
        senderWid: message.authorWid,
        ...(message.authorIdentity?.identityId
          ? { authorIdentityId: message.authorIdentity.identityId }
          : {}),
        ...(message.authorIdentity?.displayName
          ? { authorDisplayName: message.authorIdentity.displayName }
          : {}),
        fromMe: message.fromMe,
        timestamp: message.timestamp.toISOString(),
        type: message.messageType,
        text: message.bodyText
      }];
    });
    return assistantAmbientStore.resolve({
      ...input,
      supplementalRecords
    });
  };
  const rememberAssistantQuoteThreadMessageForRuntime = async (input: {
    scopeId: string;
    message: NormalizedMessage;
    role: 'user' | 'assistant';
    actor?: MessageActor | undefined;
    text?: string | undefined;
    source: string;
    invocation?: AssistantInvocationKind | undefined;
    chatSurface?: AssistantChatSurface | undefined;
    storeText?: boolean | undefined;
  }) => {
    await assistantThreadStore.remember(input);
  };
  const pluginScopeResolver = new PluginScopeResolver(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
  const identityAccess = new IdentityAccessService(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID, config.WHATSAPP_SESSION_ID);
  const knownAccounts = new KnownAccountService(prisma, undefined, undefined, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
  const privateManagedTargetResolver = new PrivateManagedTargetResolver(
    prisma,
    identityAccess,
    pluginScopeResolver,
    config.RUNTIME_BINDING_ID
  );
  const assistantCatalog = {
    listManifests: () => loadedPluginManifests,
    enabledFor: (pluginId: string, scopeId: string) => pluginManager.isEnabled(pluginId, scopeId),
    configFor: async (pluginId: string, scopeId: string, actorIdentityId?: string | undefined) =>
      (await pluginManager.resolveConfig(pluginId, scopeId, actorIdentityId)).config
  };
  const buildScopedAssistantHelpSnapshot = async (input: {
    message: NormalizedMessage;
    actor: MessageActor;
    scopeId: string;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    surface: AssistantChatSurface;
  }) => {
    const actorAddress = requireStableIdentityAddress(input.actor);
    const actorIdentityId = actorAddress.identityId;
    const classification = await knownAccounts.classifyIdentity({
      identityId: actorIdentityId,
      transport,
      scopeId: input.scopeId,
      ...(input.groupId ? { groupId: input.groupId } : {})
    });
    if (!classification.known) {
      return undefined;
    }
    const locale = await i18n.resolveLocale({
      message: input.message,
      actor: input.actor,
      scopeId: input.scopeId
    });
    const principals = await resolveHelpPrincipals({
      db: prisma,
      whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID,
      runtimeBindingId: config.RUNTIME_BINDING_ID,
      actorIdentityId,
      accessPlanes: classification.accessPlanes
    });
    const botCapabilities = input.groupWid
      ? await transport.getGroupCapabilities(input.groupWid).catch(() => undefined)
      : undefined;
    const catalog = await buildHelpCatalog({
      commands: router.listCommands(),
      manifests: loadedPluginManifests,
      t: i18n.translator(locale.locale, locale.languagePackScopes),
      availability: {
        surface: input.surface,
        knownType: classification.type,
        accessPlanes: classification.accessPlanes,
        principals,
        actorIdentityId,
        scopeId: input.scopeId,
        ...(input.groupId ? { groupId: input.groupId } : {}),
        ...(input.groupWid ? { groupWid: input.groupWid } : {}),
        ...(botCapabilities ? { botCapabilities } : {}),
        catalog: assistantCatalog,
        explainPermission: (permissionInput) => pluginPolicy.explainIdentity(permissionInput),
        hasCurrentManagedGroupMembership: (membershipInput) =>
          identityAccess.hasCurrentManagedGroupMembershipForIdentity({
            identityId: membershipInput.actorIdentityId,
            ...(membershipInput.scopeId ? { scopeId: membershipInput.scopeId } : {}),
            ...(membershipInput.groupId ? { groupId: membershipInput.groupId } : {}),
            ...(membershipInput.groupWid ? { groupWid: membershipInput.groupWid } : {}),
            ...(membershipInput.mode ? { mode: membershipInput.mode } : {})
          })
      }
    });
    return projectAssistantHelpSnapshot(catalog);
  };
  const pluginDatabaseRegistries = new Set<ReturnType<typeof createPluginDatabaseRegistry>>();
  const pluginDatabaseRegistryById = new Map<string, ReturnType<typeof createPluginDatabaseRegistry>>();
  const databaseRegistryFor = (plugin: (typeof loadedPlugins)[number]) => {
    if ((plugin.manifest.databases ?? []).length === 0) {
      return undefined;
    }
    const existing = pluginDatabaseRegistryById.get(plugin.manifest.pluginId);
    if (existing) return existing;
    const registry = createPluginDatabaseRegistry({
        rootDir: config.PLUGIN_DATABASE_DIR,
        whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID,
        pluginId: plugin.manifest.pluginId,
        declarations: plugin.manifest.databases ?? [],
        logger
      });
    pluginDatabaseRegistries.add(registry);
    pluginDatabaseRegistryById.set(plugin.manifest.pluginId, registry);
    return registry;
  };
  pluginManager.setGroupTimezoneResolver(createPluginGroupTimezoneResolver({
    plugins: loadedPlugins,
    isEnabled: (pluginId, scopeId) => pluginManager.isEnabled(pluginId, scopeId),
    databasesFor: databaseRegistryFor
  }));
  const pluginServiceRegistry = new PluginServiceRegistry({
    pluginManager,
    identityAddresses,
    audit: new PrismaAuditLogger(prisma),
    logger,
    explainPermission: explainPluginPermission
  });
  const loadedPluginIds = new Set(loadedPlugins.map((plugin) => plugin.manifest.pluginId));
  const pluginExternalActionRegistry = new PluginExternalActionRegistry({
    pluginManager,
    isPluginLoaded: (pluginId) => loadedPluginIds.has(pluginId),
    audit: new PrismaAuditLogger(prisma),
    logger
  });
  const piwigoGalleryCallbackOidcConfig = piwigoGalleryCallbackOidcConfigFromAppConfig(config);
  const piwigoGalleryCallback = piwigoGalleryCallbackOidcConfig
    ? new PiwigoGalleryCallbackService({
        whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID,
        tokenVerifier: new PiwigoGalleryCallbackTokenVerifier(piwigoGalleryCallbackOidcConfig),
        receipts: new PrismaPiwigoGalleryCallbackReceiptStore(prisma),
        executeExternalAction: (actionId, body) => pluginExternalActionRegistry.execute(actionId, body),
        audit: new PrismaAuditLogger(prisma)
      })
    : undefined;
  const topomareRegistrationLinkOidcConfig =
    topomareRegistrationLinkOidcConfigFromAppConfig(config);
  const topomareRegistrationLink = topomareRegistrationLinkOidcConfig
    ? new TopomareRegistrationLinkService({
        config: topomareRegistrationLinkOidcConfig,
        tokenVerifier: new PiwigoGalleryCallbackTokenVerifier(
          topomareRegistrationLinkOidcConfig
        ),
        db: prisma
      })
    : undefined;
  const topomareMfaWhatsappConfig = topomareMfaWhatsappConfigFromAppConfig(config);
  const topomareMfaReleaseBinding = topomareMfaWhatsappConfig
    ? loadTopomareMfaReleaseBinding({
        config: topomareMfaWhatsappConfig,
        whatsAppSessionId: config.WHATSAPP_SESSION_ID,
        runtimeBindingId: config.RUNTIME_BINDING_ID,
        whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID,
        releaseEnvironment: loadedEnv
      })
    : undefined;
  const topomareMfaWhatsappReceipts = topomareMfaWhatsappConfig
    ? new PrismaTopomareMfaWhatsappReceiptStore(prisma)
    : undefined;
  if (topomareMfaWhatsappConfig && topomareMfaWhatsappReceipts) {
    await topomareMfaWhatsappReceipts.assertFingerprintKeyNamespace({
      whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID,
      fingerprintKeyNamespace: topomareMfaWhatsappConfig.fingerprintKeyNamespace,
      fingerprintKeyId: topomareMfaWhatsappConfig.fingerprintKeyId
    });
  }
  const topomareMfaWhatsapp = topomareMfaWhatsappConfig
    ? new TopomareMfaWhatsappService({
        whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID,
        whatsAppSessionId: config.WHATSAPP_SESSION_ID,
        runtimeBindingId: config.RUNTIME_BINDING_ID,
        config: topomareMfaWhatsappConfig,
        receipts: topomareMfaWhatsappReceipts!,
        identities: identityAddresses,
        // OTP text must bypass chat-archive capture while retaining the routed
        // transport's provider pinning, readiness checks, and stable send ID.
        transport: runtimeTransport,
        i18n,
        audit: new PrismaAuditLogger(prisma),
        releaseBinding: topomareMfaReleaseBinding!
      })
    : undefined;
  const topomareMfaWhatsappTransportReady = topomareMfaWhatsappConfig
    ? async (): Promise<boolean> => {
        const [status, account] = await Promise.all([
          runtimeTransport.getTransportStatus?.(),
          prisma.whatsAppAccount.findUnique({
            where: { id: config.WHATSAPP_ACCOUNT_ID },
            select: { identityId: true, wid: true, phoneNumber: true }
          })
        ]);
        return isTopomareMfaWhatsappTransportReady({
          status,
          matchesExpectedAccount: async (userWid) => Boolean(
            hasTopomareMfaWhatsappAuthoritativeAccountIdentity(account)
            && account
            && (await identityAddresses.matchConfiguredAccount(account, userWid)).ok
          )
        });
      }
    : undefined;
  const assistantPlatformContext = async () => {
    const [
      jobCounts,
      outboxJobCounts,
      outboxCounts,
      chatArchivePolicy,
      archivedMessages,
      scopeCount,
      managedGroupCount,
      enabledPluginInstances
    ] = await Promise.all([
      queue.getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed', 'paused')
        .catch((): Record<string, number> => ({})),
      outboxQueue.getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed', 'paused')
        .catch((): Record<string, number> => ({})),
      prisma.outboxMessage.groupBy({ by: ['status'], _count: { _all: true } }),
      runtimeConfig.chatArchivePolicy(config),
      prisma.waMessageSearchDocument.count({ where: { runtimeBindingId: config.RUNTIME_BINDING_ID, redactedAt: null } }),
      prisma.scope.count({ where: { whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID } }),
      prisma.groupRegistry.count({ where: { runtimeBindingId: config.RUNTIME_BINDING_ID } }),
      prisma.pluginInstance.count({ where: { enabled: true, scope: { whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID } } })
    ]);
    const outboxSummary = outboxCounts
      .map((row) => `${row.status.toLowerCase()}=${row._count._all}`)
      .join(' ') || 'none';
    return {
      summaries: [
        `generalQueue waiting=${Number(jobCounts.waiting ?? 0)} active=${Number(jobCounts.active ?? 0)} delayed=${Number(jobCounts.delayed ?? 0)} failed=${Number(jobCounts.failed ?? 0)} completed=${Number(jobCounts.completed ?? 0)} paused=${Number(jobCounts.paused ?? 0)}`,
        `outboxQueue waiting=${Number(outboxJobCounts.waiting ?? 0)} active=${Number(outboxJobCounts.active ?? 0)} delayed=${Number(outboxJobCounts.delayed ?? 0)} failed=${Number(outboxJobCounts.failed ?? 0)} completed=${Number(outboxJobCounts.completed ?? 0)} paused=${Number(outboxJobCounts.paused ?? 0)}`,
        `outbox ${outboxSummary}`,
        `chatArchive enabled=true documents=${archivedMessages} scopes=${chatArchivePolicy.scopeIds?.length ?? 0} scopePolicies=${Object.keys(chatArchivePolicy.scopePolicies ?? {}).length} retentionDays=${chatArchivePolicy.retentionDays ?? 'default'}`,
        `scopes total=${scopeCount} managedGroups=${managedGroupCount}`,
        `plugins enabledInstances=${enabledPluginInstances}`
      ]
    };
  };
  const flowEngine = new FlowEngine(
    transport,
    prisma,
    undefined,
    queue,
    config.RUNTIME_BINDING_ID,
    undefined,
    async ({ session, message, actor }) => {
      if (message) {
        const locale = await i18n.resolveLocale({
          message,
          actor,
          ...(session.scopeId ? { scopeId: session.scopeId } : {})
        });
        return i18n.translator(locale.locale, locale.languagePackScopes);
      }
      return i18n.translatorForIdentity(session.identityId, session.scopeId);
    },
    identityAddresses
  );
  flowEngine.configureWorkflowActions({
    manifests: () => loadedPluginManifests,
    enabled: (pluginId, scopeId) => pluginManager.isEnabled(pluginId, scopeId),
    services: pluginServiceRegistry,
    authorize: workflowAuthorizer({ explainPermission: explainPluginPermission, capabilitiesFor: (groupWid) => transport.getGroupCapabilities(groupWid) })
  });
  flowEngine.assistantContinuationQueue = assistantContinuationQueue;
  const executeAssistantToolPluginActions = async (input: {
        tool: AssistantTool;
        actorIdentityId: string;
        scopeId: string;
        groupId?: string | undefined;
        groupWid?: string | undefined;
        managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
        sourceMessage?: NormalizedMessage | undefined;
        actions: PluginAction[];
        signal?: AbortSignal | undefined;
      }) => {
        const ownerPluginId = input.tool.descriptor.pluginId ?? assistantManifest.pluginId;
        const manifest = loadedPluginManifests.find((candidate) => candidate.pluginId === ownerPluginId);
        if (!manifest) {
          throw new Error(`No manifest available for assistant tool plugin ${ownerPluginId}.`);
        }
        await pluginActionExecutor.executeMany({
          pluginId: ownerPluginId,
          manifest,
          scopeId: input.scopeId,
          actorIdentityId: input.actorIdentityId,
          ...(input.groupId ? { groupId: input.groupId } : {}),
          ...(input.groupWid ? { groupWid: input.groupWid } : {}),
          ...(input.managementMode ? { managementMode: input.managementMode } : {}),
          deliveryClass: OutboxDeliveryClass.INTERACTIVE,
          ...(input.sourceMessage ? { sourceMessage: input.sourceMessage } : {}),
          actions: input.actions,
          ...(input.signal ? { signal: input.signal } : {})
        });
      };
  const executeCommand = async (input: PluginCommandExecutionInput): Promise<PluginCommandExecutionResult> => {
    const command = parseCommand(input.body);
    if (!command) {
      throw new Error(`Assistant proposed an invalid command: ${input.body}`);
    }
    const message: NormalizedMessage = {
      ...input.message,
      id: `${input.message.id}:assistant-command:${command.namespace}:${command.subcommand ?? '*'}`,
      body: input.body,
      type: 'chat',
      hasMedia: false,
      links: [],
      mentions: mentionsFromWids(command.mentions, input.body)
    };
    const result = await executeParsedCommand({
      message,
      command,
      commandRouter: router,
      transport,
      ...(input.actor ? { actor: input.actor } : {}),
      outbox,
      queue,
      ...(input.scopeId ? { scopeId: input.scopeId } : {}),
      pluginActionExecutor,
      pluginManifests: loadedPluginManifests,
      dispatchResponse: input.dispatchResponse,
      ...(input.signal ? { signal: input.signal } : {})
    });
    const responseText = commandResponseText(result.response);
    return {
      commandBody: input.body,
      handled: result.handled,
      metadata: result.metadata,
      ...(result.scopeId ? { scopeId: result.scopeId } : {}),
      ...(result.groupId ? { groupId: result.groupId } : {}),
      ...(result.groupWid ? { groupWid: result.groupWid } : {}),
      ...(result.managementMode ? { managementMode: result.managementMode } : {}),
      ...(responseText ? { responseText } : {})
    };
  };
  const privateManagedTargetFlow = new PrivateManagedTargetFlow(
    flowEngine,
    async (input) => {
      await executeParsedCommand({
        message: input.message,
        command: input.command,
        actor: input.actor,
        privateManagedTargetId: input.privateManagedTargetId,
        scopeId: input.scopeId,
        commandRouter: router,
        transport,
        outbox,
        queue,
        pluginActionExecutor,
        pluginManifests: loadedPluginManifests
      });
    },
    i18n.translator('en')
  );
  const helpNavigationPrompt = new HelpNavigationPrompt(
    flowEngine,
    async (input) => {
      const result = await executeParsedCommand({
        message: input.message,
        command: input.command,
        actor: input.actor,
        ...(input.privateManagedTargetId
          ? { privateManagedTargetId: input.privateManagedTargetId }
          : {}),
        commandRouter: router,
        transport,
        outbox,
        queue,
        pluginActionExecutor,
        pluginManifests: loadedPluginManifests
      });
      if (result.privateManagedTargetSelection) {
        const locale = await i18n.resolveLocale({
          message: input.message,
          actor: input.actor
        });
        await privateManagedTargetFlow.start({
          message: input.message,
          actor: input.actor,
          command: input.command,
          selection: result.privateManagedTargetSelection,
          t: i18n.translator(locale.locale, locale.languagePackScopes)
        });
      }
    },
    config.RUNTIME_BINDING_ID,
    (identityId) => identityAddresses.resolveStableIdentityById(identityId)
  );
  const assistantTools: AssistantTool[] = [];
  pluginEventDispatcher = new PluginEventDispatcher({
    identityAccessFactory: (pluginId) => new AccountPluginIdentityAccess(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID, pluginId, config.TOPOMARE_OIDC_ISSUER),
    plugins: loadedPlugins,
    config,
    pluginManager,
    actionExecutor: pluginActionExecutor,
    scopeResolver: pluginScopeResolver,
    logger,
    audit: new PrismaAuditLogger(prisma),
    queue,
    i18n,
    flowEngine,
    executeCommand,
    commandInventory: () => router.listCommands(),
    assistantHelpSnapshotFor: buildScopedAssistantHelpSnapshot,
    assistantPlatformContext,
    assistantTools,
    assistantRunRegistry,
    resolveAssistantQuoteThread: resolveAssistantQuoteThreadForRuntime,
    resolveAssistantAmbientConversation: resolveAssistantAmbientConversationForRuntime,
    rememberAssistantQuoteThreadMessage: rememberAssistantQuoteThreadMessageForRuntime,
    sendAssistantStatusText: async (status) => {
      await transport.sendText(status.chatId, status.text, {
        ...(status.quotePolicy ? { quotePolicy: status.quotePolicy } : {}),
        ...(status.quotedMessageId ? { quotedMessageId: status.quotedMessageId } : {})
      });
    },
    sendText: (chatId, text, options) => transport.sendText(chatId, text, options),
    sendMedia: (chatId, file, options) => transport.sendMedia(chatId, file, options),
    deleteMessage: (messageId) => transport.deleteMessage(messageId),
    setGroupSubject: (chatId, subject) => groupManager.setGroupSubject(chatId, subject, transport),
    dataStoreFactory: (pluginId) => new PrismaPluginDataStore(pluginId, prisma, {
      whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID
    }),
    ephemeralStoreFactory: pluginEphemeralStores.create,
    mediaStoreFactory: (pluginId) => pluginMediaStore.forPlugin(pluginId),
    databaseRegistryFactory: databaseRegistryFor,
    services: pluginServiceRegistry,
    botCapabilitiesFor: (groupWid) => transport.getGroupCapabilities(groupWid),
    getGroupParticipants: (groupWid) => transport.getGroupParticipants(groupWid),
    getUserProfileNames: (wids) => transport.getUserProfileNames(wids),
    getAuthoritativeGroupParticipantSnapshot: (groupWid) => {
      if (!transport.getGroupParticipantSnapshot) {
        throw new Error('Authoritative whatsmeow group participant snapshots are unavailable.');
      }
      return transport.getGroupParticipantSnapshot(groupWid, { requiredProviderId: 'whatsmeow' });
    },
    getCurrentBotWid: async () => transport.getCurrentBotWid().catch(() => undefined),
    transportProviderReady: async (providerId) => {
      const status = await transport.getTransportStatus?.();
      return status?.components.some((component) =>
        component.providerId === providerId && component.ready
      ) ?? false;
    },
    isKnownContact: (wid) => transport.isKnownContact(wid),
      pollVoteReadbackFor: (pollWaMsgId, options) => transport.getPollVotes(pollWaMsgId, options),
    releasePollSendReceipt: (chatId, idempotencyKey, historyHoldOwner) => {
      if (!transport.releasePollSendReceipt) {
        throw new Error('Authoritative whatsmeow poll history release is unavailable.');
      }
      return transport.releasePollSendReceipt(chatId, idempotencyKey, historyHoldOwner, {
        requiredProviderId: 'whatsmeow'
      });
    },
    resolveIdentityAddress: (wid) => identityAddresses.resolveStableIdentity(wid),
    resolveStableIdentityById: (identityId) => identityAddresses.resolveStableIdentityById(identityId),
    coveredGroupsForScope: (scopeId) => pluginScopeResolver.resolveGroupsForEffectiveScope(scopeId),
    currentMemberIdentityIdsForScope: (scopeId) =>
      identityAccess.currentManagedGroupMemberIdentityIdsForScope(scopeId),
    getGroupInviteCode: (groupWid) => transport.getGroupInviteCode(groupWid),
    exportChatArchive: (input) => chatArchiveExporter.exportChat(input),
    exportChatArchiveSet: (input) => chatArchiveExporter.exportChatSet(input),
    communityGroupWidForScope: pluginCommunityOperations.communityGroupWidForScope,
    communityAnnouncementGroupWidForScope: pluginCommunityOperations.communityAnnouncementGroupWidForScope,
    resolveCommunitySuggestionTarget:
      pluginCommunityOperations.resolveCommunitySuggestionTarget,
    listCommunityGroupSuggestions: (communityJid, joinedSubgroupHintJid) =>
      transport.listCommunityGroupSuggestions(communityJid, joinedSubgroupHintJid),
    rejectCommunityGroupSuggestion: (suggestion, joinedSubgroupHintJid) =>
      transport.rejectCommunityGroupSuggestion(suggestion, joinedSubgroupHintJid),
    communityParentGroupWidForGroup: pluginCommunityOperations.communityParentGroupWidForGroup,
    isCommunityChildGroup: pluginCommunityOperations.isCommunityChildGroup,
    ensureChatArchivePolicyForScope: pluginCommunityOperations.ensureChatArchivePolicyForScope,
    createGroup: pluginCommunityOperations.createGroup,
    registerManagedGroup: pluginCommunityOperations.registerManagedGroup,
    detachManagedGroup: pluginCommunityOperations.detachManagedGroup,
    removeParticipant: pluginCommunityOperations.removeParticipant,
    leaveGroup: pluginCommunityOperations.leaveGroup,
    dismantleManagedGroup: pluginCommunityOperations.dismantleManagedGroup,
    explainPermission: explainPluginPermission
  });
  const messageLedger = new MessageLedger(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
  const accountRouting = new WhatsAppAccountRoutingService(
    prisma,
    config.WHATSAPP_ACCOUNT_ID,
    config.RUNTIME_BINDING_ID,
    config.WHATSAPP_SESSION_ID,
    identityAddresses
  );
  let currentBotWid: string | undefined;
  let currentBotIdentityId: string | undefined;
  const messageMentionsCurrentBot = (message: NormalizedMessage): Promise<boolean> => messageMentionsIdentity({
    message,
    targetIdentityId: currentBotIdentityId,
    resolveIdentityId: async (wid) => (await identityAddresses.resolveStableIdentity(wid)).identityId,
    onResolutionError: (error, wid) => {
      logger.debug({ error, wid }, 'Unable to resolve mentioned WhatsApp identity');
    }
  });
  const runtimeStatus: RuntimeStatus = {
    ...defaultRuntimeStatus(config),
    pluginRuntime: activePluginRuntime.snapshot()
  };
  const updateRuntimeWhatsAppSession = async (data: Prisma.WhatsAppSessionUpdateInput): Promise<void> => {
    try {
      await prisma.whatsAppSession.update({
        where: { id: config.WHATSAPP_SESSION_ID },
        data
      });
    } catch (error) {
      logger.warn({ error: describeRuntimeError(error), whatsAppSessionId: config.WHATSAPP_SESSION_ID }, 'Failed to update runtime WhatsApp session state');
    }
  };
  process.on('unhandledRejection', (reason) => {
    if (isWhatsappWebFeatureProviderNavigationRace(reason)) {
      runtimeStatus.whatsappReady = false;
      if (runtimeStatus.state === 'ready') {
        runtimeStatus.state = 'disconnected';
      }
      logger.warn({ error: describeRuntimeError(reason) }, 'WhatsApp Web feature provider navigation changed');
      return;
    }
    logger.error({ error: describeRuntimeError(reason) }, 'Unhandled runtime promise rejection');
    process.exit(1);
  });
  let worker: ReturnType<typeof createBotJobWorker> | undefined;
  let assistantWorker: ReturnType<typeof createBotJobWorker> | undefined;
  let outboxWorker: ReturnType<typeof createOutboxDeliveryWorker> | undefined;
  let runtimeDraining = false;
  let verifiedReadyInFlight: Promise<void> | undefined;
  let initializeVerifiedPluginRuntime: (() => Promise<void>) | undefined;
  let pluginRuntimeMarkedActive = false;
  let readyHandledForIdentityId: string | undefined;
  let readyHooksInFlight: Promise<void> | undefined;
  let primaryProviderRefreshTimer: ReturnType<typeof setInterval> | undefined;
  let primaryProviderRefreshInFlight: Promise<Partial<RuntimeStatus>> | undefined;
  let capabilityRefreshTimer: ReturnType<typeof setInterval> | undefined;
  let capabilityRefreshInFlight = false;
  let participantRefreshTimer: ReturnType<typeof setInterval> | undefined;
  let participantRefreshInFlight = false;
  let objectStateArchiveRecoveryTimer: ReturnType<typeof setInterval> | undefined;
  let objectStateArchiveRecoveryInFlight = false;
  let archiveRetentionTimer: ReturnType<typeof setInterval> | undefined;
  let archiveRetentionInFlight = false;
  let officialEventsAdopt: ((body: unknown) => Promise<unknown>) | undefined;
  let officialEventsTerminate: ((body: unknown) => Promise<unknown>) | undefined;
  let officialEventsRetryCancellationCleanup: ((body: unknown) => Promise<unknown>) | undefined;
  let officialEventsCalendarHintReplay: ((body: unknown) => Promise<unknown>) | undefined;
  let officialEventsResumeProvisioning: ((body: unknown) => Promise<unknown>) | undefined;
  let officialEventsRetryPreCreateProvisioning: ((body: unknown) => Promise<unknown>) | undefined;
  let officialEventsReplaceRejectedChild: ((body: unknown) => Promise<unknown>) | undefined;
  let officialEventsRecoverJobs: (() => Promise<unknown>) | undefined;
  const server = createServer({
    config,
    ...(piwigoGalleryCallback ? { piwigoGalleryCallback } : {}),
    ...(topomareRegistrationLink ? { topomareRegistrationLink } : {}),
    ...(topomareMfaWhatsapp ? { topomareMfaWhatsapp } : {}),
    ...(topomareMfaWhatsappTransportReady ? { topomareMfaWhatsappTransportReady } : {}),
    runtimeStatus: () => runtimeStatusSnapshot({
      current: runtimeStatus,
      pluginRuntime: activePluginRuntime.snapshot(),
      refreshPrimaryProvider: () => refreshPrimaryTransportProviderFromDb('status'),
      getTransportStatus: async () => transport.getTransportStatus?.(),
      reconcileReadiness: (status) => reconcileRuntimeReadinessFromTransportStatus(status, 'status'),
      onBackgroundError: (phase, error) => {
        logger.warn({ phase, error: describeRuntimeError(error) }, 'Runtime status background reconciliation failed');
      }
    }),
    runtimeActions: createRuntimeAdminActions({
      groups: groupManager,
      accounts: accountManager,
      owners: ownerManager,
      i18n,
      config,
      transport,
      chatArchive,
      chatArchiveExporter,
      runtimeConfig,
      pluginManager,
      scopeResolver: pluginScopeResolver,
      identityAddresses,
      db: prisma,
      pluginActionExecutor,
      addressBookSyncEphemeralStore: pluginEphemeralStores.create(ADDRESS_BOOK_SYNC_PLUGIN_ID),
      currentBotIdentityId: () => currentBotIdentityId,
      audit: new PrismaAuditLogger(prisma),
      queue,
      pluginExternalActions: pluginExternalActionRegistry,
      officialEventsAdopt: async (body) => {
        if (!officialEventsAdopt) {
          throw new Error('official.community-events adoption is not initialized.');
        }
        return officialEventsAdopt(body);
      },
      officialEventsTerminate: async (body) => {
        if (!officialEventsTerminate) {
          throw new Error('official.community-events termination is not initialized.');
        }
        return officialEventsTerminate(body);
      },
      officialEventsRetryCancellationCleanup: async (body) => {
        if (!officialEventsRetryCancellationCleanup) {
          throw new Error('Community event cancellation cleanup retry is unavailable.');
        }
        return officialEventsRetryCancellationCleanup(body);
      },
      officialEventsCalendarHintReplay: async (body) => {
        if (!officialEventsCalendarHintReplay) {
          throw new Error('official.community-events calendar-hint replay is not initialized.');
        }
        return officialEventsCalendarHintReplay(body);
      },
      officialEventsPublishCalendar: async (body) => {
        if (!pluginEventDispatcher) {
          throw new Error('Plugin event dispatcher is not initialized.');
        }
        return publishEventCalendarFromOperator({
          context: pluginEventDispatcher.runtimeContextForPlugin(EVENTS_PLUGIN_ID),
          request: body
        });
      },
      officialEventsResumeProvisioning: async (body) => {
        if (!officialEventsResumeProvisioning) {
          throw new Error('official.community-events provisioning recovery is not initialized.');
        }
        return officialEventsResumeProvisioning(body);
      },
      officialEventsRetryPreCreateProvisioning: async (body) => {
        if (!officialEventsRetryPreCreateProvisioning) {
          throw new Error('official.community-events pre-create provisioning recovery is not initialized.');
        }
        return officialEventsRetryPreCreateProvisioning(body);
      },
      officialEventsReplaceRejectedChild: async (body) => {
        if (!officialEventsReplaceRejectedChild) {
          throw new Error('official.community-events rejected-child replacement is not initialized.');
        }
        return officialEventsReplaceRejectedChild(body);
      },
      officialEventsRecoverJobs: async () => {
        if (!officialEventsRecoverJobs) {
          throw new Error('official.community-events job recovery is not initialized.');
        }
        return officialEventsRecoverJobs();
      },
      runGroupDismantle,
      runCommunityDismantle,
      markWhatsappUnpaired: () => {
        currentBotWid = undefined;
        currentBotIdentityId = undefined;
        runtimeStatus.whatsappReady = false;
        runtimeStatus.state = 'disconnected';
        runtimeStatus.lastDisconnectedAt = new Date().toISOString();
        runtimeStatus.lastError = 'Unpaired by operator';
        delete runtimeStatus.botWid;
        delete runtimeStatus.pairingCode;
        delete runtimeStatus.qrCode;
        stopCapabilityRefreshTimer();
        stopParticipantRefreshTimer();
      }
    })
  });

  const startEmbeddedWorker = async (): Promise<void> => {
    if (runtimeDraining || worker || outboxWorker) {
      return;
    }
    const nextOutboxWorker = createOutboxDeliveryWorker(config, {
      transport,
      outbox,
      queue: outboxQueue,
      logger
    });
    try {
      worker = createBotJobWorker(config, {
        transport,
        outboxQueue,
        flowEngine,
        groups: groupManager,
        contacts: new ContactCacheService(),
        pluginEvents: pluginEventDispatcher
      });
        outboxWorker = nextOutboxWorker;
        assistantWorker = createBotJobWorker(config, { transport, outboxQueue, flowEngine, groups: groupManager,
          contacts: new ContactCacheService(), pluginEvents: pluginEventDispatcher }, assistantContinuationQueue.name);
    } catch (error) {
      await nextOutboxWorker.close().catch(() => undefined);
      throw error;
    }
    logger.info({
      generalQueueName: queue.name,
      outboxQueueName: getOutboxQueueName(config),
      generalConcurrency: 1,
      outboxConcurrency: 1
    }, 'Embedded general and outbox workers started');
  };

  const runTransportReadyHooksOnce = async (
    normalizedBotWid: string,
    botIdentityId: string
  ): Promise<boolean> => {
    if (readyHandledForIdentityId === botIdentityId) {
      await ownerManager.handleBotReady(normalizedBotWid);
      return false;
    }
    if (readyHooksInFlight) {
      await readyHooksInFlight;
      return runTransportReadyHooksOnce(normalizedBotWid, botIdentityId);
    }

    const readyHooks = (async () => {
      await ownerManager.handleBotReady(normalizedBotWid);
      await permissionManager.seedDefaults();
      await pluginManager.syncDefinitions();
      await scheduleCommunityMemberTagReconciliation(pluginManager, queue);
      await scheduleContactRefresh(queue);
      readyHandledForIdentityId = botIdentityId;
    })();
    readyHooksInFlight = readyHooks;
    try {
      await readyHooks;
      return true;
    } finally {
      if (readyHooksInFlight === readyHooks) {
        readyHooksInFlight = undefined;
      }
    }
  };

  const handleTransportReady = async (botWid: string, source: string, info?: TransportReadyInfo | undefined): Promise<void> => {
    if (runtimeDraining) {
      return;
    }
    if (verifiedReadyInFlight) {
      await verifiedReadyInFlight;
      return;
    }
    const ready = (async () => {
      const normalizedBotWid = await runPluginRuntimeStartupAfterIdentityVerification({
        verifyIdentity: async () => {
          const verified = await verifyRuntimeAccountIdentity(botWid, source, info);
          return verified || undefined;
        },
        initializeVerifiedRuntime: async () => {
          if (!initializeVerifiedPluginRuntime) {
            throw new Error('Verified plugin runtime initialization is unavailable.');
          }
          await initializeVerifiedPluginRuntime();
        }
      });
      if (!normalizedBotWid || runtimeDraining) {
        return;
      }
      currentBotWid = normalizedBotWid;
      currentBotIdentityId = (await identityAddresses.resolveStableIdentity(normalizedBotWid)).identityId;
      runtimeStatus.whatsappReady = true;
      runtimeStatus.state = 'ready';
      runtimeStatus.botWid = normalizedBotWid;
      runtimeStatus.lastReadyAt = new Date().toISOString();
      delete runtimeStatus.pairingCode;
      delete runtimeStatus.qrCode;
      delete runtimeStatus.lastError;
      flowEngine.markTransportReady();
      const runReadyHooks = await runTransportReadyHooksOnce(normalizedBotWid, currentBotIdentityId);
      if (runtimeDraining) {
        return;
      }
      const recoveredHelpPrompts = await helpNavigationPrompt.recoverPending().catch((error) => {
        logger.warn({ error: describeRuntimeError(error) }, 'Unable to recover pending help navigation prompts');
        return 0;
      });
      const recoveredEventJobs = loadedPlugins.some((plugin) => plugin.manifest.pluginId === EVENTS_PLUGIN_ID)
        ? await recoverEventJobs(
            pluginEventDispatcher.runtimeContextForPlugin(EVENTS_PLUGIN_ID),
            { startupBeforeWorker: worker === undefined }
          ).catch((error) => {
            logger.warn(
              { error: describeRuntimeError(error) },
              'Unable to recover community event jobs after transport readiness'
            );
            return 0;
          })
        : 0;
      if (runtimeDraining) {
        return;
      }
      await startEmbeddedWorker();
      if (!pluginRuntimeMarkedActive) {
        await activePluginRuntime.markActive(loadedPluginManifests, pluginRuntime.skipped);
        pluginRuntimeMarkedActive = true;
        inboundIngress.open();
      }
      await enqueueOutboxWakeIfNeeded(outboxQueue, outbox, {
        reason: `transport-ready:${source}`,
        idempotencyKey: `transport-ready:${source}`
      }).catch((error) => {
        logger.warn({ error: describeRuntimeError(error), source }, 'Unable to enqueue transport-ready outbox wake');
        return { eligibleMessages: 0, enqueued: false };
      });
      startCapabilityRefreshTimer();
      startParticipantRefreshTimer();
      logger.info({
        botWid: normalizedBotWid,
        source,
        readyHooks: runReadyHooks,
        recoveredHelpPrompts,
        recoveredEventJobs
      }, 'WhatsApp runtime ready');
    })();
    verifiedReadyInFlight = ready;
    try {
      await ready;
    } finally {
      if (verifiedReadyInFlight === ready) {
        verifiedReadyInFlight = undefined;
      }
    }
  };

  const verifyRuntimeAccountIdentity = async (botWid: string, source: string, info?: TransportReadyInfo | undefined): Promise<string> => {
    const observedBotWid = botWid.trim();
    if (!observedBotWid) {
      return observedBotWid;
    }
    const account = await prisma.whatsAppAccount.findUnique({
      where: { id: config.WHATSAPP_ACCOUNT_ID },
      select: {
        id: true,
        identityId: true,
        wid: true,
        phoneNumber: true,
        displayName: true
      }
    });
    if (!account) {
      throw new Error(
        `Configured WhatsApp account ${config.WHATSAPP_ACCOUNT_ID} is unavailable; refusing provider-owned data reconciliation.`
      );
    }
    const match = await identityAddresses.matchConfiguredAccount(account, observedBotWid);
    const providerId = transport.getPrimaryProviderId?.() ?? config.WA_PRIMARY_TRANSPORT_PROVIDER;
    if (!match.ok) {
      const message = `Runtime linked as ${match.actual}, but account ${account.displayName ?? formattedPhoneNumber(account.phoneNumber) ?? account.id} expects ${match.expected}. Clearing local auth and refusing to start.`;
      runtimeStatus.whatsappReady = false;
      runtimeStatus.state = 'failed';
      runtimeStatus.lastError = message;
      runtimeStatus.botWid = match.actual;
      await Promise.all([
        prisma.whatsAppSession.update({
          where: { id: config.WHATSAPP_SESSION_ID },
          data: {
            state: WhatsAppSessionState.FAILED,
            wid: match.actual,
            lastError: message,
            disconnectedAt: new Date()
          }
        }).catch(() => undefined),
        prisma.whatsAppProviderLink.updateMany({
          where: {
            whatsAppAccountId: account.id,
            providerId: { not: providerId },
            role: 'primary'
          },
          data: { role: 'feature' }
        }).catch(() => undefined),
        prisma.whatsAppProviderLink.upsert({
          where: {
            whatsAppAccountId_providerId: {
              whatsAppAccountId: account.id,
              providerId
            }
          },
          create: {
            whatsAppAccountId: account.id,
            whatsAppSessionId: config.WHATSAPP_SESSION_ID,
            providerId,
            role: 'primary',
            status: WhatsAppProviderLinkStatus.MISMATCHED,
            linkedWid: match.actual,
            lastError: message
          },
          update: {
            whatsAppSessionId: config.WHATSAPP_SESSION_ID,
            role: 'primary',
            status: WhatsAppProviderLinkStatus.MISMATCHED,
            linkedWid: match.actual,
            lastError: message
          }
        }).catch(() => undefined)
      ]);
      await transport.unpair?.().catch((error) => {
        logger.warn({ error, providerId, source }, 'Unable to unpair mismatched WhatsApp runtime identity');
      });
      throw new Error(message);
    }
    const now = new Date();
    const readyDisplayName = cleanWhatsAppAccountDisplayName(info?.displayName, match.phoneNumber, match.accountWid);
    const existingIdentityAccount = await prisma.whatsAppAccount.findFirst({
      where: {
        id: { not: account.id },
        identityId: match.identityId
      },
      select: { id: true }
    });
    if (existingIdentityAccount) {
      const message = `Runtime identity ${match.accountWid} is already bound to WhatsApp account ${existingIdentityAccount.id}; refusing to bind duplicate account ${account.id}.`;
      runtimeStatus.whatsappReady = false;
      runtimeStatus.state = 'failed';
      runtimeStatus.lastError = message;
      throw new Error(message);
    }
    const accountReadyUpdate: Prisma.WhatsAppAccountUpdateInput = {
      identity: { connect: { id: match.identityId } },
      wid: match.accountWid,
      ...(match.phoneNumber ? { phoneNumber: match.phoneNumber, phoneNumberVerifiedAt: now } : {}),
      ...(!cleanWhatsAppAccountDisplayName(account.displayName, match.phoneNumber, match.accountWid) && readyDisplayName ? { displayName: readyDisplayName } : {}),
      lastReadyAt: now
    };
    await prisma.$transaction([
      prisma.whatsAppAccount.update({
        where: { id: account.id },
        data: accountReadyUpdate
      }),
      prisma.whatsAppSession.update({
        where: { id: config.WHATSAPP_SESSION_ID },
        data: {
          whatsAppAccountId: account.id,
          wid: match.accountWid,
          state: WhatsAppSessionState.READY,
          readyAt: now,
          lastError: null
        }
      }),
      prisma.whatsAppProviderLink.updateMany({
        where: {
          whatsAppAccountId: account.id,
          providerId: { not: providerId },
          role: 'primary'
        },
        data: { role: 'feature' }
      }),
      prisma.whatsAppProviderLink.upsert({
        where: {
          whatsAppAccountId_providerId: {
            whatsAppAccountId: account.id,
            providerId
          }
        },
        create: {
          whatsAppAccountId: account.id,
          whatsAppSessionId: config.WHATSAPP_SESSION_ID,
          providerId,
          role: 'primary',
          status: WhatsAppProviderLinkStatus.LINKED,
          linkedWid: match.accountWid,
          lastReadyAt: now
        },
        update: {
          whatsAppSessionId: config.WHATSAPP_SESSION_ID,
          role: 'primary',
          status: WhatsAppProviderLinkStatus.LINKED,
          linkedWid: match.accountWid,
          lastReadyAt: now,
          lastError: null
        }
      })
    ]);
    return match.accountWid;
  };

  const refreshPrimaryTransportProviderFromDb = async (reason: string): Promise<Partial<RuntimeStatus>> => {
    const setPrimaryProviderId = transport.setPrimaryProviderId;
    if (runtimeDraining || !setPrimaryProviderId) {
      return {};
    }
    if (primaryProviderRefreshInFlight) {
      logger.debug({ reason }, 'Skipping primary transport provider refresh already in flight');
      return primaryProviderRefreshInFlight;
    }
    const refresh = (async (): Promise<Partial<RuntimeStatus>> => {
      try {
        const currentProviderId = transport.getPrimaryProviderId?.() ?? config.WA_PRIMARY_TRANSPORT_PROVIDER;
        const nextProviderId = await runtimeConfig.primaryTransportProvider(config.WA_PRIMARY_TRANSPORT_PROVIDER);
        if (runtimeDraining || (nextProviderId === currentProviderId && nextProviderId === config.WA_PRIMARY_TRANSPORT_PROVIDER)) {
          return {};
        }
        const previousProviderId = config.WA_PRIMARY_TRANSPORT_PROVIDER;
        config.WA_PRIMARY_TRANSPORT_PROVIDER = nextProviderId;
        try {
          await setPrimaryProviderId.call(transport, nextProviderId);
        } catch (error) {
          config.WA_PRIMARY_TRANSPORT_PROVIDER = previousProviderId;
          throw error;
        }
        if (runtimeDraining) {
          return {};
        }
        const status = await transport.getTransportStatus?.();
        const primary = status?.components.find((component) => component.providerId === nextProviderId);
        if (primary?.ready && primary.userWid) {
          await handleTransportReady(primary.userWid, `primary-provider-${reason}`);
        } else if (primary?.ready) {
          runtimeStatus.whatsappReady = true;
          runtimeStatus.state = 'ready';
          runtimeStatus.lastReadyAt = new Date().toISOString();
          delete runtimeStatus.pairingCode;
          delete runtimeStatus.qrCode;
          delete runtimeStatus.lastError;
        } else {
          currentBotWid = undefined;
          currentBotIdentityId = undefined;
          runtimeStatus.whatsappReady = false;
          runtimeStatus.state = 'starting';
          delete runtimeStatus.botWid;
          delete runtimeStatus.pairingCode;
          delete runtimeStatus.qrCode;
          if (primary?.message) {
            runtimeStatus.lastError = primary.message;
          }
          stopCapabilityRefreshTimer();
          stopParticipantRefreshTimer();
        }
        logger.info(
          { previousProviderId, providerId: nextProviderId, reason, ready: primary?.ready ?? false },
          'Applied primary WhatsApp transport provider from DB'
        );
        return status ? { transport: status } : {};
      } catch (error) {
        logger.warn({ reason, error: describeRuntimeError(error) }, 'Unable to apply primary WhatsApp transport provider from DB');
        return {};
      } finally {
        primaryProviderRefreshInFlight = undefined;
      }
    })();
    primaryProviderRefreshInFlight = refresh;
    return refresh;
  };

  const reconcileRuntimeReadinessFromTransportStatus = createSingleFlightRuntimeReadinessReconciler(async (
    status: TransportStatusSnapshot | undefined,
    source: string
  ): Promise<void> => {
    const primaryProviderId = transport.getPrimaryProviderId?.() ?? config.WA_PRIMARY_TRANSPORT_PROVIDER;
    const primary = status?.components.find((component) => component.providerId === primaryProviderId);
    if (!primary?.ready) {
      return;
    }
    if (primary.userWid) {
      if (runtimeReadinessIdentityIsCurrent({
        whatsappReady: runtimeStatus.whatsappReady,
        runtimeBotWid: runtimeStatus.botWid,
        currentBotIdentityId,
        providerBotWid: primary.userWid
      })) {
        return;
      }
      const primaryIdentityId = (await identityAddresses.resolveStableIdentity(primary.userWid)).identityId;
      if (
        !runtimeStatus.whatsappReady ||
        currentBotIdentityId !== primaryIdentityId ||
        runtimeStatus.botWid !== primary.userWid
      ) {
        await handleTransportReady(primary.userWid, `transport-status-${source}`);
      }
      return;
    }
    if (!runtimeStatus.whatsappReady) {
      runtimeStatus.whatsappReady = true;
      runtimeStatus.state = 'ready';
      runtimeStatus.lastReadyAt = new Date().toISOString();
      delete runtimeStatus.pairingCode;
      delete runtimeStatus.qrCode;
      delete runtimeStatus.lastError;
    }
  });

  const startPrimaryProviderRefreshTimer = (): void => {
    if (runtimeDraining || !transport.setPrimaryProviderId || primaryProviderRefreshTimer) {
      return;
    }
    primaryProviderRefreshTimer = setInterval(() => {
      void refreshPrimaryTransportProviderFromDb('interval');
    }, PRIMARY_TRANSPORT_PROVIDER_REFRESH_INTERVAL_MS);
    if (typeof primaryProviderRefreshTimer === 'object' && typeof primaryProviderRefreshTimer.unref === 'function') {
      primaryProviderRefreshTimer.unref();
    }
  };

  const stopPrimaryProviderRefreshTimer = (): void => {
    if (!primaryProviderRefreshTimer) {
      return;
    }
    clearInterval(primaryProviderRefreshTimer);
    primaryProviderRefreshTimer = undefined;
  };

  const refreshKnownGroupCapabilities = async (reason: string): Promise<void> => {
    if (capabilityRefreshInFlight) {
      logger.debug({ reason }, 'Skipping group capability refresh already in flight');
      return;
    }
    capabilityRefreshInFlight = true;
    try {
      const result = await groupManager.refreshCapabilitySnapshots(transport);
      logger.info(
        {
          reason,
          groupCount: result.groupCount,
          snapshotCount: result.snapshotCount,
          failureCount: result.failures.length
        },
        'Refreshed active group capability snapshots'
      );
      if (result.failures.length) {
        logger.debug({ failures: result.failures }, 'Some group capability snapshots failed');
      }
    } catch (error) {
      logger.warn({ reason, error }, 'Group capability refresh failed');
    } finally {
      capabilityRefreshInFlight = false;
    }
  };

  const refreshEnrolledGroupParticipants = async (reason: string): Promise<void> => {
    if (participantRefreshInFlight) {
      logger.debug({ reason }, 'Skipping enrolled group participant refresh already in flight');
      return;
    }
    participantRefreshInFlight = true;
    try {
      const result = await groupManager.syncEnrolledGroupMembers(transport);
      logger.info({ reason, ...result }, 'Refreshed enrolled group participants');
      if (result.failures.length) logger.warn({ reason, failures: result.failures }, 'Some group participant refreshes failed');
    } catch (error) {
      logger.warn({ reason, error }, 'Enrolled group participant refresh failed');
    } finally {
      participantRefreshInFlight = false;
    }
  };

  const syncParticipantChangeMembership = async (event: NormalizedParticipantChangeEvent): Promise<void> => {
    if (!GROUP_PARTICIPANT_SYNC_ACTIONS.has(event.action)) {
      return;
    }
    try {
      await groupManager.syncCurrentGroupMembers(event.chatId, transport);
    } catch (error) {
      logger.warn({ eventId: event.id, action: event.action, chatId: event.chatId, error }, 'Participant lifecycle membership sync failed');
    }
  };

  const startCapabilityRefreshTimer = (): void => {
    if (capabilityRefreshTimer) {
      return;
    }
    void refreshKnownGroupCapabilities('ready');
    capabilityRefreshTimer = setInterval(() => {
      void refreshKnownGroupCapabilities('interval');
    }, GROUP_CAPABILITY_REFRESH_INTERVAL_MS);
  };

  const stopCapabilityRefreshTimer = (): void => {
    if (!capabilityRefreshTimer) {
      return;
    }
    clearInterval(capabilityRefreshTimer);
    capabilityRefreshTimer = undefined;
  };

  const startParticipantRefreshTimer = (): void => {
    if (participantRefreshTimer) {
      return;
    }
    void refreshEnrolledGroupParticipants('ready');
    participantRefreshTimer = setInterval(() => {
      void refreshEnrolledGroupParticipants('interval');
    }, GROUP_PARTICIPANT_REFRESH_INTERVAL_MS);
  };

  const stopParticipantRefreshTimer = (): void => {
    if (!participantRefreshTimer) {
      return;
    }
    clearInterval(participantRefreshTimer);
    participantRefreshTimer = undefined;
  };

  const recoverPendingObjectStateArchiveUpdates = async (reason: string): Promise<void> => {
    if (objectStateArchiveRecoveryInFlight) {
      logger.debug({ reason }, 'Skipping object state archive recovery already in flight');
      return;
    }
    objectStateArchiveRecoveryInFlight = true;
    try {
      const result = await chatArchive.recoverPendingObjectStateUpdates(
        transport,
        OBJECT_STATE_ARCHIVE_RECOVERY_BATCH_SIZE
      );
      if (result.supported && result.fetched > 0) {
        logger.info({ reason, ...result }, 'Recovered pending WhatsApp object state archive updates');
      }
    } catch (error) {
      logger.warn({ reason, error }, 'WhatsApp object state archive recovery failed');
    } finally {
      objectStateArchiveRecoveryInFlight = false;
    }
  };

  const startObjectStateArchiveRecoveryTimer = (): void => {
    if (objectStateArchiveRecoveryTimer) {
      return;
    }
    objectStateArchiveRecoveryTimer = setInterval(() => {
      void recoverPendingObjectStateArchiveUpdates('interval');
    }, OBJECT_STATE_ARCHIVE_RECOVERY_INTERVAL_MS);
    if (
      typeof objectStateArchiveRecoveryTimer === 'object'
      && typeof objectStateArchiveRecoveryTimer.unref === 'function'
    ) {
      objectStateArchiveRecoveryTimer.unref();
    }
  };

  const stopObjectStateArchiveRecoveryTimer = (): void => {
    if (!objectStateArchiveRecoveryTimer) {
      return;
    }
    clearInterval(objectStateArchiveRecoveryTimer);
    objectStateArchiveRecoveryTimer = undefined;
  };

  const sweepArchiveRetention = async (reason: string): Promise<void> => {
    if (archiveRetentionInFlight) {
      logger.debug({ reason }, 'Skipping chat archive retention sweep already in flight');
      return;
    }
    archiveRetentionInFlight = true;
    try {
      const policy = await runtimeConfig.cachedChatArchivePolicy(config);
      const result = await runArchiveRetentionSweep({
        archive: chatArchive,
        now: new Date(),
        retentionDays: policy.retentionDays,
        ...(runtimeTransport.pruneArchiveShadows
          ? {
              pruneArchiveShadows: (before: Date, limit: number) =>
                runtimeTransport.pruneArchiveShadows!(before, limit)
            }
          : {})
      });
      if (result.prunedArchiveRecords > 0 || result.prunedArchiveShadows > 0) {
        logger.info({ reason, ...result }, 'Pruned expired chat archive data and provider shadows');
      }
    } catch (error) {
      logger.warn({ reason, error }, 'Chat archive retention sweep failed');
    } finally {
      archiveRetentionInFlight = false;
    }
  };

  const startArchiveRetentionTimer = (): void => {
    if (archiveRetentionTimer) {
      return;
    }
    archiveRetentionTimer = setInterval(() => {
      void sweepArchiveRetention('interval');
    }, ARCHIVE_RETENTION_SWEEP_INTERVAL_MS);
    if (typeof archiveRetentionTimer === 'object' && typeof archiveRetentionTimer.unref === 'function') {
      archiveRetentionTimer.unref();
    }
  };

  const stopArchiveRetentionTimer = (): void => {
    if (!archiveRetentionTimer) {
      return;
    }
    clearInterval(archiveRetentionTimer);
    archiveRetentionTimer = undefined;
  };

  const acknowledgeArchivedObjectStateUpdate = async (
    sourceWaMsgId: string | undefined,
    kind: string
  ): Promise<void> => {
    const normalizedSourceWaMsgId = sourceWaMsgId?.trim();
    if (!normalizedSourceWaMsgId || !transport.acknowledgeObjectStateUpdates) {
      return;
    }
    try {
      await transport.acknowledgeObjectStateUpdates([normalizedSourceWaMsgId]);
    } catch (error) {
      logger.warn({ error, sourceWaMsgId: normalizedSourceWaMsgId, kind }, 'Unable to acknowledge archived WhatsApp object state update');
    }
  };

  const archiveIncomingMessage = async (message: NormalizedMessage): Promise<ChatArchiveEligibleWriteResult | undefined> => {
    const chatArchivePolicy = await runtimeConfig.cachedChatArchivePolicy(config);
    try {
      return await chatArchive.archiveMessageIfEligible(message, chatArchivePolicy, {
        downloadMedia: (messageId) => transport.downloadMedia(messageId),
        ...(transport.downloadProfilePicture
          ? { downloadProfilePicture: (wid) => transport.downloadProfilePicture?.(wid) ?? Promise.resolve(null) }
          : {})
      });
    } catch (error) {
      logger.warn({
        error,
        messageId: message.id,
        chatId: message.chatId
      }, 'Chat archive write failed');
      return undefined;
    }
  };

  type ManagedPrivateAssistantTarget = PrivateManagedTarget & { plane: 'managed_group' };
  type PrivateAssistantTarget = ManagedPrivateAssistantTarget | {
    id: string;
    scopeId: string;
    groupId?: undefined;
    groupWid?: undefined;
    managementMode?: undefined;
    displayName: string;
    matchNames: string[];
    internalMatchIds: string[];
    plane: 'platform_admin';
  };

  type PrivateAssistantTargetResolution =
    | { kind: false }
    | { kind: 'ambiguous'; targets: ManagedPrivateAssistantTarget[] }
    | { kind: 'target'; target: PrivateAssistantTarget; question: string };

  const assistantReplyQuoteOptions = (message: NormalizedMessage, reason: string) => ({
    quotePolicy: requiredQuotePolicy(message.id, message.chatId, reason),
    quotedMessageId: message.id
  });

  let privateAssistantScopeFlow: PrivateAssistantScopeFlow | undefined;
  const handlePrivateAssistantFallback = async (input: {
    message: NormalizedMessage;
    actor: MessageActor;
    text: string;
  }, selected?: { targetId: string; scopeId: string } | undefined): Promise<boolean> => {
    if (input.message.context !== 'private' || input.text.trim().startsWith('/')) {
      return false;
    }
    const actorAddress = requireStableIdentityAddress(input.actor);
    const quotedTarget = selected
      ? undefined
      : await resolvePrivateAssistantQuoteTarget(input.message, input.actor);
    if (quotedTarget?.kind === false) {
      return false;
    }
    const selectedTarget = selected
      ? (await resolveManagedPrivateAssistantTargets(input.actor)).find((candidate) =>
          candidate.id === selected.targetId && candidate.scopeId === selected.scopeId)
      : undefined;
    const target = selected
      ? selectedTarget
        ? { kind: 'target' as const, target: selectedTarget, question: input.text }
        : { kind: false as const }
      : quotedTarget ?? await resolvePrivateAssistantTarget(input.actor, input.text);
    if (!target.kind) {
      return false;
    }
    if (target.kind === 'ambiguous') {
      if (!privateAssistantScopeFlow) {
        throw new Error('Private assistant scope selection flow is not configured.');
      }
      const locale = await i18n.resolveLocale({
        message: input.message,
        actor: input.actor,
        ...(target.targets[0]?.scopeId ? { scopeId: target.targets[0].scopeId } : {})
      });
      const t = i18n.translator(locale.locale, locale.languagePackScopes);
      const labels = privateManagedTargetLabels(target.targets);
      await privateAssistantScopeFlow.start({
        message: input.message,
        actor: input.actor,
        text: input.text,
        question: t('official.nl-assistant.privateTargetQuestion'),
        failedText: t('official.nl-assistant.failed'),
        choices: target.targets.map((candidate, index) => ({
          id: candidate.id,
          scopeId: candidate.scopeId,
          label: labels[index] ?? candidate.displayName
        })),
        t
      });
      return true;
    }

    const assistantConfig = parseAssistantConfig(
      (await pluginManager.resolveConfig(
        assistantManifest.pluginId,
        target.target.scopeId,
        actorAddress.identityId
      )).config
    );
    if (!assistantConfig.enabled) {
      return false;
    }
    if (target.question.length > assistantConfig.maxQuestionLength) {
      const locale = await i18n.resolveLocale({
        message: input.message,
        actor: input.actor,
        scopeId: target.target.scopeId
      });
      const t = i18n.translator(locale.locale, locale.languagePackScopes);
      await transport.sendText(input.message.chatId, t('official.nl-assistant.questionTooLong', {
        limit: String(assistantConfig.maxQuestionLength)
      }), assistantReplyQuoteOptions(input.message, 'assistant-private-question-too-long'));
      return true;
    }

    const invocation = quotedTarget ? 'quote' : 'direct';
    const helpSnapshot = isAssistantHelpQuery(target.question)
      ? await buildScopedAssistantHelpSnapshot({
          message: input.message,
          actor: input.actor,
          scopeId: target.target.scopeId,
          ...(target.target.groupId ? { groupId: target.target.groupId } : {}),
          ...(target.target.groupWid ? { groupWid: target.target.groupWid } : {}),
          surface: 'private'
        })
      : undefined;
    const result = await askAssistant({
      message: input.message,
      actor: input.actor,
      scopeId: target.target.scopeId,
      ...(target.target.groupId ? { groupId: target.target.groupId } : {}),
      ...(target.target.groupWid ? { groupWid: target.target.groupWid } : {}),
      ...(target.target.managementMode ? { managementMode: target.target.managementMode } : {}),
      plane: target.target.plane,
      invocation,
      chatSurface: 'private',
      question: target.question,
      ...(helpSnapshot ? { helpSnapshot } : {}),
      config: assistantConfig,
      runtime: {
        config,
        flowEngine,
        ephemeralStore: assistantEphemeralStore,
        executeCommand,
        executeAssistantToolPluginActions,
        commandInventory: () => router.listCommands(),
        catalog: assistantCatalog,
        botCapabilitiesFor: (groupWid) => transport.getGroupCapabilities(groupWid),
        explainPermission: explainPluginPermission,
        assistantPlatformContext,
        runRegistry: assistantRunRegistry,
        resolveQuoteThread: resolveAssistantQuoteThreadForRuntime,
        rememberQuoteThreadMessage: rememberAssistantQuoteThreadMessageForRuntime,
        sendStatusText: async (status) => {
          await transport.sendText(status.chatId, status.text, {
            ...(status.quotePolicy ? { quotePolicy: status.quotePolicy } : {}),
            ...(status.quotedMessageId ? { quotedMessageId: status.quotedMessageId } : {})
          });
        },
        resolveLocale: (localeInput) => i18n.resolveLocale(localeInput),
        translateResolvedLocale: (locale) => i18n.translator(locale.locale, locale.languagePackScopes)
      },
      ...(quotedTarget ? { isQuoteReplyToBot: true } : {})
    });
    await pluginActionExecutor.executeMany({
      pluginId: assistantManifest.pluginId,
      manifest: assistantManifest,
      scopeId: target.target.scopeId,
      actorIdentityId: actorAddress.identityId,
      ...(target.target.groupId ? { groupId: target.target.groupId } : {}),
      ...(target.target.groupWid ? { groupWid: target.target.groupWid } : {}),
      ...(target.target.managementMode ? { managementMode: target.target.managementMode } : {}),
      deliveryClass: OutboxDeliveryClass.INTERACTIVE,
      actions: result.pluginActions
    });
    if (!result.reply || !result.text) return true;
    const sent = await transport.sendText(input.message.chatId, result.text, assistantReplyQuoteOptions(input.message, 'assistant-private-response'));
    if (sent.messageId) {
      await rememberOutboundAssistantThreadMessage({
        store: assistantThreadStore,
        source: 'private_send',
        message: {
          id: sent.messageId,
          chatId: input.message.chatId,
          authorWid: currentBotWid ?? input.message.authorWid,
          senderWid: currentBotWid ?? input.message.senderWid,
          fromMe: true,
          timestamp: new Date(),
          type: 'chat',
          body: result.text,
          hasMedia: false,
          links: [],
          replyTo: { messageId: input.message.id },
          mentions: [],
          context: input.message.context
        }
      });
    }
    return true;
  };

  const resolvePrivateAssistantQuoteTarget = async (
    message: NormalizedMessage,
    actor: MessageActor
  ): Promise<Extract<PrivateAssistantTargetResolution, { kind: 'target' | false }> | undefined> => {
    if (!message.replyTo) {
      return undefined;
    }
    const quoted = await assistantThreadStore.get(message.chatId, message.replyTo.messageId);
    if (!quoted || quoted.role !== 'assistant') {
      return undefined;
    }
    const question = message.body.trim();
    const actorAddress = requireStableIdentityAddress(actor);
    if (await identityAccess.hasPlaneForIdentity({
      identityId: actorAddress.identityId,
      plane: 'bot_admin'
    })) {
      const platformTarget = await resolvePlatformAssistantTarget();
      if (platformTarget?.scopeId === quoted.scopeId) {
        return { kind: 'target', target: platformTarget, question };
      }
    }
    const managedTarget = (await resolveManagedPrivateAssistantTargets(actor))
      .find((candidate) => candidate.scopeId === quoted.scopeId);
    return managedTarget
      ? { kind: 'target', target: managedTarget, question }
      : { kind: false };
  };

  const resolvePrivateAssistantTarget = async (
    actor: MessageActor,
    text: string
  ): Promise<PrivateAssistantTargetResolution> => {
    const actorAddress = requireStableIdentityAddress(actor);
    const botAdmin = await identityAccess.hasPlaneForIdentity({
      identityId: actorAddress.identityId,
      plane: 'bot_admin'
    });
    const targets = await resolveManagedPrivateAssistantTargets(actor);
    let selection = selectPrivateAssistantManagedTarget({
      targets,
      text,
      preferPlatformDefault: botAdmin
    });
    if (selection.kind === 'platform-default') {
      const platformTarget = await resolvePlatformAssistantTarget();
      if (platformTarget) {
        return { kind: 'target', target: platformTarget, question: text };
      }
      selection = selectPrivateAssistantManagedTarget({
        targets,
        text,
        preferPlatformDefault: false
      });
    }
    if (selection.kind === 'none' || selection.kind === 'platform-default') {
      return { kind: false };
    }
    if (selection.kind === 'selected') {
      return {
        kind: 'target',
        target: selection.target,
        question: selection.question
      };
    }
    return {
      kind: 'ambiguous',
      targets: selection.targets
    };
  };

  const resolvePlatformAssistantTarget = async (): Promise<PrivateAssistantTarget | undefined> => {
    const scopes = await pluginManager.listEnabledScopes(assistantManifest.pluginId);
    const scope = scopes.find((candidate) => candidate.kind === 'GLOBAL')
      ?? (scopes.length === 1 ? scopes[0] : undefined);
    return scope
      ? {
          id: `platform:${scope.scopeId}`,
          scopeId: scope.scopeId,
          displayName: scope.name,
          matchNames: [scope.name],
          internalMatchIds: [scope.scopeId],
          plane: 'platform_admin'
        }
      : undefined;
  };

  const resolveManagedPrivateAssistantTargets = async (
    actor: MessageActor
  ): Promise<ManagedPrivateAssistantTarget[]> => {
    const actorAddress = requireStableIdentityAddress(actor);
    const targets = await privateManagedTargetResolver.list({
      actorIdentityId: actorAddress.identityId,
      pluginId: assistantManifest.pluginId,
      collapseCommunities: true,
      enabledFor: (pluginId, scopeId) => pluginManager.isEnabled(pluginId, scopeId),
      available: async (target) => {
        const assistantConfig = parseAssistantConfig(
          (await pluginManager.resolveConfig(
            assistantManifest.pluginId,
            target.scopeId,
            actorAddress.identityId
          )).config
        );
        if (!assistantConfig.enabled) {
          return false;
        }
        return (await explainManagedAssistantAccess({
          actorIdentityId: actorAddress.identityId,
          scopeId: target.scopeId,
          groupId: target.groupId,
          groupWid: target.groupWid,
          config: assistantConfig,
          explainPermission: explainPluginPermission
        })).allowed;
      }
    });
    return targets.map((target) => ({ ...target, plane: 'managed_group' }));
  };

  privateAssistantScopeFlow = new PrivateAssistantScopeFlow(
    flowEngine,
    async (selection) => {
      const handled = await handlePrivateAssistantFallback({
        message: selection.message,
        actor: selection.actor,
        text: selection.text
      }, {
        targetId: selection.targetId,
        scopeId: selection.scopeId
      });
      if (!handled) {
        const locale = await i18n.resolveLocale({
          message: selection.message,
          actor: selection.actor,
          scopeId: selection.scopeId
        });
        await transport.sendText(
          selection.message.chatId,
          i18n.translator(locale.locale, locale.languagePackScopes)('official.nl-assistant.failed'),
          assistantReplyQuoteOptions(selection.message, 'assistant-private-selected-target-unavailable')
        );
      }
    },
    i18n.translator('en')
  );

  const dispatchFlowPromptLock = async (
    lock: FlowPromptLock,
    activeTransport: TransportAdapter = transport
  ): Promise<boolean> => {
    const handled = await flowEngine.dispatchPromptLock(lock, activeTransport);
    if (!handled) {
      logger.warn({
        flowPromptId: lock.flowPromptId,
        purpose: lock.purpose,
        subjectType: lock.subjectType,
        subjectId: lock.subjectId
      }, 'No flow prompt lock handler registered');
    }
    return handled;
  };

  const observeFlowPromptReply = async (message: NormalizedMessage): Promise<boolean> => {
    const prompt = message.replyTo
      ? await flowEngine.observeQuotedReply({
          quotedMessageId: message.replyTo.messageId,
          voterWid: message.senderWid,
          body: message.body,
          fromMe: message.fromMe,
          transport
        })
      : message.context === 'private'
        ? await flowEngine.observePlainReply({
            chatId: message.chatId,
            voterWid: message.senderWid,
            body: message.body,
            fromMe: message.fromMe,
            transport
          })
        : { handled: false as const };
    if (!prompt.handled) {
      return false;
    }
    if (prompt.locked) {
      await dispatchFlowPromptLock(prompt.lock);
    }
    return true;
  };

  const pluginCancellationHandlers: RuntimePluginCancellationRegistration[] = [];

  const cancellationScopeIdsForMessage = async (message: NormalizedMessage): Promise<string[]> => {
    if (message.context !== 'group') {
      return [];
    }
    try {
      const groupScopes = await pluginScopeResolver.resolveGroupScopes(message.chatId);
      const scopeIds = await Promise.all(groupScopes.map(async (groupScope) => [
        groupScope.scopeId,
        ...await pluginScopeResolver.resolveEffectiveScopeIds(groupScope.scopeId).catch((): string[] => [])
      ]));
      return uniqueNonEmptyStrings(scopeIds.flat());
    } catch (error) {
      logger.warn({ error, chatId: message.chatId }, 'Unable to resolve cancellation scopes for message');
      return [];
    }
  };

  const handleCancelCommand = async (
    message: NormalizedMessage,
    actor: MessageActor
  ): Promise<boolean> => {
    const control = coreFlowControlCommand(message.body);
    if (control !== 'cancel' && control !== 'stop') {
      return false;
    }

    const actorAddress = requireStableIdentityAddress(actor);
    const actorIdentityId = actorAddress.identityId;
    const cancelledFlows = await flowEngine.cancelActiveFlow(message, { actor })
      .then((flow) => flow ? [flow] : []);
    const scopeIds = uniqueNonEmptyStrings([
      ...cancelledFlows.map((flow) => flow.scopeId),
      ...await cancellationScopeIdsForMessage(message)
    ]);
    const cancelledRuns = assistantRunRegistry.cancel({
      runtimeBindingId: config.RUNTIME_BINDING_ID,
      chatId: message.chatId,
      actorIdentityId,
      reason: 'Assistant request cancelled.'
    });
    const cancelledApprovals = await cancelPendingAssistantToolApprovals({
      ephemeralStore: assistantEphemeralStore,
      flowEngine,
      chatId: message.chatId,
      actorIdentityId
    });
    const pluginCancellationTexts: string[] = [];
    let cancelledPluginWork = 0;
    for (const handler of pluginCancellationHandlers) {
      try {
        const result = await handler.cancel({
          message,
          actor,
          actorIdentityId,
          actorWid: actorAddress.canonicalWid,
          scopeIds,
          cancelledFlows
        });
        if (!result?.cancelled) {
          continue;
        }
        cancelledPluginWork += 1;
        if (result.text?.trim()) {
          pluginCancellationTexts.push(result.text);
        }
      } catch (error) {
        logger.warn({
          error,
          pluginId: handler.pluginId,
          workflowId: handler.workflowId,
          messageId: message.id
        }, 'Plugin cancellation handler failed');
      }
    }

    const scopeId = cancelledRuns[0]?.scopeId ?? cancelledFlows.find((flow) => flow.scopeId)?.scopeId ?? scopeIds[0];
    const locale = await i18n.resolveLocale({
      message,
      actor,
      ...(scopeId ? { scopeId } : {})
    });
    const t = i18n.translator(locale.locale, locale.languagePackScopes);
    const responseTexts = [
      ...(cancelledFlows.length > 0 ? [t('core.flow.cancelled')] : []),
      ...(cancelledRuns.length > 0 || cancelledApprovals > 0 ? [t('official.nl-assistant.cancelled')] : []),
      ...pluginCancellationTexts
    ];
    const cancelledWorkCount = cancelledFlows.length + cancelledRuns.length + cancelledApprovals + cancelledPluginWork;
    await transport.sendText(message.chatId, uniqueNonEmptyStrings(responseTexts).join('\n') || t(cancelledWorkCount > 0 ? 'core.cancel.cancelled' : 'core.cancel.nothing'), {
      quotedMessageId: message.id
    });
    return true;
  };

  flowEngine.registerPromptHandler(OWNER_ONBOARDING_DECISION_PURPOSE, (lock, activeTransport) =>
    ownerManager.handleFlowPromptLock(lock, activeTransport)
  );
  const pluginCommandContextFor = (
    plugin: (typeof loadedPlugins)[number],
    assistantTools: AssistantTool[]
  ): PluginCommandContext => {
    const pluginId = plugin.manifest.pluginId;
    const dataStore = new PrismaPluginDataStore(pluginId, prisma, {
      whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID
    });
    const databases = databaseRegistryFor(plugin);
    return {
      logger: logger.child({ pluginId }),
      router,
      permissions: permissionManager,
      config,
      flowEngine,
      queue,
      i18n,
      pluginId,
      manifest: plugin.manifest,
      dataStore,
      ephemeralStore: pluginEphemeralStores.create(pluginId),
      mediaStore: pluginMediaStore.forPlugin(pluginId),
      ...(databases ? { databases } : {}),
      services: pluginServiceRegistry.forPlugin(pluginId),
      identityAccess: new AccountPluginIdentityAccess(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID, pluginId, config.TOPOMARE_OIDC_ISSUER),
      clockFor: (scopeId: string, context?: ScopeClockContext) => pluginManager.clockFor(scopeId, context),
      configFor: async (scopeId: string, actorIdentityId?: string | undefined) => (await pluginManager.resolveConfig(pluginId, scopeId, actorIdentityId)).config,
      enabledFor: (scopeId: string) => pluginManager.isEnabled(pluginId, scopeId),
      catalog: {
        listManifests: () => loadedPluginManifests,
        enabledFor: (candidatePluginId: string, scopeId: string) => pluginManager.isEnabled(candidatePluginId, scopeId),
        configFor: async (candidatePluginId: string, scopeId: string, actorIdentityId?: string | undefined) =>
          (await pluginManager.resolveConfig(candidatePluginId, scopeId, actorIdentityId)).config
      },
      botCapabilitiesFor: (groupWid: string) => transport.getGroupCapabilities(groupWid),
      getGroupMetadataSnapshot: (groupWid: string) => transport.getGroupMetadataSnapshot(groupWid),
      getCommunityLinkedGroups: (parentCommunityWid: string) =>
        transport.getCommunityLinkedGroups(parentCommunityWid),
      getGroupParticipants: (groupWid: string) => transport.getGroupParticipants(groupWid),
      getUserProfileNames: (wids: string[]) => transport.getUserProfileNames(wids),
      isKnownContact: (wid: string) => transport.isKnownContact(wid),
      getCurrentBotWid: async () => currentBotWid ?? await transport.getCurrentBotWid().catch(() => undefined),
      resolveIdentityAddress: (wid: string) => identityAddresses.resolveStableIdentity(wid),
      resolveIdentityReference: (reference: string) => identityAddresses.resolveStableIdentityReference(reference),
      resolveStableIdentityById: (identityId: string) => identityAddresses.resolveStableIdentityById(identityId),
      pollVoteReadbackFor: (pollWaMsgId, options) => transport.getPollVotes(pollWaMsgId, options),
      releasePollSendReceipt: (chatId, idempotencyKey) => {
        if (!transport.releasePollSendReceipt) {
          throw new Error('Authoritative whatsmeow poll history release is unavailable.');
        }
        return transport.releasePollSendReceipt(chatId, idempotencyKey, pluginId, {
          requiredProviderId: 'whatsmeow'
        });
      },
      protectedWidsForActions: async () => {
        const [ownerWid, subowners] = await Promise.all([
          ownerManager.getOwnerWid(),
          subownerManager.listSubowners()
        ]);
        return [...new Set([
          ...(ownerWid ? [ownerWid] : []),
          ...subowners.map((subowner) => subowner.wid)
        ])];
      },
      communityGroupWidForScope: pluginCommunityOperations.communityGroupWidForScope,
      communityAnnouncementGroupWidForScope: pluginCommunityOperations.communityAnnouncementGroupWidForScope,
      communityParentGroupWidForGroup: pluginCommunityOperations.communityParentGroupWidForGroup,
      isCommunityChildGroup: pluginCommunityOperations.isCommunityChildGroup,
      coveredGroupsForScope: (scopeId) => pluginScopeResolver.resolveGroupsForEffectiveScope(scopeId),
      currentMemberIdentityIdsForScope: (scopeId) =>
        identityAccess.currentManagedGroupMemberIdentityIdsForScope(scopeId),
      ensureChatArchivePolicyForScope: pluginCommunityOperations.ensureChatArchivePolicyForScope,
      createGroup: pluginCommunityOperations.createGroup,
      registerManagedGroup: pluginCommunityOperations.registerManagedGroup,
      detachManagedGroup: pluginCommunityOperations.detachManagedGroup,
      removeParticipant: pluginCommunityOperations.removeParticipant,
      leaveGroup: pluginCommunityOperations.leaveGroup,
      dismantleManagedGroup: pluginCommunityOperations.dismantleManagedGroup,
      getGroupInviteCode: (groupWid: string) => transport.getGroupInviteCode(groupWid),
      explainPermission: explainPluginPermission,
      executeCommand,
      executeAssistantToolPluginActions,
      commandInventory: () => router.listCommands(),
      assistantPlatformContext,
      assistantTools,
      assistantRunRegistry,
      resolveAssistantQuoteThread: resolveAssistantQuoteThreadForRuntime,
      rememberAssistantQuoteThreadMessage: rememberAssistantQuoteThreadMessageForRuntime,
      sendAssistantStatusText: async (status) => {
        await transport.sendText(status.chatId, status.text, {
          ...(status.quotePolicy ? { quotePolicy: status.quotePolicy } : {}),
          ...(status.quotedMessageId ? { quotedMessageId: status.quotedMessageId } : {})
        });
      },
      setConfig: async (scopeId: string, patch: Record<string, unknown>) => {
        const current = (await pluginManager.resolveConfig(pluginId, scopeId)).config;
        await pluginManager.configure(pluginId, scopeId, { ...current, ...patch });
      },
      configureIdentity: (scopeId: string, targetIdentityId: string, patch: Record<string, unknown>, actorIdentityId: string) =>
        pluginManager.configureIdentity(pluginId, scopeId, targetIdentityId, patch, actorIdentityId),
      unsetIdentityConfig: (scopeId: string, targetIdentityId: string, key: string, actorIdentityId: string) =>
        pluginManager.unsetIdentityConfig(pluginId, scopeId, targetIdentityId, key, actorIdentityId),
      enqueuePluginJob: (input: {
        jobName: string;
        scopeId?: string | undefined;
        groupId?: string | undefined;
        groupWid?: string | undefined;
        payload: unknown;
        runAt?: Date | undefined;
        delayMs?: number | undefined;
        dedupeKey?: string | undefined;
      }) => enqueuePluginJob(queue, {
        ...input,
        pluginId
      })
    };
  };
  const pluginServiceRegistrationContextFor = (plugin: (typeof loadedPlugins)[number]): PluginServiceRegistrationContext => {
    const pluginId = plugin.manifest.pluginId;
    const dataStore = new PrismaPluginDataStore(pluginId, prisma, {
      whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID
    });
    const databases = databaseRegistryFor(plugin);
    return {
      pluginId,
      manifest: plugin.manifest,
      config,
      flowEngine,
      logger: logger.child({ pluginId }),
      audit: new PrismaAuditLogger(prisma),
      dataStore,
      ephemeralStore: pluginEphemeralStores.create(pluginId),
      mediaStore: pluginMediaStore.forPlugin(pluginId),
      ...(databases ? { databases } : {}),
      services: pluginServiceRegistry.forPlugin(pluginId),
      identityAccess: new AccountPluginIdentityAccess(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID, pluginId, config.TOPOMARE_OIDC_ISSUER),
      queue,
      enqueuePluginJob: (input) => enqueuePluginJob(queue, { ...input, pluginId }),
      i18n,
      clockFor: (scopeId: string, context?: ScopeClockContext) => pluginManager.clockFor(scopeId, context),
      configFor: async (scopeId: string, actorIdentityId?: string | undefined) =>
        (await pluginManager.resolveConfig(pluginId, scopeId, actorIdentityId)).config,
      enabledFor: (scopeId: string) => pluginManager.isEnabled(pluginId, scopeId),
      setConfig: async (scopeId: string, patch: Record<string, unknown>) => {
        const current = (await pluginManager.resolveConfig(pluginId, scopeId)).config;
        await pluginManager.configure(pluginId, scopeId, { ...current, ...patch });
      },
      catalog: {
        listManifests: () => loadedPluginManifests,
        enabledFor: (candidatePluginId: string, scopeId: string) => pluginManager.isEnabled(candidatePluginId, scopeId),
        configFor: async (candidatePluginId: string, scopeId: string, actorIdentityId?: string | undefined) =>
          (await pluginManager.resolveConfig(candidatePluginId, scopeId, actorIdentityId)).config
      },
      botCapabilitiesFor: (groupWid: string) => transport.getGroupCapabilities(groupWid),
      getGroupParticipants: (groupWid: string) => transport.getGroupParticipants(groupWid),
      getUserProfileNames: (wids: string[]) => transport.getUserProfileNames(wids),
      isKnownContact: (wid: string) => transport.isKnownContact(wid),
      getCurrentBotWid: async () => currentBotWid ?? await transport.getCurrentBotWid().catch(() => undefined),
      resolveIdentityAddress: (wid: string) => identityAddresses.resolveStableIdentity(wid),
      resolveIdentityReference: (reference: string) => identityAddresses.resolveStableIdentityReference(reference),
      resolveStableIdentityById: (identityId: string) => identityAddresses.resolveStableIdentityById(identityId),
      protectedWidsForActions: async () => {
        const [ownerWid, subowners] = await Promise.all([
          ownerManager.getOwnerWid(),
          subownerManager.listSubowners()
        ]);
        return [...new Set([
          ...(ownerWid ? [ownerWid] : []),
          ...subowners.map((subowner) => subowner.wid)
        ])];
      },
    pollVoteReadbackFor: (pollWaMsgId, options) => transport.getPollVotes(pollWaMsgId, options),
      communityGroupWidForScope: pluginCommunityOperations.communityGroupWidForScope,
      communityAnnouncementGroupWidForScope: pluginCommunityOperations.communityAnnouncementGroupWidForScope,
      communityParentGroupWidForGroup: pluginCommunityOperations.communityParentGroupWidForGroup,
      isCommunityChildGroup: pluginCommunityOperations.isCommunityChildGroup,
      coveredGroupsForScope: (scopeId) => pluginScopeResolver.resolveGroupsForEffectiveScope(scopeId),
      currentMemberIdentityIdsForScope: (scopeId) =>
        identityAccess.currentManagedGroupMemberIdentityIdsForScope(scopeId),
      ensureChatArchivePolicyForScope: pluginCommunityOperations.ensureChatArchivePolicyForScope,
      createGroup: pluginCommunityOperations.createGroup,
      registerManagedGroup: pluginCommunityOperations.registerManagedGroup,
      detachManagedGroup: pluginCommunityOperations.detachManagedGroup,
      removeParticipant: pluginCommunityOperations.removeParticipant,
      leaveGroup: pluginCommunityOperations.leaveGroup,
      dismantleManagedGroup: pluginCommunityOperations.dismantleManagedGroup,
      getGroupInviteCode: (groupWid: string) => transport.getGroupInviteCode(groupWid),
      explainPermission: explainPluginPermission,
      platform: {
        transport,
        workflowTransport: transport,
        communityOperations: pluginCommunityOperations
      }
    };
  };
  const pluginExternalActionRegistrationContextFor = (
    plugin: (typeof loadedPlugins)[number]
  ): PluginExternalActionRegistrationContext => {
    const shared = pluginServiceRegistrationContextFor(plugin);
    return {
      ...shared,
      whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID,
      runtimeBindingId: config.RUNTIME_BINDING_ID,
      flowEngine,
      platform: {
        messaging: {
          sendText: (chatId, text, options, signal) => {
            signal?.throwIfAborted();
            return transport.sendText(chatId, text, options);
          }
        },
        contacts: {
          resolveIdentityReference: (reference, signal) => {
            signal?.throwIfAborted();
            return identityAddresses.resolveStableIdentityReference(reference);
          },
          getKnownContacts: (signal) => {
            signal?.throwIfAborted();
            return transport.getKnownContacts();
          },
          isKnownContact: (wid, signal) => {
            signal?.throwIfAborted();
            return transport.isKnownContact(wid);
          }
        },
        communityOperations: pluginCommunityOperations
      }
    };
  };
  for (const plugin of loadedPlugins) {
    pluginServiceRegistry.register(plugin, plugin.registerServices?.(pluginServiceRegistrationContextFor(plugin)));
    pluginExternalActionRegistry.register(
      plugin,
      plugin.registerExternalActions?.(pluginExternalActionRegistrationContextFor(plugin))
    );
  }
  officialEventsAdopt = async (body: unknown): Promise<unknown> => {
    const parsed = runtimeActionSchemas.officialEventsAdopt.parse(body);
    const plugin = loadedPlugins.find((candidate) => candidate.manifest.pluginId === EVENTS_PLUGIN_ID);
    if (!plugin) {
      throw new Error('official.community-events is not loaded in this bot runtime.');
    }
    return adoptEventLifecycle({
      context: pluginCommandContextFor(plugin, assistantTools),
      activeTransport: {
        sendText: (chatId, text, options) => transport.sendText(chatId, text, options)
      },
      adoption: parsed
    });
  };
  officialEventsTerminate = async (body: unknown): Promise<unknown> => {
    const parsed = runtimeActionSchemas.officialEventsTerminate.parse(body);
    const plugin = loadedPlugins.find((candidate) => candidate.manifest.pluginId === EVENTS_PLUGIN_ID);
    if (!plugin) {
      throw new Error('official.community-events is not loaded in this bot runtime.');
    }
    const context = pluginCommandContextFor(plugin, assistantTools);
    const runtime = requireOfficialCommandRuntime(context);
    const db = eventsDatabase(runtime.databases);
    const event = getEvent(db, parsed.eventId);
    if (!event || event.scopeId !== parsed.scopeId) {
      return {
        status: 'not_found',
        reason: `Unknown event ${parsed.eventId} in scope ${parsed.scopeId}.`
      };
    }
    return cancelEventLifecycle({
      context,
      runtime,
      db,
      event,
      actor: {
        wid: parsed.actorWid || OPERATOR_CONSOLE_ACTOR_WID,
        label: parsed.actorLabel || 'Operator Console'
      },
      calendarDisposition: parsed.calendarDisposition,
      deleteAnnouncementMessages: parsed.deleteAnnouncementMessages,
      deleteMessage: (messageId) => transport.deleteMessage(messageId),
      ...(parsed.reason ? { reason: parsed.reason } : {})
    });
  };
  officialEventsRetryCancellationCleanup = async (body: unknown): Promise<unknown> => {
    const parsed = runtimeActionSchemas.officialEventsRetryCancellationCleanup.parse(body);
    const plugin = loadedPlugins.find((candidate) => candidate.manifest.pluginId === EVENTS_PLUGIN_ID);
    if (!plugin) {
      throw new Error('official.community-events is not loaded in this bot runtime.');
    }
    const context = pluginCommandContextFor(plugin, assistantTools);
    const runtime = requireOfficialCommandRuntime(context);
    const event = getEvent(eventsDatabase(runtime.databases), parsed.eventId);
    if (!event || event.scopeId !== parsed.scopeId || event.eventStatus !== 'cancelled') {
      return { status: 'not_available', reason: 'The cancelled event was not found.' };
    }
    const retryAt = new Date().toISOString();
    const rearmedArtifacts = retryEventArtifactDeletionCleanup(
      eventsDatabase(runtime.databases),
      event.id,
      retryAt
    );
    if (rearmedArtifacts === 0) {
      return { status: 'not_available', reason: 'No cancellation messages require another cleanup attempt.' };
    }
    await runtime.enqueuePluginJob({
      jobName: EVENTS_JOBS.cancellationCleanup,
      scopeId: event.scopeId,
      ...(event.groupId ? { groupId: event.groupId } : {}),
      ...(event.groupWid ? { groupWid: event.groupWid } : {}),
      payload: { eventId: event.id },
      dedupeKey: `${EVENTS_JOBS.cancellationCleanup}:${event.id}:operator:${retryAt}`
    });
    return { status: 'queued', eventId: event.id, rearmedArtifacts };
  };
  officialEventsCalendarHintReplay = async (body: unknown): Promise<unknown> => {
    const plugin = loadedPlugins.find((candidate) => candidate.manifest.pluginId === EVENTS_PLUGIN_ID);
    if (!plugin) {
      throw new Error('official.community-events is not loaded in this bot runtime.');
    }
    return replayInitialEventCalendarHint({
      context: pluginCommandContextFor(plugin, assistantTools),
      activeTransport: {
        sendText: (chatId, text, options) => transport.sendText(chatId, text, options)
      },
      request: body
    });
  };
  officialEventsResumeProvisioning = async (body: unknown): Promise<unknown> => {
    if (!pluginEventDispatcher) {
      throw new Error('Plugin event dispatcher is not initialized.');
    }
    const parsed = runtimeActionSchemas.officialEventsResumeProvisioning.parse(body);
    return resumeEventProvisioningFromOperator({
      context: pluginEventDispatcher.runtimeContextForPlugin(EVENTS_PLUGIN_ID),
      ...parsed,
      actorWid: parsed.actorWid || OPERATOR_CONSOLE_ACTOR_WID,
      actorLabel: parsed.actorLabel || 'Operator Console'
    });
  };
  officialEventsRetryPreCreateProvisioning = async (body: unknown): Promise<unknown> => {
    if (!pluginEventDispatcher) {
      throw new Error('Plugin event dispatcher is not initialized.');
    }
    const parsed = runtimeActionSchemas.officialEventsRetryPreCreateProvisioning.parse(body);
    return enqueueEventPreCreateProvisioningRecovery({
      context: pluginEventDispatcher.runtimeContextForPlugin(EVENTS_PLUGIN_ID),
      scopeId: parsed.scopeId,
      eventId: parsed.eventId,
      expectedUpdatedAt: parsed.expectedUpdatedAt
    });
  };
  officialEventsReplaceRejectedChild = async (body: unknown): Promise<unknown> => {
    if (!pluginEventDispatcher) {
      throw new Error('Plugin event dispatcher is not initialized.');
    }
    const parsed = runtimeActionSchemas.officialEventsReplaceRejectedChild.parse(body);
    const context = pluginEventDispatcher.runtimeContextForPlugin(EVENTS_PLUGIN_ID);
    const db = eventsDatabase(context.databases);
    const event = getEvent(db, parsed.eventId);
    if (!event || event.scopeId !== parsed.scopeId) {
      return {
        status: 'not_found',
        reason: `Unknown event ${parsed.eventId} in scope ${parsed.scopeId}.`
      };
    }
    if (!context.communityGroupWidForScope) {
      throw new Error('Plugin runtime does not expose the managed community mapping.');
    }
    const parentCommunityJid = await context.communityGroupWidForScope(parsed.scopeId);
    if (!parentCommunityJid) {
      return {
        status: 'rejected',
        reason: `Scope ${parsed.scopeId} has no configured parent community.`,
        event
      };
    }
    return replaceRejectedEventChildFromOperator({
      context,
      ...parsed,
      actorWid: parsed.actorWid || OPERATOR_CONSOLE_ACTOR_WID,
      actorLabel: parsed.actorLabel || 'Operator Console',
      expectedParentCommunityJid: parentCommunityJid,
      probeRejectedChildLink: async () => {
        const current = getEvent(db, parsed.eventId);
        const creatorIdentityId = current?.actorIdentityId?.trim();
        if (!current || current.scopeId !== parsed.scopeId || !creatorIdentityId) {
          throw new Error(`Event ${parsed.eventId} has no authoritative creator identity.`);
        }
        const creatorReference = getEventRequiredCreatorReference(
          db,
          current.id,
          creatorIdentityId
        );
        if (!creatorReference) {
          throw new Error(`Event ${current.id} has no authoritative required-creator checkpoint.`);
        }
        const creatorEvidence = await identityAddresses.resolveGroupParticipantEvidenceByIdentityId(
          creatorReference.identityId
        );
        identityAddresses.correlateGroupParticipantEvidence(
          [creatorEvidence],
          { jid: creatorReference.participantWid }
        );
        return transport.probeCommunitySubgroupLink(
          parsed.rejectedSubgroupChatId,
          parentCommunityJid,
          [creatorEvidence]
        );
      }
    });
  };
  officialEventsRecoverJobs = async (): Promise<unknown> => {
    if (!pluginEventDispatcher) {
      throw new Error('Plugin event dispatcher is not initialized.');
    }
    const context = pluginEventDispatcher.runtimeContextForPlugin(EVENTS_PLUGIN_ID);
    const enqueued = await recoverEventJobs(context);
    return { enqueued };
  };
  assistantTools.push(...loadedPlugins.flatMap((plugin) =>
    plugin.registerAssistantTools?.(pluginCommandContextFor(plugin, [])) ?? []
  ));

  registerHelpCommand(router, {
    catalog: assistantCatalog,
    explainPermission: (input) => pluginPolicy.explainIdentity(input),
    hasCurrentManagedGroupMembership: (input) =>
      identityAccess.hasCurrentManagedGroupMembershipForIdentity({
        identityId: input.actorIdentityId,
        ...(input.scopeId ? { scopeId: input.scopeId } : {}),
        ...(input.groupId ? { groupId: input.groupId } : {}),
        ...(input.groupWid ? { groupWid: input.groupWid } : {}),
        ...(input.mode ? { mode: input.mode } : {})
      }),
    privateManagedTargetResolver,
    presentNavigation: (input) => helpNavigationPrompt.start(input),
    resolveScopedTranslation: async ({ context, scopeId }) => {
      const locale = await i18n.resolveLocale({
        message: context.message,
        actor: context.actor,
        scopeId
      });
      return {
        locale: locale.locale,
        t: i18n.translator(locale.locale, locale.languagePackScopes)
      };
    },
    resolveNaturalLanguageHelp: async (input) => {
      const scopeId = input.target.scopeId;
      const actor = input.context.actor;
      if (!scopeId || !actor) {
        return undefined;
      }
      const actorAddress = requireStableIdentityAddress(actor);
      if (!(await pluginManager.isEnabled(assistantManifest.pluginId, scopeId))) {
        return undefined;
      }
      const platformAdmin = !input.target.groupId && !input.target.groupWid &&
        await identityAccess.hasPlaneForIdentity({
          identityId: actorAddress.identityId,
          plane: 'bot_admin'
        });
      const assistantConfig = parseAssistantConfig(
        (await pluginManager.resolveConfig(
          assistantManifest.pluginId,
          scopeId,
          actorAddress.identityId
        )).config
      );
      if (input.query.trim().length > assistantConfig.maxQuestionLength) {
        return undefined;
      }
      const result = await askAssistantHelp({
        message: input.context.message,
        actor,
        scopeId,
        ...(input.target.groupId ? { groupId: input.target.groupId } : {}),
        ...(input.target.groupWid ? { groupWid: input.target.groupWid } : {}),
        ...(input.context.managementMode ? { managementMode: input.context.managementMode } : {}),
        plane: platformAdmin ? 'platform_admin' : 'managed_group',
        invocation: 'direct',
        chatSurface: input.target.surface,
        query: input.query,
        snapshot: input.snapshot,
        config: assistantConfig,
        runtime: {
          config,
          ephemeralStore: assistantEphemeralStore,
          explainPermission: explainPluginPermission,
          runRegistry: assistantRunRegistry,
          resolveLocale: (localeInput) => i18n.resolveLocale(localeInput),
          translateResolvedLocale: (locale) => i18n.translator(locale.locale, locale.languagePackScopes)
        }
      });
      if (result.pluginActions.length > 0) {
        await pluginActionExecutor.executeMany({
          pluginId: assistantManifest.pluginId,
          manifest: assistantManifest,
          scopeId,
          actorIdentityId: actorAddress.identityId,
          ...(input.target.groupId ? { groupId: input.target.groupId } : {}),
          ...(input.target.groupWid ? { groupWid: input.target.groupWid } : {}),
          ...(input.context.managementMode ? { managementMode: input.context.managementMode } : {}),
          deliveryClass: OutboxDeliveryClass.INTERACTIVE,
          actions: result.pluginActions
        });
      }
      return result.kind === 'selection'
        ? { selection: result.selection, explanation: result.explanation }
        : undefined;
    }
  });
  registerOwnerCommands(router, ownerManager, flowEngine, dispatchFlowPromptLock);
  registerSubownerCommands(router, subownerManager);
  registerAccountCommands(router, accountManager);
  registerPermissionCommands(router, permissionManager);
  registerGroupCommands(router, groupManager);
  registerScopeCommands(router, scopeManager);
  registerAuditCommands(router, auditService);
  registerOpsCommands(router, opsService, outbox);
  registerChatArchiveCommands(router, {
    archive: chatArchive,
    access: chatArchiveAccess,
    exporter: chatArchiveExporter,
    runtimeConfig,
    config,
    flowEngine,
    audit: new PrismaAuditLogger(prisma)
  });
  registerPluginCommands(router, pluginManager, permissionManager);
  registerLanguageCommands(router, i18n);
  for (const plugin of loadedPlugins) {
    await plugin.registerCommands?.(pluginCommandContextFor(plugin, assistantTools));
    const declaredCancellations = new Map(plugin.manifest.cancellation.workflows.map((workflow) => [workflow.id, workflow]));
    const registrations = plugin.registerCancellations?.(pluginCommandContextFor(plugin, assistantTools)) ?? [];
    const registeredWorkflowIds = new Set<string>();
    for (const registration of registrations) {
      const workflow = declaredCancellations.get(registration.workflowId);
      if (!workflow) {
        throw new Error(`Plugin ${plugin.manifest.pluginId} registered undeclared cancellation workflow ${registration.workflowId}.`);
      }
      if (workflow.mode !== 'plugin-handler' && workflow.mode !== 'core-flow') {
        throw new Error(`Plugin ${plugin.manifest.pluginId} registered non-handler cancellation workflow ${registration.workflowId}.`);
      }
      registeredWorkflowIds.add(registration.workflowId);
      pluginCancellationHandlers.push({
        ...registration,
        pluginId: plugin.manifest.pluginId
      });
    }
    const missingHandler = plugin.manifest.cancellation.workflows.find((workflow) =>
      workflow.mode === 'plugin-handler' && !registeredWorkflowIds.has(workflow.id)
    );
    if (missingHandler) {
      throw new Error(`Plugin ${plugin.manifest.pluginId} must register cancellation workflow ${missingHandler.id}.`);
    }
  }
  assertHelpCoverage(router.listCommands(), loadedPluginManifests);

  const inboundIngress = new RuntimeIngressDrain(false);
  let pluginRuntimeInitializationInFlight: Promise<void> | undefined;
  let pluginRuntimeInitialized = false;
  initializeVerifiedPluginRuntime = async (): Promise<void> => {
    if (pluginRuntimeInitialized) {
      return;
    }
    if (pluginRuntimeInitializationInFlight) {
      return pluginRuntimeInitializationInFlight;
    }
    const initialization = (async () => {
      const ownedDataReconciliation = await reconcilePluginOwnedDataAtRuntimeStartup({
        db: prisma,
        transport,
        whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID,
        consumerKey: activePluginRuntime.snapshot().consumerKey,
        processInstanceId: activePluginRuntime.snapshot().processInstanceId
      });
      logger.info(ownedDataReconciliation, 'Plugin-owned data startup reconciliation completed');
      await pluginEventDispatcher.initialize();
      const recoveredInteractiveBurst = await outbox.recoverDeliveryFairness();
      const startupRecovery = await recoverStartupJobs(
        queue,
        outboxQueue,
        outbox,
        prisma,
        config.RUNTIME_BINDING_ID
      );
      logger.info({ recoveredInteractiveBurst }, 'Outbox delivery fairness state recovered');
      logger.info(startupRecovery, 'Startup job recovery completed');
      await recoverPendingObjectStateArchiveUpdates('post-start');
      startObjectStateArchiveRecoveryTimer();
      await sweepArchiveRetention('post-start');
      startArchiveRetentionTimer();
      pluginRuntimeInitialized = true;
    })();
    pluginRuntimeInitializationInFlight = initialization;
    try {
      await initialization;
    } finally {
      if (pluginRuntimeInitializationInFlight === initialization) {
        pluginRuntimeInitializationInFlight = undefined;
      }
    }
  };
  try {
    await server.listen({ host: config.APP_HOST, port: config.APP_PORT });
    logger.info({ url: `${config.APP_BASE_URL}/health` }, 'HTTP server started');
    await transport.start(inboundIngress.wrap({
      onQrCode: async (qr) => {
        const providerId = qr.providerId;
        const primaryProviderQr = !providerId || providerId === config.WA_PRIMARY_TRANSPORT_PROVIDER;
        if (primaryProviderQr) {
          runtimeStatus.whatsappReady = false;
          runtimeStatus.state = 'starting';
        }
        runtimeStatus.qrCode = qr;
        delete runtimeStatus.lastError;
        const qrUpdate = {
          qrCodeJson: qr as unknown as Prisma.InputJsonValue,
          lastQrAt: new Date(),
          pairingCodeJson: Prisma.JsonNull,
          lastError: null
        };
        await updateRuntimeWhatsAppSession(primaryProviderQr
          ? {
              state: WhatsAppSessionState.QR_WAITING,
              wid: null,
              account: { disconnect: true },
              ...qrUpdate
            }
          : qrUpdate);
      },
      onPairingCode: async (code, providerId) => {
        const receivedAt = new Date();
        const expiresAt = new Date(receivedAt.getTime() + config.WA_PAIRING_CODE_INTERVAL_MS);
        const primaryProviderPairing = !providerId || providerId === config.WA_PRIMARY_TRANSPORT_PROVIDER;
        if (primaryProviderPairing) {
          runtimeStatus.whatsappReady = false;
          runtimeStatus.state = 'starting';
        }
        runtimeStatus.pairingCode = {
          code,
          ...(providerId ? { providerId } : {}),
          receivedAt: receivedAt.toISOString(),
          expiresAt: expiresAt.toISOString()
        };
        delete runtimeStatus.lastError;
        const pairingCodeJson = {
          code,
          ...(providerId ? { providerId } : {}),
          receivedAt: receivedAt.toISOString(),
          expiresAt: expiresAt.toISOString()
        };
        await updateRuntimeWhatsAppSession({
          ...(primaryProviderPairing ? { state: WhatsAppSessionState.PAIRING_CODE_WAITING } : {}),
          pairingCodeJson,
          lastError: null
        });
      },
      onPairingCodeError: async (message) => {
        runtimeStatus.whatsappReady = false;
        runtimeStatus.state = 'starting';
        runtimeStatus.lastError = `Pairing code request failed: ${message}`;
        delete runtimeStatus.pairingCode;
        await updateRuntimeWhatsAppSession({ lastError: message });
      },
      onReady: async (botWid, info) => {
        await handleTransportReady(botWid, "ready-event", info);
      },
      onDisconnected: async (reason) => {
        currentBotWid = undefined;
        currentBotIdentityId = undefined;
        runtimeStatus.whatsappReady = false;
        runtimeStatus.state = 'disconnected';
        runtimeStatus.lastDisconnectedAt = new Date().toISOString();
        runtimeStatus.lastError = reason;
        delete runtimeStatus.botWid;
        await updateRuntimeWhatsAppSession({
          state: WhatsAppSessionState.DISCONNECTED,
          disconnectedAt: new Date(),
          lastError: reason
        });
        stopCapabilityRefreshTimer();
        stopParticipantRefreshTimer();
      },
      onMessage: async (observation) => {
        const message = observation.message;
        const receivedAt = new Date();
        const admission = await admitInboundMessage({
          observation,
          receivedAt,
          classify: (candidate) => accountRouting.classifyMessage(candidate),
          archive: (candidate) => archiveIncomingMessage(candidate),
          remember: (candidate) => messageLedger.remember(candidate),
          claim: (candidate, accountId) => accountRouting.claimMessageProcessing(candidate, accountId),
          release: (candidate, accountId) => accountRouting.releaseMessageProcessing(candidate, accountId),
          operate: async (message) => {
            await rememberOutboundAssistantThreadMessage({
              store: assistantThreadStore,
              message,
              source: 'self_message'
            }).catch((error) => {
              logger.debug({ error, messageId: message.id, chatId: message.chatId }, 'Unable to remember outbound assistant quote-thread message');
            });
            const actor = await resolveMessageActor(message, identityAddresses, transport);
            const actorMessage = messageWithActor(message, actor);
            const actorAddress = requireStableIdentityAddress(actor);
            const ownerIdentityId = await ownerManager.getOwnerIdentityId();
            const ownerSelfMessage =
              actorMessage.fromMe &&
              actorMessage.context === 'private' &&
              actorAddress.identityId === ownerIdentityId;
            if (await observeFlowPromptReply(actorMessage)) {
              return;
            }
            if (actorMessage.fromMe && !ownerSelfMessage) {
              return;
            }
            const normalizedBody = actorMessage.body.trim().toLowerCase();
            if (
              actorMessage.context === 'private'
              && !(await identityAccess.mayReceivePrivateMessageForIdentity(
                actorAddress.identityId
              ))
            ) {
              const classification = await knownAccounts.classifyIdentity({
                identityId: actorAddress.identityId,
                transport
              });
              if (!classification.known) {
                return;
              }
              const isHelpRequest = normalizedBody === '/help' || normalizedBody.startsWith('/help ');
              const isOwnerOnboardingRequest = normalizedBody === '/om new-owner' || normalizedBody.startsWith('/om new-owner ');
              if (classification.type === 'bot_contact' && !isHelpRequest && !isOwnerOnboardingRequest) {
                return;
              }
            }

            if (await handleCancelCommand(actorMessage, actor)) {
              return;
            }
            if (coreFlowControlCommand(actorMessage.body) === 'back') {
              const locale = await i18n.resolveLocale({
                message: actorMessage,
                actor
              });
              const t = i18n.translator(locale.locale, locale.languagePackScopes);
              if (await flowEngine.handleBackCommand(actorMessage, { actor, t })) {
                return;
              }
            }

            if (actorMessage.context === 'group') {
              await groupManager.ensureCommunityInheritanceForGroup(actorMessage.chatId, transport);
              await identityAccess.rememberManagedGroupParticipantForIdentity({
                identityId: actorAddress.identityId,
                chatId: actorMessage.chatId
              });
              const isQuoteReplyToBot = actorMessage.replyTo
                ? await messageLedger.isKnownBotMessage({
                    waMsgId: actorMessage.replyTo.messageId,
                    chatId: actorMessage.chatId
                  })
                : false;
              assistantAmbientStore.remember(actorMessage, actorAddress.identityId);
              await pluginEventDispatcher.dispatchMessage({
                message: actorMessage,
                actorWid: actor.wid,
                isCommandLike: actorMessage.body.trim().startsWith('/'),
                mentionsBot: await messageMentionsCurrentBot(actorMessage),
                isQuoteReplyToBot,
                ...(currentBotIdentityId ? { botIdentityId: currentBotIdentityId } : {}),
                receivedAt
              });
            }
            if (actorMessage.context === 'private') {
              const isQuoteReplyToBot = actorMessage.replyTo
                ? await messageLedger.isKnownBotMessage({
                    waMsgId: actorMessage.replyTo.messageId,
                    chatId: actorMessage.chatId
                  })
                : false;
              await pluginEventDispatcher.dispatchMessage({
                message: actorMessage,
                actorWid: actor.wid,
                isCommandLike: actorMessage.body.trim().startsWith('/'),
                mentionsBot: await messageMentionsCurrentBot(actorMessage),
                isQuoteReplyToBot,
                ...(currentBotIdentityId ? { botIdentityId: currentBotIdentityId } : {}),
                receivedAt
              });
            }

            await routeReplyOrCommand({
              message: actorMessage,
              actor,
              commandRouter: router,
              flowLookup: flowEngine,
              transport,
              flowTranslator: async ({ message: flowMessage, actor: flowActor }) => {
                const locale = await i18n.resolveLocale({ message: flowMessage, actor: flowActor });
                return i18n.translator(locale.locale, locale.languagePackScopes);
              },
              outbox,
              queue,
              pluginActionExecutor,
              pluginManifests: loadedPluginManifests,
              privateManagedTargetFlow,
              textFallback: ({ message, actor: fallbackActor, text }) =>
                handlePrivateAssistantFallback({ message, actor: fallbackActor, text })
            });
          }
        });
        if (admission.outcome !== 'processed') {
          logger.debug({
            sourceEventId: observation.sourceEventId,
            observationKind: observation.kind,
            messageId: message.id,
            chatId: message.chatId,
            accountId: admission.accountId,
            reason: admission.reason,
            archived: admission.archived
          }, 'Skipped operational handling for account WhatsApp message observation');
        }
      },
      onPollVote: async (vote) => {
        const receivedAt = new Date();
        const routeDecision = await accountRouting.routePollVote(vote);
        if (routeDecision.disposition === 'ignore') {
          logger.debug({
            pollWaMsgId: vote.pollWaMsgId,
            pollChatId: vote.pollChatId,
            accountId: routeDecision.accountId,
            reason: routeDecision.reason
          }, 'Skipped account poll vote');
          return;
        }
        const archiveResult = await chatArchive.archivePollVote(vote, receivedAt).catch((error) => {
          logger.warn({
            error,
            pollWaMsgId: vote.pollWaMsgId,
            pollChatId: vote.pollChatId,
            sourceWaMsgId: (vote as typeof vote & { sourceWaMsgId?: string | undefined }).sourceWaMsgId
          }, 'Poll vote archive write failed');
          return undefined;
        });
        if (archiveResult && !archiveResult.archived) {
          logger.debug({
            pollWaMsgId: vote.pollWaMsgId,
            pollChatId: vote.pollChatId,
            sourceWaMsgId: archiveResult.sourceWaMsgId,
            reason: archiveResult.reason
          }, 'Poll vote was not eligible for the chat archive');
        }
        if (archiveResult?.archived) {
          await acknowledgeArchivedObjectStateUpdate(archiveResult.sourceWaMsgId, 'poll_vote');
        }
        if (routeDecision.disposition !== 'process') {
          logger.debug({
            pollWaMsgId: vote.pollWaMsgId,
            pollChatId: vote.pollChatId,
            accountId: routeDecision.accountId,
            reason: routeDecision.reason,
            archived: archiveResult?.archived === true
          }, 'Skipped operational handling for account poll vote');
          return;
        }
        const prompt = await flowEngine.observeVote(vote, transport);
        if (prompt.handled) {
          if (prompt.locked) {
            await dispatchFlowPromptLock(prompt.lock);
          }
          return;
        }
        if (vote.pollChatId?.trim().toLowerCase().endsWith('@g.us')) {
          await groupManager.ensureCommunityInheritanceForGroup(vote.pollChatId, transport);
        }
        await pluginEventDispatcher.dispatchPollVote({ vote, receivedAt });
      },
      onObjectStateUpdate: async (update) => {
        const routeDecision = await accountRouting.routeObjectStateUpdate(update);
        if (routeDecision.disposition === 'ignore') {
          logger.debug({
            sourceWaMsgId: update.sourceWaMsgId,
            targetWaMsgId: update.targetWaMsgId,
            chatId: update.chatId,
            kind: update.payload.kind,
            accountId: routeDecision.accountId,
            reason: routeDecision.reason
          }, 'Skipped account WhatsApp object state update');
          return;
        }
        const archiveResult = await chatArchive.archiveTransportObjectStateUpdate(update).catch((error) => {
          logger.warn({
            error,
            sourceWaMsgId: update.sourceWaMsgId,
            targetWaMsgId: update.targetWaMsgId,
            chatId: update.chatId,
            kind: update.payload.kind
          }, 'WhatsApp object state archive write failed');
          return undefined;
        });
        if (archiveResult && !archiveResult.archived) {
          logger.debug({
            sourceWaMsgId: update.sourceWaMsgId,
            targetWaMsgId: update.targetWaMsgId,
            chatId: update.chatId,
            kind: update.payload.kind,
            reason: archiveResult.reason
          }, 'WhatsApp object state update was not eligible for the chat archive');
        }
        if (archiveResult?.archived) {
          await acknowledgeArchivedObjectStateUpdate(archiveResult.sourceWaMsgId, update.payload.kind);
        }
      },
      onParticipantChange: async (event) => {
        await groupManager.ensureCommunityInheritanceForGroup(event.chatId, transport);
        await syncParticipantChangeMembership(event);
        await pluginEventDispatcher.dispatchParticipantChange({
          event,
          botIdentityIds: currentBotIdentityId ? [currentBotIdentityId] : [],
          receivedAt: new Date()
        });
      }
    }, ['onQrCode', 'onPairingCode', 'onPairingCodeError', 'onReady', 'onDisconnected']));
    if (!worker) {
      const botWid = await transport.getCurrentBotWid().catch((error) => {
        logger.warn({ error }, "Unable to confirm WhatsApp readiness after transport start");
        return undefined;
      });
      if (botWid) {
        await handleTransportReady(botWid, "post-start-health");
      }
    }
    startPrimaryProviderRefreshTimer();
    void refreshPrimaryTransportProviderFromDb('post-start');
  } catch (error) {
    runtimeStatus.whatsappReady = false;
    runtimeStatus.state = 'failed';
    runtimeStatus.lastError = runtimeErrorMessage(error);
    await transport.stop().catch((stopError) => {
      logger.warn({ error: describeRuntimeError(stopError) }, 'Unable to stop transport after runtime startup failure');
    });
    throw error;
  }

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    runtimeDraining = true;
    void (async () => {
      let drainAcknowledged = false;
      try {
        await activePluginRuntime.markDraining();
        drainAcknowledged = true;
      } catch (error) {
        logger.warn({ error: describeRuntimeError(error) }, 'Failed to mark plugin runtime draining');
      }
      try {
        stopPrimaryProviderRefreshTimer();
        stopCapabilityRefreshTimer();
        stopParticipantRefreshTimer();
        stopObjectStateArchiveRecoveryTimer();
        stopArchiveRetentionTimer();
        const inboundDrained = inboundIngress.beginDrain();
        await Promise.all([server.close(), inboundDrained]);
        await primaryProviderRefreshInFlight;
        // Readiness and refresh ingress are now fenced and drained, so the
        // embedded worker reference is stable and cannot be recreated after
        // this close.
        await worker?.close();
        await assistantWorker?.close();
        await outboxWorker?.close();
        await transport.stop();
        await pluginEventDispatcher?.shutdown();
        await queue.close();
        await assistantContinuationQueue.close();
        await outboxQueue.close();
        await pluginEphemeralStores.close();
        for (const registry of pluginDatabaseRegistries) {
          registry.closeAll();
        }
        if (drainAcknowledged) {
          await activePluginRuntime.markStopped();
        }
      } catch (error) {
        logger.warn({ error: describeRuntimeError(error) }, 'Plugin runtime shutdown did not reach a durable stopped acknowledgement');
      } finally {
        process.exit(0);
      }
    })();
  };

  activePluginRuntime.startMonitor(() => shutdown());

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

void main().catch(async (error) => {
  if (startupPluginRuntimeActivation?.snapshot().state === PluginRuntimeActivationState.LOADING) {
    await startupPluginRuntimeActivation.markFailed(error).catch((activationError) => {
      logger.warn({ error: activationError }, 'Failed to record plugin runtime activation failure');
    });
  }
  logger.error({ error: describeRuntimeError(error) }, 'Application failed');
  process.exit(1);
});

function runtimeErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function describeRuntimeError(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack
    };
  }
  return { message: String(error) };
}

function isWhatsappWebFeatureProviderNavigationRace(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return error.message.includes('Execution context was destroyed') &&
    Boolean(error.stack?.includes('whatsapp-web.js/src/Client.js'));
}

const OPERATOR_CONSOLE_ACTOR_WID = 'operator-console@system';
const runtimeGroupChatIdSchema = z.string().trim().regex(/^[^\s@]+@g\.us$/i).transform((value) => value.toLowerCase());
const runtimeArchiveChatIdSchema = z.string().trim().regex(/^[^\s@]+@(g\.us|c\.us|lid|s\.whatsapp\.net)$/i).transform((value) => value.toLowerCase());
const runtimeTransportProviderIdSchema = z.string().trim().min(1);
const runtimeActionSchemas = {
  groupChat: z.object({
    chatId: runtimeGroupChatIdSchema
  }),
  groupAdd: z.object({
    chatId: runtimeGroupChatIdSchema,
    displayName: z.string().trim().min(1).optional()
  }),
  groupCreate: z.object({
    title: z.string().trim().min(1),
    participantWids: z.array(z.string().trim().min(1)).default([]),
    scopeId: z.string().trim().min(1).optional(),
    autoSendInviteV4: z.boolean().optional()
  }).strict(),
  communityChildCreate: z.object({
    title: z.string().trim().min(1),
    creatorParticipantIdentityId: z.string().trim().min(1),
    participantWids: z.array(z.string().trim().min(1)).default([]),
    parentCommunityChatId: runtimeGroupChatIdSchema,
    scopeId: z.string().trim().min(1).optional()
  }).strict(),
  communityCreate: z.object({
    title: z.string().trim().min(1),
    description: z.string().trim().optional()
  }).strict(),
  groupSettings: z.object({
    chatId: runtimeGroupChatIdSchema,
    subject: z.string().trim().min(1).optional(),
    description: z.string().optional(),
    messagesAdminsOnly: z.boolean().optional(),
    infoAdminsOnly: z.boolean().optional()
  }).strict(),
  groupParticipants: z.object({
    chatId: runtimeGroupChatIdSchema,
    participantWids: z.array(z.string().trim().min(1)).min(1)
  }).strict(),
  groupParticipant: z.object({
    chatId: runtimeGroupChatIdSchema,
    participantWid: z.string().trim().min(1)
  }).strict(),
  communityLink: z.object({
    communityChatId: runtimeGroupChatIdSchema,
    childChatId: runtimeGroupChatIdSchema
  }).strict(),
  communityDismantle: z.object({
    chatId: runtimeGroupChatIdSchema
  }).strict(),
  accountDisplayName: z.object({
    displayName: z.string().trim().min(1)
  }).strict(),
  nativeControlMutation: z.object({
    controlId: z.string().trim().min(1).optional(),
    chatId: runtimeGroupChatIdSchema,
    value: z.unknown().optional()
  }).strict(),
  sendGroupHistoryManual: z.object({
    scopeId: z.string().trim().min(1),
    chatId: runtimeGroupChatIdSchema,
    recipientWids: z.array(z.string().trim().min(1)).min(1).max(10)
  }).strict(),
  addressBookSyncBackfill: z.object({
    scopeId: z.string().trim().min(1),
    chatId: runtimeGroupChatIdSchema.optional(),
    participantWids: z.array(z.string().trim().min(1)).max(2000).optional(),
    mode: z.enum(['unknown-members', 'repair-phone-fallbacks']).default('unknown-members'),
    dryRun: z.boolean().default(true),
    actorWid: z.string().trim().min(1).optional()
  }).strict(),
  groupScopeLink: z.object({
    scopeId: z.string().trim().min(1),
    chatId: runtimeGroupChatIdSchema
  }),
  groupCommunityInherit: z.object({
    chatId: runtimeGroupChatIdSchema,
    enabled: z.boolean()
  }),
  chatArchiveReplay: z.object({
    chatId: runtimeArchiveChatIdSchema.optional(),
    chatIds: z.array(runtimeArchiveChatIdSchema).optional(),
    mode: z.enum(['policy', 'allKnownNonEmptyChats', 'knownPrivateChats']).optional(),
    limit: z.number().int().positive().max(5_000).optional(),
    since: z.string().trim().datetime().optional(),
    until: z.string().trim().datetime().optional(),
    fromMe: z.boolean().optional()
  }).strict(),
  chatArchiveDelete: z.object({
    chatId: runtimeArchiveChatIdSchema
  }).strict(),
  transportPairingCode: z.object({
    providerId: runtimeTransportProviderIdSchema,
    phoneNumber: z.string().trim().optional(),
    showNotification: z.boolean().optional(),
    intervalMs: z.number().int().positive().optional()
  }).strict(),
  transportProvider: z.object({
    providerId: runtimeTransportProviderIdSchema
  }).strict(),
  transportPollVotes: z.object({
    pollWaMsgId: z.string().trim().min(1)
  }).strict(),
  officialEventsAdopt: z.object({
    eventId: z.string().trim().min(1).optional(),
    scopeId: z.string().trim().min(1),
    mode: z.enum(['poll', 'group']),
    profileId: z.string().trim().min(1),
    answers: z.record(z.string()).default({}),
    locale: z.string().trim().min(1).optional(),
    pollWaMsgId: z.string().trim().min(1).optional(),
    subgroupChatId: runtimeGroupChatIdSchema.optional(),
    eventLocation: z.object({
      source: z.enum(['question', 'fixed']),
      displayLabel: z.string().trim().min(1),
      resolvedLabel: z.string().trim().min(1),
      latitude: z.number().min(-90).max(90),
      longitude: z.number().min(-180).max(180),
      timezone: z.string().trim().min(1),
      query: z.string().trim().min(1).optional(),
      provider: z.string().trim().min(1).optional(),
      providerRef: z.string().trim().min(1).optional()
    }).strict().optional(),
    actorIdentityId: z.string().trim().min(1)
  }).strict(),
  officialEventsTerminate: z.object({
    scopeId: z.string().trim().min(1),
    eventId: z.string().trim().min(1),
    reason: z.string().trim().min(1).max(500).optional(),
    calendarDisposition: z.enum(['cancelled', 'hidden']).default('hidden'),
    deleteAnnouncementMessages: z.boolean().default(true),
    actorWid: z.string().trim().min(1).optional(),
    actorLabel: z.string().trim().min(1).optional()
  }).strict(),
  officialEventsRetryCancellationCleanup: z.object({
    scopeId: z.string().trim().min(1),
    eventId: z.string().trim().min(1)
  }).strict(),
  officialEventsResumeProvisioning: z.object({
    scopeId: z.string().trim().min(1),
    eventId: z.string().trim().min(1),
    subgroupChatId: runtimeGroupChatIdSchema,
    subgroupTitle: z.string().trim().min(1).optional(),
    participants: z.record(z.object({
      statusCode: z.number().int().optional(),
      message: z.string().optional(),
      isGroupCreator: z.boolean(),
      isInviteV4Sent: z.boolean()
    }).strict()).optional(),
    actorWid: z.string().trim().min(1).optional(),
    actorLabel: z.string().trim().min(1).optional()
  }).strict(),
  officialEventsRetryPreCreateProvisioning: z.object({
    scopeId: z.string().trim().min(1),
    eventId: z.string().trim().min(1),
    expectedUpdatedAt: z.string().datetime()
  }).strict(),
  officialEventsReplaceRejectedChild: z.object({
    scopeId: z.string().trim().min(1),
    eventId: z.string().trim().min(1),
    rejectedSubgroupChatId: runtimeGroupChatIdSchema,
    expectedUpdatedAt: z.string().datetime(),
    expectedProvisioningGeneration: z.string().trim().min(1),
    expectedProvisioningAttempt: z.number().int().positive(),
    expectedProvisioningHaltedAt: z.string().datetime(),
    operationId: z.string().uuid(),
    failureKind: z.literal('community_link_rejected'),
    confirm: z.literal(true),
    reason: z.string().trim().min(1).max(1_000),
    actorWid: z.string().trim().min(1).optional(),
    actorLabel: z.string().trim().min(1).optional()
  }).strict(),
  ownerSession: z.object({
    sessionId: z.string().trim().min(1)
  })
};

function createRuntimeAdminActions(input: {
  groups: GroupManager;
  accounts: AccountManager;
  owners: OwnerManager;
  i18n: I18nService;
  config: Awaited<ReturnType<typeof loadConfigWithDbOverrides>>;
  transport: TransportAdapter;
  chatArchive: ChatArchiveService;
  chatArchiveExporter: ChatArchiveExportService;
  runtimeConfig: RuntimeConfigService;
  pluginManager: PluginManager;
  scopeResolver: PluginScopeResolver;
  identityAddresses: IdentityAddressService;
  db: PrismaClient;
  pluginActionExecutor: PluginActionExecutor;
  addressBookSyncEphemeralStore: PluginEphemeralStore;
  currentBotIdentityId: () => string | undefined;
  audit: PrismaAuditLogger;
  queue: ReturnType<typeof createJobQueue>;
  pluginExternalActions: PluginExternalActionRegistry;
  officialEventsAdopt: (body: unknown) => Promise<unknown>;
  officialEventsTerminate: (body: unknown) => Promise<unknown>;
  officialEventsRetryCancellationCleanup: (body: unknown) => Promise<unknown>;
  officialEventsCalendarHintReplay: (body: unknown) => Promise<unknown>;
  officialEventsPublishCalendar: (body: unknown) => Promise<unknown>;
  officialEventsResumeProvisioning: (body: unknown) => Promise<unknown>;
  officialEventsRetryPreCreateProvisioning: (body: unknown) => Promise<unknown>;
  officialEventsReplaceRejectedChild: (body: unknown) => Promise<unknown>;
  officialEventsRecoverJobs: () => Promise<unknown>;
  runGroupDismantle(input: {
    chatId: string;
    scopeId?: string | undefined;
    source: PluginGroupDismantleSource;
  }): Promise<DismantleManagedGroupResult>;
  runCommunityDismantle(input: {
    chatId: string;
    scopeId?: string | undefined;
    source: PluginGroupDismantleSource;
  }): Promise<DismantleManagedGroupResult>;
  markWhatsappUnpaired: () => void;
}): RuntimeAdminActionRegistry {
  return {
    async execute(actionId, body) {
      switch (actionId) {
        case 'official.community-events.adopt':
          return input.officialEventsAdopt(body);
        case 'official.community-events.terminate':
          return input.officialEventsTerminate(body);
        case 'official.community-events.retryCancellationCleanup':
          return input.officialEventsRetryCancellationCleanup(body);
        case 'official.community-events.calendarHintReplay':
          return input.officialEventsCalendarHintReplay(body);
        case 'official.community-events.publishCalendar':
          return input.officialEventsPublishCalendar(body);
        case 'official.community-events.resumeProvisioning':
          return input.officialEventsResumeProvisioning(body);
        case 'official.community-events.retryPreCreateProvisioning':
          return input.officialEventsRetryPreCreateProvisioning(body);
        case 'official.community-events.replaceRejectedChild':
          return input.officialEventsReplaceRejectedChild(body);
        case 'official.community-events.recoverJobs':
          return input.officialEventsRecoverJobs();
        case 'community.subgroupLink.probe':
          return executeCommunitySubgroupLinkProbeAction(input.transport, input.identityAddresses, body);
        case 'community.subgroupLink.rearmNeverAttempted':
          return executeCommunitySubgroupLinkRearmAction(input.transport, body);
        case 'official.address-book-sync.backfill':
          return backfillAddressBookSync(body, input);
        case 'official.send-group-history.manualSend':
          return sendConfiguredGroupHistoryManually(body, input);
        case 'group.discover': {
          const groups = await input.groups.discover(input.transport);
          await input.groups.refreshCapabilitySnapshots(input.transport);
          return groups;
        }
        case 'group.liveDetail': {
          const parsed = runtimeActionSchemas.groupChat.parse(body);
          return groupLiveDetail({
            chatId: parsed.chatId,
            getCachedStatus: () => input.groups.getGroupStatus(parsed.chatId),
            transport: input.transport,
            identities: input.identityAddresses
          });
        }
        case 'group.create': {
          const parsed = runtimeActionSchemas.groupCreate.parse(body);
          const created = await input.transport.createGroup(parsed.title, parsed.participantWids, {
            ...(parsed.autoSendInviteV4 !== undefined
              ? { autoSendInviteV4: parsed.autoSendInviteV4 }
              : {})
          });
          await input.groups.syncGroupCommunityMetadata(created.chatId, input.transport, created.title);
          const group = parsed.scopeId
            ? (await input.groups.attach(parsed.scopeId, created.chatId, created.title), await input.groups.getGroupStatus(created.chatId))
            : await input.groups.registerManagedGroup(created.chatId, OPERATOR_CONSOLE_ACTOR_WID, created.title);
          const participantCount = await input.groups.syncCurrentGroupMembers(created.chatId, input.transport).catch(() => undefined);
          return { created, group, participantCount };
        }
        case 'community.child.create': {
          const parsed = runtimeActionSchemas.communityChildCreate.parse(body);
          const created = await provisionRuntimeCommunitySubgroup({
            transport: input.transport,
            identityAddresses: input.identityAddresses,
            title: parsed.title,
            creatorIdentityId: parsed.creatorParticipantIdentityId,
            participantReferences: parsed.participantWids,
            parentCommunityWid: parsed.parentCommunityChatId,
            checkpointStandalone: async (candidate) => {
              if (parsed.scopeId) {
                await input.groups.attach(parsed.scopeId, candidate.chatId, candidate.title);
              } else {
                await input.groups.registerManagedGroup(
                  candidate.chatId,
                  OPERATOR_CONSOLE_ACTOR_WID,
                  candidate.title
                );
              }
            }
          });
          const group = await input.groups.registerLinkedCommunityChild({
            childChatId: created.chatId,
            parentCommunityChatId: parsed.parentCommunityChatId,
            displayName: created.title,
            ...(parsed.scopeId ? { scopeId: parsed.scopeId } : { enroll: true }),
            metadataSource: 'runtime.community.child.create',
            transport: input.transport
          });
          const participantCount = await input.groups.syncCurrentGroupMembers(created.chatId, input.transport).catch(() => undefined);
          return { created, group, participantCount };
        }
        case 'community.create': {
          const parsed = runtimeActionSchemas.communityCreate.parse(body);
          const created = await input.transport.createCommunity(parsed.title, {
            ...(parsed.description ? { description: parsed.description } : {})
          });
          await input.groups.syncGroupCommunityMetadata(created.chatId, input.transport, created.title);
          const announcementMetadata = created.announcementGroupChatId
            ? await input.groups.registerCommunityAnnouncementGroup(created.chatId, created.announcementGroupChatId, created.title)
            : null;
          const group = await input.groups.registerManagedGroup(created.chatId, OPERATOR_CONSOLE_ACTOR_WID, created.title);
          return { created, group, announcementMetadata };
        }
        case 'group.addGroup': {
          const parsed = runtimeActionSchemas.groupAdd.parse(body);
          const scopeId = await input.groups.addCurrentGroup(OPERATOR_CONSOLE_ACTOR_WID, parsed.chatId, parsed.displayName);
          const [communityMetadata, participantCount] = await Promise.all([
            input.groups.syncGroupCommunityMetadata(parsed.chatId, input.transport),
            input.groups.syncCurrentGroupMembers(parsed.chatId, input.transport)
          ]);
          return { scopeId, chatId: parsed.chatId, communityMetadata, participantCount };
        }
        case 'group.attach': {
          const parsed = runtimeActionSchemas.groupScopeLink.parse(body);
          await input.groups.attach(parsed.scopeId, parsed.chatId);
          const [communityMetadata, participantCount] = await Promise.all([
            input.groups.syncGroupCommunityMetadata(parsed.chatId, input.transport),
            input.groups.syncCurrentGroupMembers(parsed.chatId, input.transport)
          ]);
          return { scopeId: parsed.scopeId, chatId: parsed.chatId, attached: true, communityMetadata, participantCount };
        }
        case 'group.health':
          return { text: await input.groups.health(runtimeActionSchemas.groupChat.parse(body).chatId, input.transport) };
        case 'group.communityInherit': {
          const parsed = runtimeActionSchemas.groupCommunityInherit.parse(body);
          return input.groups.setCommunityInheritanceEnabled(parsed.chatId, parsed.enabled, OPERATOR_CONSOLE_ACTOR_WID, input.transport);
        }
        case 'group.settings.update': {
          const parsed = runtimeActionSchemas.groupSettings.parse(body);
          if (parsed.subject !== undefined) {
            await input.groups.setGroupSubject(parsed.chatId, parsed.subject, input.transport);
          }
          if (parsed.description !== undefined) {
            await input.transport.setGroupDescription(parsed.chatId, parsed.description);
          }
          if (parsed.messagesAdminsOnly !== undefined) {
            await input.transport.setGroupMessagesAdminsOnly(parsed.chatId, parsed.messagesAdminsOnly);
          }
          if (parsed.infoAdminsOnly !== undefined) {
            await input.transport.setGroupInfoAdminsOnly(parsed.chatId, parsed.infoAdminsOnly);
          }
          const [metadata, status] = await Promise.all([
            input.groups.syncGroupCommunityMetadata(parsed.chatId, input.transport),
            input.groups.getGroupStatus(parsed.chatId)
          ]);
          return { chatId: parsed.chatId, metadata, status };
        }
        case 'group.invite.revoke': {
          const parsed = runtimeActionSchemas.groupChat.parse(body);
          const inviteCode = await input.transport.revokeGroupInvite(parsed.chatId);
          return { chatId: parsed.chatId, inviteCode };
        }
        case 'group.participants.add': {
          const parsed = runtimeActionSchemas.groupParticipants.parse(body);
          const results = [];
          for (const participantWid of parsed.participantWids) {
            results.push(await input.transport.addParticipant(parsed.chatId, participantWid));
          }
          const participantCount = await input.groups.syncCurrentGroupMembers(parsed.chatId, input.transport).catch(() => undefined);
          return { chatId: parsed.chatId, results, participantCount };
        }
        case 'group.participants.remove': {
          const parsed = runtimeActionSchemas.groupParticipant.parse(body);
          await input.transport.removeParticipant(parsed.chatId, parsed.participantWid);
          const participantCount = await input.groups.syncCurrentGroupMembers(parsed.chatId, input.transport).catch(() => undefined);
          return { chatId: parsed.chatId, participantWid: parsed.participantWid, removed: true, participantCount };
        }
        case 'group.participants.promote': {
          const parsed = runtimeActionSchemas.groupParticipant.parse(body);
          await input.transport.promoteParticipant(parsed.chatId, parsed.participantWid);
          const participantCount = await input.groups.syncCurrentGroupMembers(parsed.chatId, input.transport).catch(() => undefined);
          return { chatId: parsed.chatId, participantWid: parsed.participantWid, promoted: true, participantCount };
        }
        case 'group.participants.demote': {
          const parsed = runtimeActionSchemas.groupParticipant.parse(body);
          await input.transport.demoteParticipant(parsed.chatId, parsed.participantWid);
          const participantCount = await input.groups.syncCurrentGroupMembers(parsed.chatId, input.transport).catch(() => undefined);
          return { chatId: parsed.chatId, participantWid: parsed.participantWid, demoted: true, participantCount };
        }
        case 'community.linkGroup': {
          const parsed = runtimeActionSchemas.communityLink.parse(body);
          await input.transport.linkCommunityGroup(parsed.childChatId, parsed.communityChatId);
          const metadata = await input.groups.syncGroupCommunityMetadata(parsed.childChatId, input.transport);
          return { communityChatId: parsed.communityChatId, childChatId: parsed.childChatId, linked: true, metadata };
        }
        case 'community.unlinkGroup': {
          const parsed = runtimeActionSchemas.communityLink.parse(body);
          await input.transport.unlinkCommunityGroup(parsed.childChatId, parsed.communityChatId);
          const metadata = await input.groups.syncGroupCommunityMetadata(parsed.childChatId, input.transport);
          return { communityChatId: parsed.communityChatId, childChatId: parsed.childChatId, unlinked: true, metadata };
        }
        case 'group.leaveLive': {
          const parsed = runtimeActionSchemas.groupChat.parse(body);
          await input.transport.leaveGroup(parsed.chatId);
          await input.groups.markLeft(parsed.chatId);
          return { chatId: parsed.chatId, left: true };
        }
        case 'group.dismantle': {
          const parsed = runtimeActionSchemas.groupChat.parse(body);
          return input.runGroupDismantle({
            chatId: parsed.chatId,
            source: { kind: 'runtime_action', actionId: 'group.dismantle' }
          });
        }
        case 'community.dismantle': {
          const parsed = runtimeActionSchemas.communityDismantle.parse(body);
          return input.runCommunityDismantle({
            chatId: parsed.chatId,
            source: { kind: 'runtime_action', actionId: 'community.dismantle' }
          });
        }
        case 'native.community.name.set':
        case 'native.community.description.set':
        case 'native.community.icon.set':
        case 'native.community.childGroup.create':
        case 'native.community.group.unlink':
        case 'native.community.groupCreatePermission.set':
        case 'native.community.members.add':
        case 'native.community.inviteLink.reset':
        case 'native.community.memberAddPermission.set':
        case 'native.community.members.remove':
        case 'native.community.generalChat.admins.set':
        case 'native.community.dismantle':
        case 'native.message.send':
        case 'native.message.delete':
        case 'native.group.subject.set':
        case 'native.group.icon.set':
        case 'native.group.description.set':
        case 'native.group.members.add':
        case 'native.group.members.addWithHistory':
        case 'native.group.members.remove':
        case 'native.group.admins.promote':
        case 'native.group.admins.demote':
        case 'native.group.inviteLink.view':
        case 'native.group.inviteLink.reset':
        case 'native.group.joinApproval.set':
        case 'native.group.infoEditPermission.set':
        case 'native.group.sendMessagesPermission.set':
        case 'native.group.memberAddPermission.set':
        case 'native.group.disappearingMessages.set':
        case 'native.group.sendForAdminReview.set':
        case 'native.group.dismantle':
          return executeNativeControlMutation(actionId, body, {
            transport: input.transport,
            groups: input.groups,
            identities: input.identityAddresses,
            currentBotIdentityId: input.currentBotIdentityId,
            runGroupDismantle: input.runGroupDismantle,
            runCommunityDismantle: input.runCommunityDismantle
          });
        case 'transport.privateProbes.status':
          if (!input.transport.getPrivateProbeStatuses) {
            throw httpError(501, 'Current transport does not expose private probe status.');
          }
          return input.transport.getPrivateProbeStatuses();
        case 'transport.pollVotes.read': {
          const parsed = runtimeActionSchemas.transportPollVotes.parse(body);
          const readback = await input.transport.getPollVotes(parsed.pollWaMsgId);
          return {
            ...readback,
            voteCount: readback.votes.length
          };
        }
        case 'chatArchive.replayNow': {
          const parsed = runtimeActionSchemas.chatArchiveReplay.parse(body);
          const replayTargets = await replayTargetChats(
            input.groups,
            input.transport,
            input.identityAddresses,
            parsed.mode,
            parsed.chatId,
            parsed.chatIds
          );
          const policy = await input.runtimeConfig.chatArchivePolicy(input.config);
          const permissiveReplay = parsed.mode === 'allKnownNonEmptyChats' || parsed.mode === 'knownPrivateChats';
          const replayPolicy = permissiveReplay
            ? { ...policy, archiveAllManagedGroups: true }
            : policy;
          const options = {
            ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
            ...(parsed.since ? { since: new Date(parsed.since) } : {}),
            ...(parsed.until ? { until: new Date(parsed.until) } : {}),
            ...(parsed.fromMe !== undefined ? { fromMe: parsed.fromMe } : {}),
            ...(permissiveReplay ? { allowUnmanagedGroupChats: true } : {})
          };
          const results: ChatArchiveReplayResult[] = [];
          for (const target of replayTargets) {
            try {
              results.push(await input.chatArchive.replayChatHistoryIfEligible(input.transport, target.chatId, replayPolicy, {
                ...options,
                ...(target.displayName ? { chatDisplayName: target.displayName } : {})
              }));
            } catch (error) {
              logger.warn({ chatId: target.chatId, error: describeRuntimeError(error) }, 'Unable to replay chat archive history for chat');
              results.push({
                chatId: target.chatId,
                error: errorMessage(error),
                fetched: 0,
                considered: 0,
                archived: 0,
                skipped: 0,
                skippedReasons: {},
                ...(options.since ? { since: options.since } : {}),
                ...(options.until ? { until: options.until } : {})
              });
            }
          }
          return {
            chatCount: results.length,
            results,
            totals: summarizeChatArchiveReplay(results)
          };
        }
        case 'chatArchive.delete': {
          const parsed = runtimeActionSchemas.chatArchiveDelete.parse(body);
          return input.chatArchive.deleteChat(parsed.chatId);
        }
        case 'account.refreshContacts':
          return { count: await input.accounts.refreshContacts(input.transport) };
        case 'account.refreshKnownAccounts': {
          const contactCount = await input.accounts.refreshContacts(input.transport);
          return { contactCount, ...await input.groups.syncEnrolledGroupMembers(input.transport) };
        }
        case 'whatsapp.pairing.request':
          if (!input.transport.requestPairingCode) {
            throw httpError(501, 'Current transport does not support pairing-code requests.');
          }
          await input.transport.requestPairingCode();
          return { requested: true };
        case 'whatsapp.transport.pairing.request': {
          const parsed = runtimeActionSchemas.transportPairingCode.parse(body);
          if (!input.transport.requestProviderPairingCode) {
            throw httpError(501, 'Current transport does not support provider-specific pairing-code requests.');
          }
          const code = await input.transport.requestProviderPairingCode(
            parsed.providerId,
            parsed.phoneNumber,
            parsed.showNotification,
            parsed.intervalMs
          );
          return {
            requested: true,
            providerId: parsed.providerId,
            ...(typeof code === 'string' && code ? { code } : {})
          };
        }
        case 'whatsapp.transport.qr.start': {
          const parsed = runtimeActionSchemas.transportProvider.parse(body);
          if (!input.transport.requestProviderQrCode) {
            throw httpError(501, 'Current transport does not support provider-specific QR setup.');
          }
          await input.transport.requestProviderQrCode(parsed.providerId);
          return {
            started: true,
            providerId: parsed.providerId
          };
        }
        case 'whatsapp.transport.unpair': {
          const parsed = runtimeActionSchemas.transportProvider.parse(body);
          if (!input.transport.requestProviderUnpair) {
            throw httpError(501, 'Current transport does not support provider-specific WhatsApp unpair.');
          }
          await input.transport.requestProviderUnpair(parsed.providerId);
          let previousWid: string | null = null;
          if (parsed.providerId === input.config.WA_PRIMARY_TRANSPORT_PROVIDER) {
            previousWid = await input.owners.clearWhatsAppSessionBinding(OPERATOR_CONSOLE_ACTOR_WID);
            input.markWhatsappUnpaired();
          }
          return {
            unpaired: true,
            providerId: parsed.providerId,
            previousWid
          };
        }
        case 'whatsapp.account.displayName.set': {
          const parsed = runtimeActionSchemas.accountDisplayName.parse(body);
          await input.transport.setAccountDisplayName(parsed.displayName);
          return {
            updated: true,
            displayName: parsed.displayName
          };
        }
        case 'whatsapp.session.unpair': {
          if (!input.transport.unpair) {
            throw httpError(501, 'Current transport does not support WhatsApp unpair.');
          }
          await input.transport.unpair();
          const previousWid = await input.owners.clearWhatsAppSessionBinding(OPERATOR_CONSOLE_ACTOR_WID);
          input.markWhatsappUnpaired();
          return { unpaired: true, previousWid };
        }
        case 'owner.accept': {
          const sessionId = runtimeActionSchemas.ownerSession.parse(body).sessionId;
          const accepted = await input.owners.acceptNewOwnerSession(await boundOwnerIdentityId(input.owners), sessionId);
          if (accepted) {
            const t = await input.i18n.translatorForIdentity(accepted.requesterIdentityId);
            await input.transport.sendText(accepted.requesterWid, t('core.owner.requestApprovedNotification'));
          }
          return { accepted };
        }
        case 'owner.refuse': {
          const sessionId = runtimeActionSchemas.ownerSession.parse(body).sessionId;
          const requester = await input.owners.refuseNewOwnerSession(await boundOwnerIdentityId(input.owners), sessionId);
          if (requester) {
            const t = await input.i18n.translatorForIdentity(requester.requesterIdentityId);
            await input.transport.sendText(requester.requesterWid, t('core.owner.requestRefusedNotification'));
          }
          return { requester };
        }
        case 'owner.block': {
          const sessionId = runtimeActionSchemas.ownerSession.parse(body).sessionId;
          const requester = await input.owners.blockNewOwnerSession(await boundOwnerIdentityId(input.owners), sessionId);
          if (requester) {
            const t = await input.i18n.translatorForIdentity(requester.requesterIdentityId);
            await input.transport.sendText(requester.requesterWid, t('core.owner.requestBlockedNotification'));
          }
          return { requester };
        }
        default:
          if (input.pluginExternalActions.handles(actionId)) {
            return input.pluginExternalActions.execute(actionId, body);
          }
          throw httpError(404, `Unknown runtime admin action: ${actionId}`);
      }
    }
  };
}

async function backfillAddressBookSync(
  body: unknown,
  input: {
    transport: TransportAdapter;
    db: PrismaClient;
    pluginManager: PluginManager;
    scopeResolver: PluginScopeResolver;
    identityAddresses: IdentityAddressService;
    pluginActionExecutor: PluginActionExecutor;
    addressBookSyncEphemeralStore: PluginEphemeralStore;
    currentBotIdentityId: () => string | undefined;
    audit: PrismaAuditLogger;
  }
): Promise<unknown> {
  const parsed = runtimeActionSchemas.addressBookSyncBackfill.parse(body);
  if (!parsed.chatId && parsed.participantWids?.length) {
    throw httpError(400, 'participantWids can only be used when chatId is provided.');
  }
  const actorIdentityId = (
    await input.identityAddresses.resolveStableIdentity(parsed.actorWid || OPERATOR_CONSOLE_ACTOR_WID)
  ).identityId;
  const config = parseAddressBookSyncConfig(
    (await input.pluginManager.resolveConfig(ADDRESS_BOOK_SYNC_PLUGIN_ID, parsed.scopeId, actorIdentityId)).config
  );
  if (parsed.mode === 'repair-phone-fallbacks') {
    if (parsed.participantWids?.length) {
      throw httpError(400, 'participantWids cannot be used when repairing historical phone fallback names.');
    }
    if (parsed.chatId) {
      const repairScope = await resolveBackfillScope(input.scopeResolver, parsed.scopeId, parsed.chatId);
      if (!repairScope) {
        throw httpError(409, `Group ${parsed.chatId} is not covered by scope ${parsed.scopeId}.`);
      }
      if (!parsed.dryRun && repairScope.managementMode !== 'MANAGE') {
        throw httpError(409, `Address book repair requires MANAGE mode; ${parsed.chatId} is currently ${repairScope.managementMode}.`);
      }
    }
    return repairAddressBookSyncPhoneFallbacks(parsed, input, actorIdentityId);
  }
  const scopes = parsed.chatId
    ? [await resolveBackfillScope(input.scopeResolver, parsed.scopeId, parsed.chatId)]
    : await input.scopeResolver.resolveGroupsForEffectiveScope(parsed.scopeId);
  const targetScopes = scopes.filter((scope): scope is AddressBookSyncBackfillScope => Boolean(scope));

  if (parsed.chatId && targetScopes.length === 0) {
    throw httpError(409, `Group ${parsed.chatId} is not covered by scope ${parsed.scopeId}.`);
  }

  if (!config.enabled && !parsed.dryRun) {
    throw httpError(409, 'official.address-book-sync must be enabled for this scope before running backfill.');
  }

  const groupResults = [];
  for (const scope of targetScopes) {
    if (!parsed.dryRun && scope.managementMode !== 'MANAGE') {
      if (parsed.chatId) {
        throw httpError(409, `Address book backfill requires MANAGE mode; ${scope.groupWid} is currently ${scope.managementMode}.`);
      }
      groupResults.push(addressBookSyncBackfillSkippedGroupResult(parsed, scope, 'not-manage-mode'));
      continue;
    }
    if (!config.enabled) {
      groupResults.push(addressBookSyncBackfillSkippedGroupResult(parsed, scope, 'plugin-disabled'));
      continue;
    }
    if (config.exemptGroupChatIds.map((chatId) => chatId.trim()).includes(scope.groupWid)) {
      groupResults.push(addressBookSyncBackfillSkippedGroupResult(parsed, scope, 'exempt-group'));
      continue;
    }

    groupResults.push(await backfillAddressBookSyncGroup(parsed, scope, config, input, actorIdentityId));
  }

  const result = summarizeAddressBookSyncBackfill(parsed, config.enabled, groupResults);

  if (targetScopes.length > 0) {
    await input.audit.record({
      actorIdentityId,
      scopeId: parsed.scopeId,
      ...(parsed.chatId && targetScopes[0]?.groupId ? { groupId: targetScopes[0].groupId } : {}),
      action: parsed.dryRun ? 'address-book-sync.backfill_dry_run' : 'address-book-sync.backfill_run',
      targetJson: {
        pluginId: ADDRESS_BOOK_SYNC_PLUGIN_ID,
        scopeId: parsed.scopeId,
        ...(parsed.chatId ? { chatId: parsed.chatId } : {})
      },
      metadataJson: {
        groupCount: targetScopes.length,
        summary: {
          scanned: result.scanned,
          saveRequests: result.saveRequests,
          wouldSave: result.wouldSave,
          skipped: result.skipped,
          skippedReasons: result.skippedReasons
        }
      }
    });
  }

  return result;
}

type AddressBookSyncBackfillInput = z.infer<typeof runtimeActionSchemas.addressBookSyncBackfill>;

async function repairAddressBookSyncPhoneFallbacks(
  parsed: AddressBookSyncBackfillInput,
  input: {
    transport: TransportAdapter;
    db: PrismaClient;
    pluginActionExecutor: PluginActionExecutor;
    audit: PrismaAuditLogger;
  },
  actorIdentityId: string
): Promise<Record<string, unknown>> {
  const auditRows = await input.db.auditLog.findMany({
    where: {
      action: 'plugin.action.executed',
      scopeId: parsed.scopeId,
      AND: [
        { targetJson: { path: ['pluginId'], equals: ADDRESS_BOOK_SYNC_PLUGIN_ID } },
        { targetJson: { path: ['actionType'], equals: 'contact.saveToAddressBook' } }
      ]
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }]
  });
  const knownContacts = await input.transport.getKnownContacts();
  const candidateDiscovery = findAddressBookSyncRepairCandidates({
    auditRows,
    knownContacts,
    ...(parsed.chatId ? { chatId: parsed.chatId } : {})
  });
  const profiles = await getAddressBookProfileNamesInBatches(
    input.transport,
    candidateDiscovery.candidates.map((candidate) => candidate.wid)
  );
  const plan = planAddressBookSyncRepairs({
    candidates: candidateDiscovery.candidates,
    preliminaryResults: candidateDiscovery.preliminaryResults,
    profiles,
    dryRun: parsed.dryRun
  });
  for (const repair of plan.repairs) {
    if (!parsed.dryRun) {
      await input.pluginActionExecutor.execute({
        pluginId: ADDRESS_BOOK_SYNC_PLUGIN_ID,
        manifest: addressBookSyncManifest,
        scopeId: parsed.scopeId,
        actorIdentityId,
        groupId: repair.candidate.groupId,
        groupWid: repair.candidate.sourceGroupWid,
        managementMode: 'MANAGE',
        action: {
          type: 'contact.saveToAddressBook',
          wid: repair.candidate.wid,
          contactName: repair.contactName,
          sourceGroupWid: repair.candidate.sourceGroupWid,
          reason: 'official.address-book-sync.repair-phone-fallback'
        }
      });
    }
  }

  const skippedReasons: Record<string, number> = {};
  for (const result of plan.results) {
    if (result.status === 'skipped' && result.reason) {
      skippedReasons[result.reason] = (skippedReasons[result.reason] ?? 0) + 1;
    }
  }
  const summary = {
    auditedContactSaves: auditRows.length,
    nonPhoneFallbackSaves: candidateDiscovery.nonPhoneFallbackCount,
    eligiblePhoneFallbacks: candidateDiscovery.candidates.length,
    repairRequests: plan.results.filter((result) => result.status === 'repair_requested').length,
    wouldRepair: plan.results.filter((result) => result.status === 'would_repair').length,
    skipped: plan.results.filter((result) => result.status === 'skipped').length,
    skippedReasons
  };
  await input.audit.record({
    actorIdentityId,
    scopeId: parsed.scopeId,
    action: parsed.dryRun
      ? 'address-book-sync.phone_name_repair_dry_run'
      : 'address-book-sync.phone_name_repair_run',
    targetJson: {
      pluginId: ADDRESS_BOOK_SYNC_PLUGIN_ID,
      scopeId: parsed.scopeId,
      ...(parsed.chatId ? { chatId: parsed.chatId } : {})
    },
    metadataJson: summary
  });
  return {
    pluginId: ADDRESS_BOOK_SYNC_PLUGIN_ID,
    mode: parsed.mode,
    scopeId: parsed.scopeId,
    ...(parsed.chatId ? { chatId: parsed.chatId } : {}),
    dryRun: parsed.dryRun,
    ...summary,
    results: plan.results.slice(0, ADDRESS_BOOK_SYNC_BACKFILL_RESULT_LIMIT),
    resultLimit: ADDRESS_BOOK_SYNC_BACKFILL_RESULT_LIMIT,
    resultsTruncated: plan.results.length > ADDRESS_BOOK_SYNC_BACKFILL_RESULT_LIMIT
  };
}

async function getAddressBookProfileNamesInBatches(
  transport: TransportAdapter,
  wids: string[]
): Promise<Awaited<ReturnType<TransportAdapter['getUserProfileNames']>>> {
  const profiles: Awaited<ReturnType<TransportAdapter['getUserProfileNames']>> = [];
  for (let offset = 0; offset < wids.length; offset += 512) {
    profiles.push(...await transport.getUserProfileNames(wids.slice(offset, offset + 512)));
  }
  return profiles;
}

interface AddressBookSyncBackfillScope {
  scopeId: string;
  groupId: string;
  groupWid: string;
  groupDisplayName?: string | undefined;
  managementMode: 'OBSERVE' | 'ASSIST' | 'MANAGE';
}

interface AddressBookSyncBackfillGroupResult {
  chatId: string;
  groupId: string;
  groupDisplayName?: string | undefined;
  managementMode: 'OBSERVE' | 'ASSIST' | 'MANAGE';
  participantCount: number;
  targetCount: number;
  scanned: number;
  saveRequests: number;
  wouldSave: number;
  skipped: number;
  skippedReasons: Record<string, number>;
  results: unknown[];
  resultLimit: number;
  resultsTruncated: boolean;
  skippedGroupReason?: string | undefined;
}

async function backfillAddressBookSyncGroup(
  parsed: AddressBookSyncBackfillInput,
  scope: AddressBookSyncBackfillScope,
  config: AddressBookSyncConfig,
  input: {
    transport: TransportAdapter;
    identityAddresses: IdentityAddressService;
    pluginActionExecutor: PluginActionExecutor;
    addressBookSyncEphemeralStore: PluginEphemeralStore;
    currentBotIdentityId: () => string | undefined;
  },
  actorIdentityId: string
): Promise<AddressBookSyncBackfillGroupResult> {
  const participants = await input.transport.getGroupParticipants(scope.groupWid);
  const targetWids = parsed.participantWids?.length
    ? parsed.participantWids
    : participants.map((participant) => participant.wid);
  const targetIdentities = await resolvePluginParticipantIdentities(
    targetWids,
    (wid) => input.identityAddresses.resolveStableIdentity(wid)
  );
  const botIdentityId = input.currentBotIdentityId();
  const plan = await planAddressBookSync({
    runtime: {
      ephemeralStore: input.addressBookSyncEphemeralStore,
      isKnownContact: (wid) => input.transport.isKnownContact(wid),
      getUserProfileNames: (wids) => input.transport.getUserProfileNames(wids),
      resolveIdentityAddress: (wid) => input.identityAddresses.resolveStableIdentity(wid)
    },
    target: {
      scopeId: parsed.scopeId,
      chatId: scope.groupWid,
      participantAction: 'backfill'
    },
    config,
    targetIdentities,
    botIdentityIds: botIdentityId ? [botIdentityId] : [],
    dryRun: parsed.dryRun
  });

  if (!parsed.dryRun && plan.actions.length > 0) {
    await input.pluginActionExecutor.executeMany({
      pluginId: ADDRESS_BOOK_SYNC_PLUGIN_ID,
      manifest: addressBookSyncManifest,
      scopeId: parsed.scopeId,
      actorIdentityId,
      groupId: scope.groupId,
      groupWid: scope.groupWid,
      managementMode: scope.managementMode,
      actions: plan.actions
    });
  }

  return {
    chatId: scope.groupWid,
    groupId: scope.groupId,
    ...(scope.groupDisplayName ? { groupDisplayName: scope.groupDisplayName } : {}),
    managementMode: scope.managementMode,
    participantCount: participants.length,
    targetCount: targetWids.length,
    ...plan.summary,
    results: plan.results.slice(0, ADDRESS_BOOK_SYNC_BACKFILL_RESULT_LIMIT),
    resultLimit: ADDRESS_BOOK_SYNC_BACKFILL_RESULT_LIMIT,
    resultsTruncated: plan.results.length > ADDRESS_BOOK_SYNC_BACKFILL_RESULT_LIMIT
  };
}

function summarizeAddressBookSyncBackfill(
  parsed: AddressBookSyncBackfillInput,
  enabled: boolean,
  groupResults: AddressBookSyncBackfillGroupResult[]
): Record<string, unknown> {
  const skippedReasons: Record<string, number> = {};
  const totals = {
    participantCount: 0,
    targetCount: 0,
    scanned: 0,
    saveRequests: 0,
    wouldSave: 0,
    skipped: 0
  };
  for (const group of groupResults) {
    totals.participantCount += group.participantCount;
    totals.targetCount += group.targetCount;
    totals.scanned += group.scanned;
    totals.saveRequests += group.saveRequests;
    totals.wouldSave += group.wouldSave;
    totals.skipped += group.skipped;
    for (const [reason, count] of Object.entries(group.skippedReasons)) {
      skippedReasons[reason] = (skippedReasons[reason] ?? 0) + count;
    }
  }
  return {
    pluginId: ADDRESS_BOOK_SYNC_PLUGIN_ID,
    scopeId: parsed.scopeId,
    ...(parsed.chatId ? { chatId: parsed.chatId } : {}),
    dryRun: parsed.dryRun,
    enabled,
    groupCount: groupResults.length,
    processedGroupCount: groupResults.filter((group) => !group.skippedGroupReason).length,
    skippedGroupCount: groupResults.filter((group) => group.skippedGroupReason).length,
    ...totals,
    skippedReasons,
    groups: groupResults
  };
}

async function resolveBackfillScope(
  scopeResolver: PluginScopeResolver,
  scopeId: string,
  chatId: string
): Promise<{ scopeId: string; groupId: string; groupWid: string; managementMode: 'OBSERVE' | 'ASSIST' | 'MANAGE' } | undefined> {
  const groupScopes = await scopeResolver.resolveGroupScopes(chatId);
  for (const groupScope of groupScopes) {
    if (groupScope.scopeId === scopeId) {
      return { ...groupScope, scopeId };
    }
    const effectiveScopeIds = await scopeResolver.resolveEffectiveScopeIds(groupScope.scopeId).catch((): string[] => []);
    if (effectiveScopeIds.includes(scopeId)) {
      return { ...groupScope, scopeId };
    }
  }
  return undefined;
}

function addressBookSyncBackfillSkippedGroupResult(
  _parsed: AddressBookSyncBackfillInput,
  scope: AddressBookSyncBackfillScope,
  reason: string
): AddressBookSyncBackfillGroupResult {
  return {
    chatId: scope.groupWid,
    groupId: scope.groupId,
    ...(scope.groupDisplayName ? { groupDisplayName: scope.groupDisplayName } : {}),
    managementMode: scope.managementMode,
    participantCount: 0,
    targetCount: 0,
    scanned: 0,
    saveRequests: 0,
    wouldSave: 0,
    skipped: 0,
    skippedReasons: { [reason]: 1 },
    results: [],
    resultLimit: ADDRESS_BOOK_SYNC_BACKFILL_RESULT_LIMIT,
    resultsTruncated: false,
    skippedGroupReason: reason
  };
}

async function sendConfiguredGroupHistoryManually(
  body: unknown,
  input: {
    i18n: I18nService;
    transport: TransportAdapter;
    chatArchiveExporter: ChatArchiveExportService;
    pluginManager: PluginManager;
    identityAddresses: IdentityAddressService;
    audit: PrismaAuditLogger;
  }
): Promise<unknown> {
  const parsed = runtimeActionSchemas.sendGroupHistoryManual.parse(body);
  const pluginConfig = parseSendGroupHistoryConfig(
    (await input.pluginManager.resolveConfig(SEND_GROUP_HISTORY_PLUGIN_ID, parsed.scopeId)).config
  );
  return deliverConfiguredGroupHistoryManually({
    scopeId: parsed.scopeId,
    chatId: parsed.chatId,
    recipientWids: parsed.recipientWids,
    config: pluginConfig,
    i18n: input.i18n,
    transport: input.transport,
    chatArchiveExporter: input.chatArchiveExporter,
    identityAddresses: input.identityAddresses,
    audit: input.audit
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function boundOwnerIdentityId(owners: OwnerManager): Promise<string> {
  const ownerIdentityId = await owners.getOwnerIdentityId();
  if (!ownerIdentityId) {
    throw httpError(409, 'No bound owner is available for this runtime action.');
  }
  return ownerIdentityId;
}

async function executeNativeControlMutation(
  actionId: string,
  body: unknown,
  deps: {
    transport: TransportAdapter;
    groups: GroupManager;
    identities: IdentityAddressService;
    currentBotIdentityId: () => string | undefined;
    runGroupDismantle(input: {
      chatId: string;
      scopeId?: string | undefined;
      source: PluginGroupDismantleSource;
    }): Promise<DismantleManagedGroupResult>;
    runCommunityDismantle(input: {
      chatId: string;
      scopeId?: string | undefined;
      source: PluginGroupDismantleSource;
    }): Promise<DismantleManagedGroupResult>;
  }
): Promise<unknown> {
  const parsed = runtimeActionSchemas.nativeControlMutation.parse(body);
  const requestedDescriptor = parsed.controlId ? nativeControlById(parsed.controlId) : undefined;
  if (parsed.controlId && !requestedDescriptor) {
    throw httpError(400, `Unknown native control runtime controlId: ${parsed.controlId}`);
  }
  if (requestedDescriptor && requestedDescriptor.runtimeActionId !== actionId) {
    throw httpError(400, `Native control ${requestedDescriptor.id} does not match runtime action ${actionId}.`);
  }
  const descriptor = requestedDescriptor ?? nativeControlByRuntimeActionId(actionId);
  if (!descriptor) {
    throw httpError(400, `Unknown native control runtime action: ${actionId}`);
  }
  const value = parseNativeControlValue(descriptor, parsed.value);
  await assertNativeControlPrivateProbeAvailable(descriptor, deps.transport);

  switch (actionId) {
    case 'native.community.name.set':
    case 'native.group.subject.set':
      await deps.groups.setGroupSubject(parsed.chatId, stringValue(value), deps.transport);
      return { chatId: parsed.chatId, controlId: descriptor.id, updated: true };
    case 'native.community.description.set':
    case 'native.group.description.set':
      await deps.transport.setGroupDescription(parsed.chatId, stringValue(value));
      return { chatId: parsed.chatId, controlId: descriptor.id, updated: true };
    case 'native.community.icon.set':
    case 'native.group.icon.set': {
      const input = objectValue(value);
      if (input.remove === true) {
        await deps.transport.deleteGroupPicture(parsed.chatId);
        return { chatId: parsed.chatId, controlId: descriptor.id, removed: true };
      }
      await deps.transport.setGroupPicture(parsed.chatId, transportImageFile(stringValue(input.imagePath)));
      return { chatId: parsed.chatId, controlId: descriptor.id, updated: true };
    }
    case 'native.community.childGroup.create': {
      const input = objectValue(value);
      const title = stringValue(input.title);
      if (!title.trim()) {
        throw httpError(400, 'Child group title is required.');
      }
      const creatorIdentityId = stringValue(input.creatorParticipantIdentityId);
      if (!creatorIdentityId) {
        throw httpError(400, 'Community child group creation requires one creator participant.');
      }
      const created = await provisionRuntimeCommunitySubgroup({
        transport: deps.transport,
        identityAddresses: deps.identities,
        title,
        creatorIdentityId,
        participantReferences: stringArrayValue(input.participantWids),
        parentCommunityWid: parsed.chatId,
        checkpointStandalone: async (candidate) => {
          await deps.groups.registerManagedGroup(
            candidate.chatId,
            OPERATOR_CONSOLE_ACTOR_WID,
            candidate.title
          );
        }
      });
      const group = await deps.groups.registerLinkedCommunityChild({
        childChatId: created.chatId,
        parentCommunityChatId: parsed.chatId,
        displayName: created.title,
        enroll: true,
        metadataSource: 'native.community.childGroup.create',
        transport: deps.transport
      });
      return { chatId: parsed.chatId, controlId: descriptor.id, created, group };
    }
    case 'native.community.group.unlink': {
      const parentCommunityChatId = runtimeGroupChatIdSchema.parse(stringValue(objectValue(value).parentCommunityChatId));
      await deps.transport.unlinkCommunityGroup(parsed.chatId, parentCommunityChatId);
      const metadata = await deps.groups.syncGroupCommunityMetadata(parsed.chatId, deps.transport);
      return { chatId: parsed.chatId, controlId: descriptor.id, parentCommunityChatId, unlinked: true, metadata };
    }
    case 'native.community.groupCreatePermission.set':
      await deps.transport.setCommunityGroupCreateEveryoneAllowed(parsed.chatId, stringValue(value) === 'everyone');
      return { chatId: parsed.chatId, controlId: descriptor.id, updated: true };
    case 'native.community.inviteLink.reset': {
      const inviteCode = await deps.transport.revokeGroupInvite(parsed.chatId);
      return { chatId: parsed.chatId, controlId: descriptor.id, inviteCode };
    }
    case 'native.community.memberAddPermission.set':
      await deps.transport.setCommunityMemberAddEveryoneAllowed(parsed.chatId, stringValue(value) === 'everyone');
      return { chatId: parsed.chatId, controlId: descriptor.id, updated: true };
    case 'native.community.members.add': {
      const participantWids = stringArrayValue(value);
      for (const participantWid of participantWids) {
        await deps.transport.addParticipant(parsed.chatId, participantWid);
      }
      return { chatId: parsed.chatId, controlId: descriptor.id, participantWids, added: true };
    }
    case 'native.community.members.remove': {
      const participantWids = stringArrayValue(value);
      await assertDestructiveNativeControlTargets(participantWids, deps);
      for (const participantWid of participantWids) {
        await deps.transport.removeParticipant(parsed.chatId, participantWid);
      }
      return { chatId: parsed.chatId, controlId: descriptor.id, participantWids, removed: true };
    }
    case 'native.community.generalChat.admins.set': {
      const input = objectValue(value);
      const participantWids = stringArrayValue(input.participantWids);
      const operation = stringValue(input.operation);
      if (operation !== 'promote' && operation !== 'dismiss') {
        throw httpError(400, 'operation must be promote or dismiss.');
      }
      if (operation === 'dismiss') {
        await assertDestructiveNativeControlTargets(participantWids, deps);
      }
      const adminOperation: AdminRoleOperation = operation === 'promote' ? 'promote' : 'demote';
      const result = await executeVerifiedAdminRoleMutation({
        transport: deps.transport,
        identities: deps.identities,
        chatId: parsed.chatId,
        controlId: descriptor.id,
        participantWids,
        operation: adminOperation
      });
      const participantCount = await deps.groups.syncCurrentGroupMembers(parsed.chatId, deps.transport).catch(() => undefined);
      return {
        ...result,
        requestedOperation: operation,
        updated: result.status === 'succeeded',
        ...(participantCount !== undefined ? { participantCount } : {})
      };
    }
    case 'native.community.dismantle': {
      const result = await deps.runCommunityDismantle({
        chatId: parsed.chatId,
        source: { kind: 'native_control', controlId: descriptor.id }
      });
      return { controlId: descriptor.id, ...result };
    }
    case 'native.group.dismantle': {
      const result = await deps.runGroupDismantle({
        chatId: parsed.chatId,
        source: { kind: 'native_control', controlId: descriptor.id }
      });
      return { controlId: descriptor.id, ...result };
    }
    case 'native.message.send': {
      const sent = await deps.transport.sendText(parsed.chatId, stringValue(value));
      return { chatId: parsed.chatId, controlId: descriptor.id, sent };
    }
    case 'native.message.delete': {
      const messageId = stringValue(objectValue(value).messageId);
      if (!messageId.trim()) {
        throw httpError(400, 'messageId is required.');
      }
      await deps.transport.deleteMessage(messageId);
      return { chatId: parsed.chatId, controlId: descriptor.id, messageId, deleted: true };
    }
    case 'native.group.members.add': {
      const participantWids = stringArrayValue(value);
      for (const participantWid of participantWids) {
        await deps.transport.addParticipant(parsed.chatId, participantWid);
      }
      return { chatId: parsed.chatId, controlId: descriptor.id, participantWids, added: true };
    }
    case 'native.group.members.addWithHistory': {
      const input = objectValue(value);
      const participantWids = stringArrayValue(input.participantWids);
      const result = await deps.transport.addParticipantsWithHistory(parsed.chatId, participantWids, {
        selectedMessageCount: groupHistoryMessageCount(input.selectedMessageCount),
        autoSendInviteV4: input.autoSendInviteV4 !== false
      });
      return { chatId: parsed.chatId, controlId: descriptor.id, result };
    }
    case 'native.group.members.remove': {
      const participantWids = stringArrayValue(value);
      await assertDestructiveNativeControlTargets(participantWids, deps);
      for (const participantWid of participantWids) {
        await deps.transport.removeParticipant(parsed.chatId, participantWid);
      }
      return { chatId: parsed.chatId, controlId: descriptor.id, participantWids, removed: true };
    }
    case 'native.group.admins.promote': {
      const participantWids = stringArrayValue(value);
      const result = await executeVerifiedAdminRoleMutation({
        transport: deps.transport,
        identities: deps.identities,
        chatId: parsed.chatId,
        controlId: descriptor.id,
        participantWids,
        operation: 'promote'
      });
      const participantCount = await deps.groups.syncCurrentGroupMembers(parsed.chatId, deps.transport).catch(() => undefined);
      return {
        ...result,
        promoted: result.status === 'succeeded',
        ...(participantCount !== undefined ? { participantCount } : {})
      };
    }
    case 'native.group.admins.demote': {
      const participantWids = stringArrayValue(value);
      await assertDestructiveNativeControlTargets(participantWids, deps);
      const result = await executeVerifiedAdminRoleMutation({
        transport: deps.transport,
        identities: deps.identities,
        chatId: parsed.chatId,
        controlId: descriptor.id,
        participantWids,
        operation: 'demote'
      });
      const participantCount = await deps.groups.syncCurrentGroupMembers(parsed.chatId, deps.transport).catch(() => undefined);
      return {
        ...result,
        demoted: result.status === 'succeeded',
        ...(participantCount !== undefined ? { participantCount } : {})
      };
    }
    case 'native.group.inviteLink.reset': {
      const inviteCode = await deps.transport.revokeGroupInvite(parsed.chatId);
      return { chatId: parsed.chatId, controlId: descriptor.id, inviteCode };
    }
    case 'native.group.inviteLink.view': {
      const inviteCode = await deps.transport.getGroupInviteCode(parsed.chatId);
      return {
        chatId: parsed.chatId,
        controlId: descriptor.id,
        inviteCode,
        inviteUrl: inviteCode ? `https://chat.whatsapp.com/${inviteCode}` : null
      };
    }
    case 'native.group.joinApproval.set':
      await deps.transport.setGroupMembershipApprovalMode(parsed.chatId, value === true);
      return { chatId: parsed.chatId, controlId: descriptor.id, updated: true };
    case 'native.group.infoEditPermission.set':
      await deps.transport.setGroupInfoAdminsOnly(parsed.chatId, stringValue(value) === 'admins_only');
      return { chatId: parsed.chatId, controlId: descriptor.id, updated: true };
    case 'native.group.sendMessagesPermission.set':
      await deps.transport.setGroupMessagesAdminsOnly(parsed.chatId, stringValue(value) === 'admins_only');
      return { chatId: parsed.chatId, controlId: descriptor.id, updated: true };
    case 'native.group.memberAddPermission.set':
      await deps.transport.setGroupAddMembersAdminsOnly(parsed.chatId, stringValue(value) === 'admins_only');
      return { chatId: parsed.chatId, controlId: descriptor.id, updated: true };
    case 'native.group.disappearingMessages.set':
      await deps.transport.setGroupDisappearingMessages(parsed.chatId, disappearingDurationSeconds(stringValue(value)));
      return { chatId: parsed.chatId, controlId: descriptor.id, updated: true };
    case 'native.group.sendForAdminReview.set':
      await deps.transport.setGroupReportToAdminMode(parsed.chatId, value === true);
      return { chatId: parsed.chatId, controlId: descriptor.id, updated: true };
    default:
      throw httpError(501, `Native control runtime action is not implemented: ${actionId}`);
  }
}

async function assertDestructiveNativeControlTargets(
  targetWids: string[],
  deps: {
    identities: IdentityAddressService;
    currentBotIdentityId: () => string | undefined;
  }
): Promise<void> {
  try {
    await assertNativeControlTargetsExcludeBot({
      targetWids,
      botIdentityId: deps.currentBotIdentityId(),
      identities: deps.identities
    });
  } catch (error) {
    throw httpError(409, errorMessage(error));
  }
}

async function assertNativeControlPrivateProbeAvailable(
  descriptor: NonNullable<ReturnType<typeof nativeControlByRuntimeActionId>>,
  transport: TransportAdapter
): Promise<void> {
  if (!descriptor.privateProbeId) {
    return;
  }
  if (!transport.getPrivateProbeStatuses) {
    throw httpError(503, `Private WhatsApp Web probe status is unavailable: ${descriptor.privateProbeId}.`);
  }
  const report = await transport.getPrivateProbeStatuses();
  const probe = report.probes.find((entry) => entry.id === descriptor.privateProbeId);
  if (!probe) {
    throw httpError(503, `Private WhatsApp Web probe status is unavailable: ${descriptor.privateProbeId}.`);
  }
  if (probe.status !== 'available') {
    const detail = probe.detail ? `: ${probe.detail}` : '';
    const code = probe.status === 'unsupported' ? 501 : 503;
    throw httpError(code, `Private WhatsApp Web probe ${descriptor.privateProbeId} is ${probe.status}${detail}.`);
  }
}

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
}

function transportImageFile(imagePath: string): TransportFile {
  const trimmed = imagePath.trim();
  if (!trimmed) {
    throw httpError(400, 'imagePath is required unless remove is true.');
  }
  return {
    path: trimmed,
    filename: basename(trimmed),
    mimeType: imageMimeTypeFromPath(trimmed)
  };
}

function imageMimeTypeFromPath(imagePath: string): string {
  switch (extname(imagePath).toLowerCase()) {
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.png':
      return 'image/png';
    case '.webp':
      return 'image/webp';
    default:
      return 'application/octet-stream';
  }
}

function disappearingDurationSeconds(value: string): number {
  switch (value) {
    case 'off':
      return 0;
    case '24h':
      return 86400;
    case '7d':
      return 604800;
    case '90d':
      return 7776000;
    default:
      throw httpError(400, `Unsupported disappearing message duration: ${value}`);
  }
}

function groupHistoryMessageCount(value: unknown): 25 | 50 | 100 {
  const numeric = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  if (numeric === 25 || numeric === 50 || numeric === 100) {
    return numeric;
  }
  throw httpError(400, 'selectedMessageCount must be 25, 50, or 100.');
}

function stringArrayValue(value: unknown): string[] {
  return [...new Set((Array.isArray(value) ? value : [])
    .map((entry) => stringValue(entry).trim())
    .filter(Boolean))];
}

function summarizeChatArchiveReplay(results: ChatArchiveReplayResult[]) {
  const skippedReasons: Record<string, number> = {};
  let fetched = 0;
  let considered = 0;
  let archived = 0;
  let skipped = 0;
  let failed = 0;

  for (const result of results) {
    fetched += result.fetched;
    considered += result.considered;
    archived += result.archived;
    skipped += result.skipped;
    if (result.error) {
      failed += 1;
    }
    for (const [reason, count] of Object.entries(result.skippedReasons)) {
      skippedReasons[reason] = (skippedReasons[reason] ?? 0) + count;
    }
  }

  return {
    fetched,
    considered,
    archived,
    skipped,
    failed,
    skippedReasons
  };
}

async function scheduleCommunityMemberTagReconciliation(
  pluginManager: PluginManager,
  queue: ReturnType<typeof createJobQueue>
): Promise<void> {
  if (!pluginManager.listManifests().some((manifest) => manifest.pluginId === COMMUNITY_PERMANENT_MEMBER_TAG_PLUGIN_ID)) {
    return;
  }
  const scopes = await pluginManager.listEnabledScopes(COMMUNITY_PERMANENT_MEMBER_TAG_PLUGIN_ID);
  for (const scope of scopes) {
    await enqueuePluginJob(queue, {
      pluginId: COMMUNITY_PERMANENT_MEMBER_TAG_PLUGIN_ID,
      jobName: COMMUNITY_MEMBER_TAG_RECONCILE_JOB,
      scopeId: scope.scopeId,
      payload: {
        trigger: 'runtime-ready'
      }
    });
  }
  if (scopes.length > 0) {
    logger.info({
      pluginId: COMMUNITY_PERMANENT_MEMBER_TAG_PLUGIN_ID,
      jobName: COMMUNITY_MEMBER_TAG_RECONCILE_JOB,
      scopeCount: scopes.length
    }, 'Scheduled community member tag reconciliation');
  }
}

function uniqueNonEmptyStrings(values: Array<string | undefined>): string[] {
  return [...new Set(values.map((value) => value?.trim()).filter((value): value is string => Boolean(value)))];
}

function httpError(statusCode: number, message: string): Error & { statusCode: number } {
  const error = new Error(message) as Error & { statusCode: number };
  error.statusCode = statusCode;
  return error;
}
