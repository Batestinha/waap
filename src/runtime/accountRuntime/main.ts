import { workerChannel, stagingWorker } from '../../platform/pluginRuntime/worker/channel';
import { supervise } from '../../platform/pluginRuntime/worker/supervisor';
import { workerTransport } from '../../platform/transport/pluginWorkerTransport';
import type { TransportMessageObservation } from '../../platform/transport/transportTypes';
import { summarizeChatArchiveReplay } from '../../platform/chatArchive/replaySummary';
import { scheduleRead, drainRead, cancelPendingRead } from './crewReads';
import { archiveAvatarHintId } from '../../platform/chatEvents/chatEventContract';
import { canEditArchivedMessage, canForwardArchivedMessage, editCaptionTypes, isPairedMessageAction, messageActionPair, pairedMessageAction, readMessageActionState } from '../../platform/chatState/messageActionState';
import { chatAddresses } from '../../platform/chatState/chatAddresses';
import { createRedisGroupSnapshotCache, type GroupSnapshotCache } from '../../platform/transport/groupSnapshotCache';
import { sendComposerPresence } from './composerPresence';
import { missingChatOrganization } from '../../platform/chatState/chatOrganizationStore';
import { createChatOrganizationSeed } from './chatOrganizationSeed';
import { ChatStateStore } from '../../platform/chatState/chatStateStore';
import { createRedisChatEventPublisher, type ChatEventPublisher } from '../../platform/chatEvents/chatEvents';
import { archiveLiveMessage } from '../../platform/chatEvents/liveArchive';
import { bindConversationProvider } from '../../platform/pluginRuntime/runtime/conversationProvider';
import { recoverHistory, scheduleRecovery } from '../../platform/chatArchive/historyRecovery';
import { dispatchConversation } from '../../platform/bots/conversations';
import { AsyncLocalStorage } from 'node:async_hooks';
import { PrivateFlowContinuations } from '../../platform/governance/crews/privateFlowContinuations';
import { pluginCrewCollection } from '../../platform/pluginRuntime/runtime/pluginCrewCollection';
import { queuedMessageCounts } from '../../platform/transport/queuedPace';
import { reserveCompanion } from '../../platform/whatsapp/companion';
import { OperationalAssignments } from '../../platform/governance/crews/operationalAssignments';
import { operationalArchiveReference, readOperationalArchive } from '../../platform/governance/crews/operationalWorkRecovery';
import { nativeAccountOperation } from '../../platform/whatsappControls/accountOperations';
import { crewPluginDataHome, scopedRegistry } from '../../platform/governance/crews/crewPluginData';
import { PluginUnitSettings } from '../../platform/governance/units/pluginUnitSettings';
import { UnitResolver, runtimeProfileForUnit } from '../../platform/governance/units/unitResolver';
import { createRedisActionIntents } from '../../platform/pluginRuntime/runtime/actionIntents';
import { activateShippedTranslations, prepareLanguageRevision, scheduleLanguageRevisions } from '../../platform/i18n/languagePackRevisions';
import { AssistantCommandDiscovery } from '../../platform/nlAssistant/discoveryCache';
import { knownGroupSettingsStore } from '../../platform/pluginRuntime/runtime/groupSettingsInEffect';
import { exitAfterDisconnect } from '../../platform/db/exitAfterDisconnect';
import { takeOverStopSignals } from './stopSignals';
import { qrSessionUpdate } from './qrSessionUpdate';
import { commandDiscoveryRevision } from '../../platform/nlAssistant/discoveryRevision';
import { pluginTextReceipt } from '../../platform/outbox/pluginTextReceipt';
import { pluginDeploymentConfig } from '../../platform/pluginRuntime/runtime/pluginDeploymentConfig';
import { createHash as favoriteStickerHash } from 'node:crypto';
import { createHostPollCapabilities } from '../../platform/polls/hostPolls';
import { operatorGroupControls,operatorGroupJoinSchema } from '../../platform/operatorConsole/whatsappOperations';
import { matchesOperatorMessageEcho } from '../../platform/outbox/operatorMessageEcho';
import { composerPresenceKind, operatorChatIdSchema, chatOperationSchema, contactOperationSchema, operatorContactControls, operatorChatControlsForStatus, operatorAttachmentControls, operatorGroupCapabilities, operateOperatorChat } from '../../platform/operatorConsole/whatsappOperations';
import type { ChatOperation } from '../../../packages/plugin-sdk/src/operator-whatsapp';
import { pluginCancellationSummary } from './pluginCancellationResults';
import type { PluginCancellationResult } from '../../../packages/plugin-sdk/src/cancellations';
import { MemberSubscriptions } from '../../platform/pluginRuntime/runtime/memberSubscriptions';
import { registerSubscriptions } from '../../adminBot/commands/subscriptions';
import { archiveCourier, authorizeArrivalArchive, deliveryPlanner } from '../../platform/chatArchive/archiveCourier';
import { archivedGroupHistoryReader, countArchivedGroupHistory } from '../../platform/chatArchive/archivedGroupHistory';
import type { ReadArchivedGroupHistory } from '../../platform/transport/groupHistoryBundle';
import { archiveSendQuoteResolver } from '../../platform/chatArchive/archiveSendQuote';
import { chatArchiveNavigationUrl, createChatArchiveGroupUrlResolver } from '../../platform/chatArchive/chatArchiveGroupUrl';
import { ChatArchiveNoticeService, chatArchiveScopeName } from '../../platform/chatArchive/chatArchiveNotice';
import { SensitiveMessageSuppressionService } from '../../platform/chatArchive/sensitiveMessageSuppression';
import { chatArchiveWebConfigFromAppConfig } from '../../platform/chatArchive/chatArchiveWebConfig';
import { routedChatArchiveReader } from '../../platform/chatArchive/chatArchiveAccountRouter';
import { ChatArchiveWebService } from '../../platform/chatArchive/chatArchiveWebService';
import { decideArchivedSticker, type ArchivedStickerHost, type AuthorizedArchivedStickerMedia } from '../../platform/chatArchive/archivedStickerSend';
import { recordedUnitMember, recordedUnitMemberIds } from '../../platform/chatArchive/recordedUnitMembers';
import { createChatArchiveWebTokenVerifier, CHAT_ARCHIVE_WEB_AUDIENCE, CHAT_ARCHIVE_CREW_ROLE, internalTokenVerifier } from '../../platform/chatArchive/chatArchiveWebHttp';
import { mintArchiveSignInLink, NATIVE_ARCHIVE_INSTALLATION_ID } from '../../platform/chatArchive/nativeArchiveAccess';
import { backfillChatArchiveScopeHistory } from '../../platform/chatArchive/chatArchiveScopeHistory';
import { createFreshScopeMembershipReader, createFreshScopeParticipantReader } from '../../platform/governance/authz/freshScopeMembership';
import { createPluginOperatorCapabilities } from '../../platform/pluginRuntime/runtime/pluginOperatorCapabilities';
import { startCrewContactDelivery } from '../../platform/pluginRuntime/runtime/crewContactDelivery';
import { createPluginContactCapabilities } from '../../platform/pluginRuntime/runtime/pluginContactCapabilities';
import { AccountPluginIdentityAccess } from '../../platform/pluginRuntime/runtime/pluginIdentityAccess';
import { createPluginWorkflowTransport } from '../../platform/pluginRuntime/runtime/pluginWorkflowTransport';
import type { UnitClockContext } from '../../platform/governance/scopes/unitClock';
import { createPluginGroupTimezoneResolver } from '../../platform/pluginRuntime/runtime/pluginGroupTimezones';
import { z } from 'zod';
import {
  OutboxDeliveryClass,
  OutboxStatus,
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
import { recordBindingConfigDrift } from '../../platform/config/bindingConfigDriftRecord';
import { createPrivateDeliveryEstimate } from '../../platform/outbox/privateDeliveryEstimate';
import { createPrivateDeliveryStatus } from '../../platform/outbox/privateDeliveryStatus';
import { logger } from '../../platform/logging/logger';
import { createServer, defaultRuntimeStatus, type RuntimeAdminActionRegistry, type RuntimeStatus } from './httpServer';
import {
  createSingleFlightRuntimeReadinessReconciler,
  runtimeReadinessIdentityIsCurrent,
  runtimeStatusSnapshot,
  appStateRecoveryFromStatus,
  WATCHED_APP_STATE_COLLECTIONS
} from './runtimeStatusSnapshot';
import { executeCommunitySubgroupLinkProbeAction } from './communitySubgroupLinkProbeAction';
import { executeCommunitySubgroupLinkRearmAction } from './communitySubgroupLinkRearmAction';
import { provisionRuntimeCommunitySubgroup } from './communitySubgroupProvisioning';
import { OutboxService } from '../../platform/outbox/outboxService';
import {
  createOutboxDeliveryQueue,
  createOutboxDeliveryWorker,
  createOutboxWakeCallback,
  enqueueOutboxWake,
  enqueueOutboxWakeIfNeeded,
  getOutboxQueueName,
  type OutboxDeliveryQueue
} from '../../platform/outbox/outboxDeliveryQueue';
import { CrewPrivateDelivery, crewHandOffEmployer } from '../../platform/governance/crews/crewPrivateDelivery';
import { crewWorkersOf } from '../../platform/governance/crews/crewRegistry';
import { cachedCrewRoleDrain, cachedCrewStanding, crewServedAccounts, CrewRoleServingRecorder } from '../../platform/governance/crews/crewRoles';
import { CrewRecycleTurn, CrewRoleReadinessPublisher } from '../../platform/governance/crews/crewRecycleTurn';
import { commandsLeftToAnotherBot } from '../../platform/governance/commandsLeftToAnotherBot';
import { CrewWorkArbiter, crewMessageWorkKey } from '../../platform/governance/crews/crewWork';
import { CrewAddressingResolver, type CrewAddressing } from '../../platform/governance/crews/crewAddressing';
import { operatorBotsOf } from '../../platform/governance/operatorBots';
import { participantsWithSyncedFallback } from '../../platform/pluginRuntime/runtime/syncedRosterFallback';
import { archiveView } from '../../platform/chatArchive/chatArchiveLineage';
import { HOST_CONTRACTS, historyCourierId, hostContractProvider } from '../../platform/pluginRuntime/hostContracts';
import { ScopeTransferNotices } from '../../platform/governance/scopes/scopeTransferNotices';
import { syncBotPresentation } from '../../platform/bots/presentationSync';
import { editBotPresentation } from '../../platform/bots/botService';
import { automationHold } from '../../platform/transport/accountRestrictions';
import { createRuntimeTransport } from '../../platform/transport/factory';
import { acknowledgedPairingCodeValue } from '../../platform/transport/pairingCode';
import { archivedPrivateContactLookup, createRedisPrivateMessageSafetyStore, markPrivateMessageNewcomer, markPrivateMessageRequester, persistedPrivateChatAliases } from '../../platform/transport/privateMessageSafety';
import { commandConversationTransport } from '../../adminBot/router/commandConversationTransport';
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
import { parseCommand, parseIncomingMessage } from '../../adminBot/router/commandParser';
import { coreFlowControlCommand } from '../../platform/commands/reservedCommands';
import { PrivateManagedTargetFlow } from '../../adminBot/router/privateManagedTargetFlow';
import { PrivateContextFlow } from '../../adminBot/router/privateContextFlow';
import { PrivateContextResolver } from '../../platform/governance/units/privateContextResolver';
import { contextForAssistantTarget, expandAssistantTargetsByProfile, rememberedAssistantTarget } from '../../platform/governance/units/assistantProfiles';
import { withUnitClockContext } from '../../platform/governance/scopes/unitClockContext';
import { assistantFlowExecution } from '../../adminBot/flows/assistantFlow';
import { isAttachmentMessage, routeIncomingInteraction } from '../../adminBot/router/incomingInteractionRouter';
import { HelpNavigationPrompt } from '../../adminBot/router/helpNavigationPrompt';
import {
  privateManagedTargetLabels,
  PrivateManagedTargetResolver,
  type PrivateManagedTarget
} from '../../adminBot/router/privateManagedTargetResolver';
import { withFreshGroupEvidence } from '../../platform/transport/paceGate';
import { CrewAssistanceService } from '../../platform/governance/crews/crewAssistance';
import { prepareScheduledWork, botJobQueueFor, createJobQueue, createAssistantContinuationQueue, enqueuePluginJob } from '../../platform/jobs/queue';
import { createPaceEnqueue } from '../../platform/jobs/paceEnqueue';
import { createPaceOutlook } from '../../platform/transport/paceOutlook';
import { createRedisGroupControlBudgetStore } from '../../platform/transport/groupControlBudgetStore';
import { createRedisGroupControlCooldownStore } from '../../platform/transport/redisGroupControlCooldownStore';
import type { GroupControlGovernorPolicy } from '../../platform/transport/groupControlGovernor';
import type { PrivateMessageSafetyPolicy } from '../../platform/transport/privateMessageSafety';
import { asStatisticsFixture, statisticsTrafficFor } from '../../platform/statistics/runtime';
import { statisticsContext } from '../../platform/statistics/context';
import { createBotJobWorker } from '../../platform/jobs/botJobProcessor';
import { launchDurableJobs, pruneDurableJobs, shutdownDurableJobs } from '../../platform/jobs/durableQueue';
import { pluginDurable, pluginRunQueueName, registerPluginDurableFunctions, startPluginRuns, prunePluginRuns } from '../../platform/jobs/pluginRuns';
import { drainBullQueues } from '../../platform/jobs/bullDrain';
import { recoverStartupJobs } from '../../platform/jobs/startupRecovery';
import { registerHelpCommand, resolveHelpPrincipals } from '../../adminBot/router/help';
import { buildHelpCatalog } from '../../adminBot/router/helpCatalog';
import { createNewcomerGuideFor } from '../../platform/pluginRuntime/runtime/pluginNewcomerGuide';

import { collectCommandOperationProblems } from '../../adminBot/router/commandOperations';
import { collectHelpCoverageProblems, formatHelpCoverageProblems } from '../../adminBot/router/helpCoverage';
import { AccountSessionBinding } from '../../platform/governance/accounts/accountSessionBinding';
import { AccountManager } from '../../platform/governance/accounts/accountManager';
import { GroupManager, type GroupUnitCoveredEvent } from '../../platform/governance/groups/groupManager';
import {
  markDismantledGroupsLeftForArchiveLineage,
  type DismantleManagedGroupResult
} from '../../platform/governance/groups/groupLifecycle';
import {
  dismantleCommunityWithArchiveReplay,
  dismantleManagedGroupWithArchiveReplay
} from '../../platform/governance/groups/groupDismantleRunner';
import { ScopeManager } from '../../platform/governance/scopes/scopeManager';
import { AuditService } from '../../platform/audit';
import { OpsService } from '../../platform/operations';
import { PluginManager } from '../../platform/pluginRuntime/manager/pluginManager';
import { createDurablePluginRemovalCoordinator } from '../../platform/pluginRuntime/manager/pluginRemovalState';
import { registerChatArchiveCommands } from '../../adminBot/commands/chatArchiveCommands';
import { BUNDLED_PLUGIN_SOURCES } from '../../platform/pluginRuntime/registry';
import { pluginLoadPolicyFromConfig, pluginManagerOptionsFromConfig } from '../../platform/pluginRuntime/manager/pluginConfig';
import { PluginRuntimeLoader } from '../../platform/pluginRuntime/manager/pluginRuntimeLoader';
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
import {
  attachExistingCommunityGroup, decideCommunityGroupSuggestion, operateGroupAdministration, pluginWhatsAppAdministration
} from '../../platform/whatsappControls/groupAdministration';
import { groupLiveDetail } from './groupLiveDetail';
import { createPluginCommunityOperations } from '../../platform/pluginRuntime/runtime/pluginCommunityOperations';
import { createPluginDatabaseRegistry } from '../../platform/pluginRuntime/runtime/pluginDatabase';
import { PluginEventDispatcher } from '../../platform/pluginRuntime/runtime/pluginEventDispatcher';
import { scopedReleaseContext } from '../../platform/pluginRuntime/runtime/releaseContext';
import type { CommunitySetupSources } from '../../platform/pluginRuntime/runtime/communitySetup';
import { PluginExternalActionRegistry } from '../../platform/pluginRuntime/runtime/pluginExternalActionRegistry';
import { PluginServiceRegistry } from '../../platform/pluginRuntime/runtime/pluginServiceRegistry';
import { workflowAuthorizer } from '../../platform/workflows/authorization';
import { AssistantPersonalityStore } from '../../platform/nlAssistant/personalityStore';
import { AssistantArchiveLearner } from '../../platform/nlAssistant/personalityArchiveLearning';
import { AssistantSemanticHumourWorker } from '../../platform/nlAssistant/palhacoteCoreSemanticWorker';
import type { PluginRuntimeContext } from '../../platform/pluginRuntime/runtime/pluginRuntimeContext';
import { withPromotionPolicy } from '../../platform/pluginRuntime/runtime/promotionPolicy';
import { createRedisArrivalRequests, withApprovedRequestMemory } from '../../platform/pluginRuntime/runtime/arrivalKind';
import { PluginScopeResolver } from '../../platform/pluginRuntime/runtime/pluginScopeResolver';
import { createPluginTopologyCoverageProvider } from '../../platform/pluginRuntime/runtime/pluginTopologyCoverage';
import { TopologyCoverageProviderChoice } from '../../platform/governance/groups/topologyCoverage';
import { AccessRestrictionService, pluginAccessRestrictionsReader } from '../../platform/governance/access/accessRestrictionService';
import { hostChatReadConfinements } from '../../platform/governance/access/chatReadConfinements';
import { hostPrivateCommandReach } from '../../platform/governance/access/privateCommandReach';
import { privateCommandAllowed } from '../../platform/governance/access/privateCommandReach';
import {
  PluginRuntimeActivationSession,
  createPluginRuntimeActivationRequester
} from '../../platform/pluginRuntime/runtime/pluginRuntimeActivationSession';
import { reconcilePluginOwnedDataAtRuntimeStartup } from '../../platform/pluginRuntime/runtime/pluginOwnedDataStartupReconciler';
import { RuntimeIngressDrain } from '../../platform/pluginRuntime/runtime/runtimeIngressDrain';
import { runPluginRuntimeStartupAfterIdentityVerification } from '../../platform/pluginRuntime/runtime/verifiedRuntimeStartup';
import { accountRuntimePluginConsumerKey } from '../../platform/pluginRuntime/runtime/pluginRuntimeRevisionService';
import { createRedisPluginEphemeralStoreFactory, type PluginEphemeralStore } from '../../platform/pluginRuntime/runtime/pluginEphemeralStore';
import {
  botSendOriginForPlugin,
  createRedisBotSendOriginStore,
  createSendOriginRecordingTransport,
  parseBotSendOrigin,
  withBotSendOrigin
} from '../../platform/delivery/sendOrigin';
import {
  ASSISTANT_ACTIVITY_TEXT_MAX_CHARACTERS,
  createAssistantSelfActivityReader,
  truncateActivityText,
  type AssistantUndeliveredMessage
} from '../../platform/nlAssistant/selfActivity';
import { ASSISTANT_AMBIENT_OWN_MESSAGES_MAX } from '../../platform/nlAssistant/ambientContext';
import { LocalPluginMediaStore } from '../../platform/pluginRuntime/runtime/pluginMediaStore';
import { PrismaPluginDataStore } from '../../platform/pluginRuntime/manager/pluginDataStore';
import type { PluginGroupDismantleSource } from '../../platform/pluginRuntime/types';
import { NativeWorkflowActions, observeFlowEventRsvp } from '../../platform/workflows/nativeActions';
import { scopedFlowEngine } from '../../adminBot/flows/pluginFlowOwner';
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
import { LiveInputWindow, liveInput, withdrawProposal, type LiveInput } from '../../platform/whatsapp/editedInput';
import { admitInboundMessage } from './inboundMessageAdmission';
import {
  AccountReadReceiptService,
  markReadAfterAdmission,
  type ReadReceiptCandidate
} from './readReceiptPolicy';
import { messageMentionsIdentity } from './botIdentityEnvelope';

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
import { bindMessageSlotDelivery } from '../../platform/delivery/deliverMessageSlot';
import { MessageAttachmentStore } from '../../platform/delivery/messageAttachmentStore';
import { pluginAi } from '../../platform/pluginRuntime/runtime/pluginAi';
import { I18nService, pluginLanguageService } from '../../platform/i18n';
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
import { ASSISTANT_AMBIENT_CONTENT_MAX_CHARACTERS, archivedMessageContent, type AssistantMessageContent } from '../../platform/nlAssistant/messageContent';
import { createAssistantReplyMediaSource } from '../../platform/nlAssistant/replyMedia';
import { selectPrivateAssistantManagedTarget } from './privateAssistantTargetSelection';
import { PrivateAssistantScopeFlow } from './privateAssistantScopeFlow';
import type { PluginCommandExecutionInput, PluginCommandExecutionResult, PluginCommandPreflight } from '../../platform/pluginRuntime/runtime/pluginCommandExecution';
import type {
  PluginCancellationRegistration,
  PluginCommandContext,
  PluginExternalActionRegistrationContext,
  PluginServiceRegistrationContext
} from '../../platform/pluginRuntime/types';
import { executeVerifiedAdminRoleMutation, type AdminRoleOperation } from './adminRoleMutation';
import { replayTargetChats } from './chatArchiveReplayTargets';
import { cleanWhatsAppAccountDisplayName, formattedPhoneNumber } from '../../platform/whatsapp/accountService';
import { createDeploymentIntegrations, prepareDeploymentIntegrations } from '../../platform/integrations/deploymentIntegrations';
import { archiveMemberReader } from '../../platform/chatArchive/archiveMemberReader';
import { resolveArchiveAccess } from '../../platform/chatArchive/archiveAccessResolution';

/** The account's one WhatsApp connection: WABP runs on whatsmeow only (12-09). */
const WHATSAPP_CONNECTION_PROVIDER_ID = 'whatsmeow';
// Participant changes (join, leave, add, remove, promote, demote) refresh the affected group at once;
// this sweep only catches settings changes the transports do not report (for example announce mode).
const GROUP_STATE_REFRESH_INTERVAL_MS = 15 * 60 * 1000;
const OBJECT_STATE_ARCHIVE_RECOVERY_INTERVAL_MS = 30_000;
const OBJECT_STATE_ARCHIVE_RECOVERY_BATCH_SIZE = 250;
const NEWCOMER_ACTIONS = new Set<NormalizedParticipantChangeEvent['action']>(['join', 'add', 'membership_approved']);
const GROUP_PARTICIPANT_SYNC_ACTIONS = new Set<NormalizedParticipantChangeEvent['action']>([
  'join',
  'membership_approved',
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
  await recordBindingConfigDrift(prisma, config.RUNTIME_BINDING_ID, loadedEnv);
  const runtimeConfig = new RuntimeConfigService(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
  const identityAddresses = new IdentityAddressService(prisma, WHATSAPP_CONNECTION_PROVIDER_ID, logger);
  const accessRestrictions = new AccessRestrictionService(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
  const chatReadConfinements = hostChatReadConfinements(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
  const privateCommandReach = hostPrivateCommandReach(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
  const inboundIngress = new RuntimeIngressDrain(false);
  const transportAccount = await prisma.whatsAppAccount.findUniqueOrThrow({
    where: { id: config.WHATSAPP_ACCOUNT_ID },
    select: { phoneNumber: true }
  });
  // Set once the archive exists below: the archive itself is built on this transport.
  let readArchivedGroupHistory: ReadArchivedGroupHistory | undefined;
  // 12-09: a person's phone number and @lid count as one person for first-contact tracking.
  const privateChatAliases = persistedPrivateChatAliases(identityAddresses);
  // Set once the plugins are loaded (below): whether a loaded plugin declares queue priority (pluginQueuePriority.ts).
  let declaresQueuePriority: ((pluginId: string) => boolean) | undefined;
  const chatEvents = createRedisChatEventPublisher(config.REDIS_URL, config.RUNTIME_BINDING_ID);
  const avatarChanged = () => chatEvents.publish(archiveAvatarHintId, 'state');
  const chatState = new ChatStateStore(prisma, config.RUNTIME_BINDING_ID, chatEvents);
  const groupSnapshots = createRedisGroupSnapshotCache(config.REDIS_URL);
  const runtimeTransport = workerChannel ? workerTransport(workerChannel) : createRuntimeTransport(config, {
    restrictionDb: prisma,
    groupSnapshots,
    chatStateObserver: chatState,
    onPictureChanged: async (wid, removedAt) => {
      const accountWid = currentBotWid ?? await runtimeTransport.getCurrentBotWid().catch(() => undefined);
      if (await chatArchive.requestChangedAvatar(wid, accountWid, removedAt)) avatarChanged();
    },
    companion: await reserveCompanion(prisma, config.WHATSAPP_ACCOUNT_ID, config.WHATSAPP_SESSION_ID),
    expectedAccountPhoneNumber: transportAccount.phoneNumber ?? undefined,
    isIngressOpen: () => inboundIngress.isOpen(),
    groupControlPolicy: () => runtimeConfig.cachedGroupControlGovernorPolicy(),
    privateMessagePolicy: () => runtimeConfig.cachedPrivateMessageSafetyPolicy(),
    // Declared by the loaded plugin and granted on this account; until the plugins are loaded, nobody has it.
    pluginQueuePriority: async (pluginId) => Boolean(declaresQueuePriority?.(pluginId)) && runtimeConfig.pluginHasQueuePriorityGrant(pluginId),
    isKnownPrivateContact: archivedPrivateContactLookup(prisma, config.RUNTIME_BINDING_ID, privateChatAliases),
    privateChatAliases,
    // Native history shares read the archive when this process's caches do not reach back far enough.
    readArchivedGroupHistory: async (group, window) => readArchivedGroupHistory ? readArchivedGroupHistory(group, window) : [],
    resolveSendQuote: archiveSendQuoteResolver(prisma, config.RUNTIME_BINDING_ID),
    identityAddresses
  });
  identityAddresses.bindSource(runtimeTransport);
  const sensitiveMessages = new SensitiveMessageSuppressionService(prisma, config.RUNTIME_BINDING_ID, config.WHATSAPP_ACCOUNT_ID);
  const chatArchiveWebConfig = chatArchiveWebConfigFromAppConfig(config);
  if (chatArchiveWebConfig?.mode === 'native') {
    // WABP's own archive site covers every scope of this account; each reader still requires the archive owner
    // plugin to be enabled in the scope. The list is shared by reference and refreshed as scopes come and go.
    const refreshNativeArchiveScopes = async () => {
      const scopes = await prisma.unit.findMany({ where: { whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID, kind: { not: 'BOT' }, chats: { some: {} } },
        select: { id: true }, orderBy: { id: 'asc' } });
      chatArchiveWebConfig.allowedUnitIds.splice(0, chatArchiveWebConfig.allowedUnitIds.length, ...scopes.map((scope) => scope.id));
    };
    await refreshNativeArchiveScopes();
    setInterval(() => { void refreshNativeArchiveScopes().catch((error) => logger.warn({ error }, 'Archive scope refresh failed')); }, 5 * 60_000).unref();
    logger.info({ publicUrl: chatArchiveWebConfig.publicUrl, scopes: chatArchiveWebConfig.allowedUnitIds.length }, 'WABP member archive site enabled');
  }
  const chatArchive = new ChatArchiveService(prisma, config.WHATSAPP_ACCOUNT_ID, {
    mediaStore: new LocalChatArchiveMediaStore(config.MEDIA_STORAGE_DIR),
    runtimeBindingId: config.RUNTIME_BINDING_ID,
    archiveShadowStore: runtimeTransport,
    identityAddresses,
    // A bot that took over reads its predecessors' archive too (user 12-01).
    lineage: () => archiveView(prisma, config.RUNTIME_BINDING_ID)
  });
  readArchivedGroupHistory = archivedGroupHistoryReader(chatArchive);
  const queue = createJobQueue(config);
  const readReceipts = new AccountReadReceiptService({ transport: runtimeTransport, logger });
  const messageLedger = new MessageLedger(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
  const inputs = new LiveInputWindow();
  const accountRouting = new WhatsAppAccountRoutingService(
    prisma,
    config.WHATSAPP_ACCOUNT_ID,
    config.RUNTIME_BINDING_ID,
    config.WHATSAPP_SESSION_ID,
    identityAddresses
  );
  let currentBotWid: string | undefined;
  const archiveIncomingMessage = async (
    message: NormalizedMessage,
    receivedAt?: Date
  ): Promise<ChatArchiveEligibleWriteResult | undefined> => {
    try {
      return await archiveLiveMessage(chatArchive, message, {
        ...(receivedAt ? { receivedAt } : {}),
        downloadMedia: (messageId) => runtimeTransport.downloadMedia(messageId),
        ...(runtimeTransport.downloadProfilePicture
          ? { downloadProfilePicture: (wid) => runtimeTransport.downloadProfilePicture?.(wid) ?? Promise.resolve(null) }
          : {})
      }, chatEvents);
    } catch (error) {
      logger.warn({
        error,
        messageId: message.id,
        chatId: message.chatId
      }, 'Chat archive write failed');
      if (!message.privacy?.viewOnce && !message.privacy?.disappearing) {
        await scheduleRecovery(queue, { kind: 'repair', session: config.WHATSAPP_SESSION_ID,
          chatId: message.chatId, missingId: message.id, from: message.timestamp.getTime(),
          until: Math.max(Date.now(), message.timestamp.getTime()) + 15_000 })
          .catch(cause => logger.warn({ cause }, 'Archive recovery scheduling failed'));
      }
      return undefined;
    }
  };

  type OperateResult = { receipt: ReadReceiptCandidate | undefined; tracked: LiveInput | undefined };
  type Operate = (message: NormalizedMessage, receivedAt: Date, tracked?: LiveInput) => Promise<OperateResult>;
  const admitMessage = async (observation: TransportMessageObservation, operate: Operate) => {
    const message = observation.message;
    // Provider history and alternate event sources must be filtered before
    // admission, assistant memory, or any message ledger can persist bytes.
    if (!await sensitiveMessages.sanitize(message)) return;
    if (observation.kind === 'content' && message.fromMe && message.fromPrimaryPhone) {
      const addresses = await privateChatAliases(message.chatId);
      const chatId = addresses.find(address => address.endsWith('@c.us')) ?? message.chatId;
      await chatState.primaryPhoneMessage({ ...message, chatId: chatId.replace(/@s\.whatsapp\.net$/u, '@c.us') })
        .catch(error => logger.warn({ error }, 'Could not record the primary phone read marker'));
    }
    const receivedAt = new Date();
    let readReceiptCandidate: ReadReceiptCandidate | undefined;
    const admission = await admitInboundMessage({
      inputs,
      observation,
      receivedAt,
      classify: (candidate) => accountRouting.classifyMessage(candidate),
      archive: (candidate) => archiveIncomingMessage(candidate, receivedAt),
      remember: (candidate) => messageLedger.remember(candidate),
      claim: (candidate, accountId) => accountRouting.claimMessageProcessing(candidate, accountId),
      release: (candidate, accountId) => accountRouting.releaseMessageProcessing(candidate, accountId),
      operate: async message => {
        const tracked = liveInput.getStore();
        const result = await operate(message, receivedAt, tracked);
        readReceiptCandidate = result.receipt;
        if (tracked && result.tracked) Object.assign(tracked, result.tracked);
      }
    });
    observation.archived = admission.archived ?? false;
    observation.processingReceiptStatus = admission.outcome === 'processed' ? 'completed' : 'suppressed';
    observation.processingReceiptReason = admission.reason;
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
    if (admission.outcome === 'processed' && message.context==='group' && !message.fromMe && observation.kind!=='update') {
      void runtimeConfig.cachedGroupControlGovernorPolicy().then(policy=>
        scheduleRead(prisma,message.chatId,config.RUNTIME_BINDING_ID,policy,false)
      ).catch(error=>logger.warn({error},'Could not schedule group receipt'));
    }
    await markReadAfterAdmission({
      admission,
      candidate: readReceiptCandidate,
      marker: readReceipts
    });
  };
  if (!workerChannel && process.env.PLUGIN_RUNTIME_WORKERS === '1') {
    return supervise({
      entry: __filename, config, db: prisma, transport: runtimeTransport,
      activate: priority => {
        declaresQueuePriority = id => priority.has(id);
        inboundIngress.open();
      },
      message: (observation, call) => admitMessage(observation, (message, receivedAt, tracked) =>
        call<OperateResult>(message, receivedAt, tracked))
    });
  }
  // A deployment's own integrations (deploymentIntegrations.ts) set up what must exist before any transport
  // wrapper, e.g. the Topomare login-code sender's sealed copy of the transport.
  const deploymentPreparation = await prepareDeploymentIntegrations({ config, prisma, identityAddresses, runtimeTransport, logger,
    accountDeploymentDigest: loadedEnv.WABP_ACCOUNT_DEPLOYMENT_SHA256 });
  // Remembers which feature sent each message, so the assistant can speak for all of them.
  const botSendOrigins = createRedisBotSendOriginStore(config.REDIS_URL, config.RUNTIME_BINDING_ID);
  const originRecordingTransport = createSendOriginRecordingTransport(runtimeTransport, {
    store: botSendOrigins,
    onError: (error) => logger.debug({ errorName: error instanceof Error ? error.name : 'Error' }, 'Bot send origin was not recorded')
  });
  // Classified command conversations announce a private handoff before any private send.
  // Join requests WhatsApp reported or this bot approved: plugins are told an approved request from an add (arrivalKind.ts).
  const arrivalRequests = createRedisArrivalRequests(config.REDIS_URL);
  const transport: TransportAdapter = withApprovedRequestMemory(withPromotionPolicy(() => pluginEventDispatcher, commandConversationTransport(bindMessageSlotDelivery(createChatArchiveTransport(originRecordingTransport, {
    archive: chatArchive, chatEvents,
  }), {
    db: prisma,
    runtimeBindingId: config.RUNTIME_BINDING_ID,
    whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID
  }))), arrivalRequests, async (wid) => (await identityAddresses.resolveStableIdentity(wid)).identityId,
  (error) => logger.warn({ errorName: error instanceof Error ? error.name : 'Error' }, 'Approved join request was not remembered'));

  const pluginMediaStore = new LocalPluginMediaStore({
    rootDir: config.MEDIA_STORAGE_DIR,
    transport,
    logger
  });
  // Plugins' and the console's member reads fall back to the synced roster when WhatsApp won't answer (Core API 0.3.46).
  const pluginGroupParticipants = participantsWithSyncedFallback({
    db: prisma, runtimeBindingId: config.RUNTIME_BINDING_ID, live: (groupWid) => transport.getGroupParticipants(groupWid), logger
  });
  const checkArchiveAfterReady = async (since: number) => {
    await scheduleRecovery(queue, { kind: 'discover', session: config.WHATSAPP_SESSION_ID, from: since });
  };
  const lastSession = await prisma.whatsAppSession.findUnique({
    where: { id: config.WHATSAPP_SESSION_ID }, select: { disconnectedAt: true, readyAt: true }
  });
  const interruptedAt = lastSession?.disconnectedAt && (!lastSession.readyAt || lastSession.disconnectedAt > lastSession.readyAt)
    ? lastSession.disconnectedAt.getTime() : Date.now();
  // 12-09: a deferred plugin action replays only while no later action changed the same thing (actionIntents.ts).
  const actionIntents = createRedisActionIntents(config.REDIS_URL);
  const assistantContinuationQueue = createAssistantContinuationQueue(config);
  const outboxQueue = createOutboxDeliveryQueue(config);
  // 12-13: the job queues run on DBOS (durableQueue.ts); this runtime recovers and runs only its own queues.
  await launchDurableJobs({
    executorId: `wabp:${config.RUNTIME_BINDING_ID}`,
    queues: [...queue.queueNames, assistantContinuationQueue.name, outboxQueue.name, pluginRunQueueName(config.RUNTIME_BINDING_ID)]
  });
  await startPluginRuns(config.RUNTIME_BINDING_ID);
  if (!stagingWorker) await drainBullQueues(config.REDIS_URL, [queue, assistantContinuationQueue, outboxQueue])
    .catch((error: unknown) => logger.warn({ error }, 'Moving BullMQ jobs to the durable queues failed; retried at the next start'));
  const durablePruneTimer = workerChannel ? undefined : setInterval(() => {
    void pruneDurableJobs().catch((error: unknown) => logger.warn({ error }, 'Pruning finished jobs failed'));
    void prunePluginRuns().catch((error: unknown) => logger.warn({ error }, 'Pruning finished plugin runs failed'));
  }, 6 * 3600_000);
  durablePruneTimer?.unref();
  // Worker bots: background private texts may be sent by a crew worker whose limits allow it now.
  const crewWorkerQueues = new Map<string, OutboxDeliveryQueue>();
  // One handle on the private-message limits' shared state, for the crew's routing and plugins' delivery estimates.
  const privateMessageSafetyStore = createRedisPrivateMessageSafetyStore(config.REDIS_URL);
  // 12-09 pace: when each crew member could do work at its own pace, read-only, and crew work onto a member's queue.
  const crewGroupPace = createRedisGroupControlBudgetStore(config.REDIS_URL, logger);
  const crewGroupCooldown = createRedisGroupControlCooldownStore(config.REDIS_URL);
  const crewPolicies = new Map<string, { at: number; group: Promise<GroupControlGovernorPolicy>; message: Promise<PrivateMessageSafetyPolicy> }>();
  const crewPolicyFor = (accountId: string) => {
    const cached = crewPolicies.get(accountId);
    if (cached && Date.now() - cached.at < 60_000) return cached;
    const settings = new RuntimeConfigService(prisma, accountId);
    const fresh = { at: Date.now(), group: settings.groupControlGovernorPolicy(), message: settings.privateMessageSafetyPolicy() };
    fresh.group.catch(() => crewPolicies.delete(accountId));
    fresh.message.catch(() => crewPolicies.delete(accountId));
    crewPolicies.set(accountId, fresh);
    return fresh;
  };
  const paceDeps: Parameters<typeof createPaceOutlook>[0] = {
    groupPace: crewGroupPace,
    messagePace: privateMessageSafetyStore,
    groupCooldown: crewGroupCooldown.store,
    groupPolicy: (accountId) => crewPolicyFor(accountId).group,
    messagePolicy: (accountId) => crewPolicyFor(accountId).message
  };
  const paceOutlook = createPaceOutlook({ ...paceDeps, queued: queuedMessageCounts(prisma) });
  const interactiveOutlook = createPaceOutlook({ ...paceDeps, queued: queuedMessageCounts(prisma, true), requirePrivateSafetyState: true });
  // Bot Profiles v2: which crew bot does the work of a chat several of them act in (crew order or synergetic).
  const crewDataHome = await crewPluginDataHome(prisma, { runtimeBindingId: config.RUNTIME_BINDING_ID, pluginDatabaseDir: config.PLUGIN_DATABASE_DIR });
  const assistanceWarning = (error: unknown) => logger.warn({ error: describeRuntimeError(error) }, 'Crew preparation deferred');
  const assignments = new OperationalAssignments(prisma, config.RUNTIME_BINDING_ID, paceOutlook,
    scope => crewDataHome?.resolve(scope)?.admissionReceipt,
    (route, key) => { void assistance.request(route, key).catch(assistanceWarning); });
  const crewWork = new CrewWorkArbiter(prisma, config.RUNTIME_BINDING_ID, { paceOutlook });
  const crewWorkQueues = createPaceEnqueue(config);
  const crewPrivateDelivery = new CrewPrivateDelivery({
    db: prisma,
    chatAliases: privateChatAliases,
    store: privateMessageSafetyStore,
    paceOutlook,
    paceEnqueue: crewWorkQueues.paceEnqueue,
    employer: { bindingId: config.RUNTIME_BINDING_ID, accountId: config.WHATSAPP_ACCOUNT_ID },
    wakeWorker: async (workerBindingId, outboxId) => {
      let queue = crewWorkerQueues.get(workerBindingId);
      if (!queue) {
        queue = createOutboxDeliveryQueue({ RUNTIME_BINDING_ID: workerBindingId });
        crewWorkerQueues.set(workerBindingId, queue);
      }
      await enqueueOutboxWake(queue, { reason: 'crew-handoff', idempotencyKey: `message:${outboxId}` });
    }
  });
  const outbox = new OutboxService(
    prisma,
    new PrismaAuditLogger(prisma),
    config.RUNTIME_BINDING_ID,
    {
      wake: createOutboxWakeCallback(outboxQueue),
      privateDeadlineMissed: (unit, id, deadline) => assistance.privateDuty(unit, id, 'Private delivery', deadline).catch(assistanceWarning),
      crewRoute: (row, payload) => crewPrivateDelivery.route(row, payload),
      allowContinuationOffer: (id, chatId) => continuations.maySend(id, chatId),
      allowPluginDelivery: async (guard, recipient) => {
        if (!await scopeSettings.isEnabled(guard.pluginId, guard.unitId)) return false;
        const result = await pluginServiceRegistry.forPlugin(guard.pluginId).call<{ allowed: boolean }>({
          serviceId: guard.pluginId + '.delivery.v1', method: 'allowDelivery', unitId: guard.unitId,
          input: { ...guard.input, recipient }
        });
        return result.allowed === true;
      }
    }
  );
  const crewReclaimWake = createOutboxWakeCallback(outboxQueue);
  const wakeOutboxOf = async (bindingId: string, idempotencyKey: string) => {
    if (bindingId === config.RUNTIME_BINDING_ID) { await enqueueOutboxWake(outboxQueue, { reason: 'reply-received', idempotencyKey }); return; }
    let queue = crewWorkerQueues.get(bindingId);
    if (!queue) {
      queue = createOutboxDeliveryQueue({ RUNTIME_BINDING_ID: bindingId });
      crewWorkerQueues.set(bindingId, queue);
    }
    await enqueueOutboxWake(queue, { reason: 'reply-received', idempotencyKey });
  };
  let pluginRuntimeMarkedActive = false;
  const crewReclaimTimer = setInterval(() => {
    if (stagingWorker && !pluginRuntimeMarkedActive) return;
    void crewPrivateDelivery.reclaimStale()
      .then((ids) => Promise.all(ids.map((outboxId) => crewReclaimWake({ outboxId, reason: 'crew-reclaimed' }))))
      .catch((error) => logger.warn({ error }, 'Crew hand-off reclaim failed'));
  }, 2 * 60_000);
  crewReclaimTimer.unref?.();
  const i18n = new I18nService({ db: prisma, whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID,
    profileForUnit: runtimeProfileForUnit(prisma, config.RUNTIME_BINDING_ID),
    onPackEnabled: () => scheduleLanguageRevisions(prisma, config.WHATSAPP_ACCOUNT_ID, queue) });
  const chatArchiveAccess = new ChatArchiveAccessService(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID, undefined, chatReadConfinements,
    (ids, unit) => memberReader(config.RUNTIME_BINDING_ID, scopeSettings)(ids, unit));
  const archiveGroupUrl = chatArchiveWebConfig ? createChatArchiveGroupUrlResolver({ db: prisma,
      whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID, runtimeBindingId: config.RUNTIME_BINDING_ID,
      publicUrl: chatArchiveWebConfig.publicUrl, allowedUnitIds: chatArchiveWebConfig.allowedUnitIds,
      scopePluginId: () => archiveOwnerId, browserLinksEnabled: async (unitId, feature) => (await archiveAccess(unitId, feature)).allowed,
      allowHttp: chatArchiveWebConfig.mode === 'native' }) : undefined;
  const chatArchiveExporter = new ChatArchiveExportService(chatArchive, chatArchiveAccess, undefined, archiveGroupUrl);
  if (!stagingWorker) await migrateOfficialPluginIds(prisma, {
    pluginDatabaseDir: config.PLUGIN_DATABASE_DIR,
    whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID
  });
  if (!stagingWorker) await i18n.refreshSourceBackedLanguagePacks({ allAccounts: true });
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

  const pluginRuntime = await new PluginRuntimeLoader({
    failOnLoadError: stagingWorker,
    db: prisma,
    bundledPlugins: BUNDLED_PLUGIN_SOURCES,
    policy: pluginLoadPolicyFromConfig(config)
  }).loadPlugins();

  const loadedPlugins = pluginRuntime.plugins;
  const conversation = bindConversationProvider(pluginRuntime, prisma, config);
  const directAssistant = conversation?.personalAssistant();
  const assistantManifest = conversation?.manifest;
  const conversationConfig = { RUNTIME_BINDING_ID: config.RUNTIME_BINDING_ID };
  const loadedPluginManifests = loadedPlugins.map((plugin) => plugin.manifest);
  // Bot Profiles v2: the crew's folder for crew-shared plugin data (undefined until the crew's data moved there).
  const pluginManager = new PluginManager(
    prisma,
    loadedPluginManifests,
    new PrismaAuditLogger(prisma),
    {
      ...pluginManagerOptionsFromConfig(config),
      runtimeBindingId: config.RUNTIME_BINDING_ID,
      runtimePluginSources: pluginRuntime.pluginRecords,
      crewDataHome,
      runSourceBackedDataMigrations: true,
      coordinatePluginRemoval: createDurablePluginRemovalCoordinator(prisma),
      requestRuntimeActivation: createPluginRuntimeActivationRequester({ db: prisma })
    }
  );
  declaresQueuePriority = (pluginId) => Boolean(pluginManager.getManifest(pluginId)?.queuePriority);
  if (!stagingWorker) await pluginManager.prepareSourceBackedDatabases();
  // Plugins name a unit (community or group); settings belong to the Bot Profile this bot uses there.
  const scopeSettings = new PluginUnitSettings(new UnitResolver(prisma, config.RUNTIME_BINDING_ID), pluginManager);
  const pluginPolicy = new PolicyEngine(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID, {
    plugins: loadedPlugins,
    enabledConfig: async (pluginId, unitId, groupWid) => {
      const profile = await scopeSettings.profileFor(unitId, groupWid);
      if (!profile || !await pluginManager.isEnabled(pluginId, profile)) return null;
      return pluginManager.resolveConfig(pluginId, profile);
    },
    databases: plugin => databaseRegistryFor(plugin)
  });
  const sourceContactSyncEnabled = async (pluginId: string, accountId: string, bindingId: string, unitId: string, requiredConfig: Record<string, string | boolean>) => {
    const profile = await new UnitResolver(prisma, bindingId).profileForUnit(unitId);
    const settings = pluginManager.readViewForAccount(accountId, bindingId);
    if (!profile || !await settings.isEnabled(pluginId, profile)) return false;
    const { config: current } = await settings.resolveConfig(pluginId, profile);
    return Object.entries(requiredConfig).every(([key, value]) => Object.hasOwn(current, key) && current[key] === value);
  };

  // Bot Profiles v2: a person's private contexts with this bot (none until v2 is on).
  const privateContexts = new PrivateContextResolver(prisma, config.RUNTIME_BINDING_ID, new UnitResolver(prisma, config.RUNTIME_BINDING_ID),
    Date.now, crewHandOffEmployer(prisma, identityAddresses, config.RUNTIME_BINDING_ID));
  for (const manifest of loadedPluginManifests) {
    i18n.registerDefaultCatalog(i18n.getDefaultLocale(), manifest.messageNamespace, manifest.defaultMessages);
  }
  if (stagingWorker) await activateShippedTranslations(prisma, config,
    error => logger.warn({ error }, 'Unable to activate shipped plugin translations'));
  await i18n.reloadInstalledLanguagePacks();
  await i18n.initializeMessageCatalogs(loadedPluginManifests);
  if (!stagingWorker) await scheduleLanguageRevisions(prisma, config.WHATSAPP_ACCOUNT_ID, queue);
  const router = new CommandRouter(
    new CommandGuard(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID, identityAddresses, scopeSettings, privateCommandReach, privateContexts, pluginPolicy),
    new PrismaAuditLogger(),
    true,
    i18n,
    identityAddresses,
    config.RUNTIME_BINDING_ID
  );
  const accountSession = new AccountSessionBinding(config, prisma, new PrismaAuditLogger(prisma), identityAddresses);
  const accountManager = new AccountManager(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
  let pluginEventDispatcher: PluginEventDispatcher | undefined;
  const dispatchGroupUnitCovered = async (event: GroupUnitCoveredEvent) => {
    await pluginEventDispatcher?.dispatchGroupUnitCovered({
      unitId: event.unitId,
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
  const topologyCoverageProvider = new TopologyCoverageProviderChoice(prisma, config.RUNTIME_BINDING_ID);
  const groupManager = new GroupManager(prisma, new PrismaAuditLogger(prisma), config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID, {
    onGroupUnitCovered: dispatchGroupUnitCovered,
    requestChildCoverage: async (binding, payload) => {
      const job = await botJobQueueFor(binding).add('group.communityChild', { type: 'group.communityChild', payload },
        { jobId: 'community-child-' + payload.groupId, attempts: 3, priority: 1, removeOnComplete: true });
      // Keep registration (and a racing first request) behind the manager's decision.
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const state = await job.getState();
        if (state === 'completed') return;
        if (state === 'failed') break;
        await new Promise(resolve => setTimeout(resolve, 300));
      }
      throw new Error('Community Governor did not finish subgroup registration in time.');
    },
    topologyCoverage: createPluginTopologyCoverageProvider({
      db: prisma,
      runtimeBindingId: config.RUNTIME_BINDING_ID,
      dispatcher: () => pluginEventDispatcher,
      ownerPluginId: async () => topologyCoverageProvider.pluginId(pluginEventDispatcher?.topologyCoverageProviderIds() ?? [])
    })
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
    chatArchive,
    translatorForIdentity: (identityId, unitId) => i18n.translatorForIdentity(identityId, unitId)
  });
  const scopeManager = new ScopeManager(prisma, config.WHATSAPP_ACCOUNT_ID);
  const auditService = new AuditService();
  const opsService = new OpsService(prisma, config.WHATSAPP_ACCOUNT_ID);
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
    unitId?: string | undefined;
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
      ...(input.unitId ? { unitId: input.unitId } : {})
    });
    await pluginEventDispatcher?.dispatchGroupDismantled({ result, source: input.source });
    return result;
  };
  const runCommunityDismantle = async (input: {
    chatId: string;
    unitId?: string | undefined;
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
      ...(input.unitId ? { unitId: input.unitId } : {})
    });
    await pluginEventDispatcher?.dispatchGroupDismantled({ result, source: input.source });
    return result;
  };
  const canReadArchive = async (recipientWid: string, chatId: string) =>
    chatArchiveAccess.canReadChat(recipientWid, chatId);
  const pluginActionExecutor = new PluginActionExecutor({
    postSendPluginId: assistantManifest?.pluginId,
    canApprove: (unitId, chatId) => assignments.canApprove(unitId, chatId),
    coversGroup: (unitId, groupId, groupWid) => pluginScopeResolver.coversGroup(unitId, groupId, groupWid),
    authorizeArrivalArchive: authorizeArrivalArchive({ plugins: pluginManager,
      covers: async (unitId, chatId) => (await pluginScopeResolver.resolveGroupScopes(chatId)).some(scope => scope.unitId === unitId),
      identityId: async wid => (await identityAddresses.resolveStableIdentity(wid)).identityId,
      memberScope: unitId => pluginScopeResolver.memberUnitFor(unitId, id => scopeSettings.isEnabled(historyCourierId(loadedPlugins.map((plugin) => plugin.manifest)) ?? '', id)),
      canRead: canReadArchive, planner: deliveryPlanner(() => pluginEventDispatcher) }),
    transport,
    queue,
    actionIntents: { store: actionIntents, accountId: config.WHATSAPP_ACCOUNT_ID },
    audit: new PrismaAuditLogger(prisma),
    knownGroupSettings: knownGroupSettingsStore(prisma, config.RUNTIME_BINDING_ID),
    accessRestrictions,
    outbox,
    groups: groupManager,
    identityAddresses,
    afterGroupDismantle: finalizeGroupDismantle,
    dismantleManagedGroup: runGroupDismantle,
    dismantleCommunity: runCommunityDismantle,
    afterMessageSend: async (sent) => {
      if (sent.pluginId !== assistantManifest?.pluginId || sent.action.type !== 'message.sendText') {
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
      const ticket = sent.action.assistantPersonalityTicket;
      if (ticket && chatId === sent.groupWid && chatId === sourceMessage.chatId) {
        const address = await assistantPersonality.address(sent.unitId, chatId);
        if (address) await assistantPersonality.sent(address, ticket, messageId, sent.action.text).catch(error =>
          logger.warn({ error }, 'Could not record assistant personality reply'));
      }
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
        ...(quotedMessageId && !('quoteDropped' in sent.result && sent.result.quoteDropped === true)
          ? { replyTo: { messageId: quotedMessageId } } : {}),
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
  const assistantEphemeralStore = pluginEphemeralStores.create(assistantManifest?.pluginId ?? "inactive");
  const assistantPersonality = new AssistantPersonalityStore(prisma, assistantEphemeralStore, config.RUNTIME_BINDING_ID,
    config.WHATSAPP_ACCOUNT_ID, () => currentBotIdentityId);
  const assistantSemanticHumour = new AssistantSemanticHumourWorker(prisma, config, config.RUNTIME_BINDING_ID,
    config.WHATSAPP_ACCOUNT_ID, () => currentBotIdentityId);
  const assistantArchiveLearner = new AssistantArchiveLearner(prisma, config.RUNTIME_BINDING_ID,
    config.WHATSAPP_ACCOUNT_ID, () => currentBotIdentityId, assistantSemanticHumour, async unitId => {
      if (!assistantManifest || !await scopeSettings.isEnabled(assistantManifest.pluginId, unitId)) return false;
      return parseAssistantConfig((await scopeSettings.resolveConfig(assistantManifest.pluginId, unitId)).config).enabled;
    });
  const assistantThreadStore = new PrismaAssistantThreadStore(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
  const assistantAmbientStore = new MemoryAssistantAmbientContextStore();
  if (conversation) await assistantThreadStore.deleteExpired().catch((error) => {
    logger.warn({ error }, 'Unable to delete expired assistant thread graph rows');
    return 0;
  });
  const assistantRunRegistry = new AssistantRunRegistry();
  const resolveAssistantQuoteThreadForRuntime = (input: {
    unitId: string;
    message: NormalizedMessage;
    actor: MessageActor;
    question: string;
  }) => resolveAssistantQuoteThread({
    ...input,
    store: assistantThreadStore
  });
  const assistantSelfActivity = createAssistantSelfActivityReader({
    archive: chatArchive,
    origins: botSendOrigins,
    undelivered: (query) => listUndeliveredAssistantMessages(prisma, config.RUNTIME_BINDING_ID, query),
    onError: (error, operation) => logger.warn({
      errorName: error instanceof Error ? error.name : 'Error',
      operation
    }, 'Assistant self-activity read failed')
  });
  const assistantReplyMedia = createAssistantReplyMediaSource({ transport, archive: chatArchive });
  const resolveAssistantAmbientConversationForRuntime = async (
    input: Parameters<MemoryAssistantAmbientContextStore['resolve']>[0]
  ) => {
    // Photos, videos, polls and other content count even without a caption (the model sees them as content, with their
    // waMsgId, so it can offer them as choices); technical and diagnostic rows, and rows with neither, do not.
    const archivedMessages = await chatArchive.listMessages({
      chatId: input.message.chatId,
      fromMe: false,
      excludeHidden: true,
      excludeCommandLike: true,
      includeCommunityRootGroups: true,
      until: new Date(input.message.timestamp.getTime() + 1),
      limit: 2 * (input.maxMessages + 1),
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
      const content = ambientContent(archivedMessageContent(message, ASSISTANT_AMBIENT_CONTENT_MAX_CHARACTERS));
      if (!message.bodyText.trim() && !content.content) {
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
        text: message.bodyText,
        ...content
      }];
    });
    const ownMessages = await assistantSelfActivity.ownMessages({
      chatId: input.message.chatId,
      limit: Math.min(ASSISTANT_AMBIENT_OWN_MESSAGES_MAX, input.maxMessages),
      textOnly: true,
      until: new Date(input.message.timestamp.getTime() + 1),
      // Ambient context is only resolved where the scope already shares member messages.
      causes: { includeMemberText: true }
    }).catch((error) => {
      logger.warn({ error, chatId: input.message.chatId }, 'Unable to load the bot’s own recent messages');
      return [];
    });
    return assistantAmbientStore.resolve({
      ...input,
      supplementalRecords,
      ownRecords: ownMessages.map((message) => ({
        chatId: message.chatId,
        waMsgId: message.waMsgId,
        authorWid: '',
        senderWid: '',
        fromMe: true,
        timestamp: message.timestamp.toISOString(),
        type: message.type,
        text: message.text,
        ...(message.origin ? { origin: { kind: message.origin.kind, ...(message.origin.pluginId ? { pluginId: message.origin.pluginId } : {}) } } : {}),
        ...(message.cause ? { cause: message.cause } : {})
      }))
    });
  };
  const rememberAssistantQuoteThreadMessageForRuntime = async (input: {
    unitId: string;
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
  let reading=false;
  const readTimer=setInterval(()=>{
    if (reading || (stagingWorker && !pluginRuntimeMarkedActive)) return;
    reading=true;
    void drainRead(prisma,config.RUNTIME_BINDING_ID,()=>runtimeConfig.cachedGroupControlGovernorPolicy(),async chatId=>{
      const result=await operateOperatorChat(transport,chatId,{kind:'read'});
      if(objectValue(result).completed!==true) throw Error('Read was not confirmed');
    }).catch(error=>logger.warn({error},'Group read failed')).finally(()=>{reading=false;});
  },500);
  readTimer.unref();
  const servingProfiles = new UnitResolver(prisma, config.RUNTIME_BINDING_ID);
  const servingProfile = async (message: NormalizedMessage, identityId: string) => {
    if (message.context === 'group') return servingProfiles.profileForChat(message.chatId);
    const contexts = await privateContexts.contextsFor(identityId);
    const selected = contexts.length === 1 ? contexts[0] : await privateContexts.rememberedChoice(identityId, undefined, contexts);
    return selected?.botProfileId;
  };
  const membershipSource = {
    groups: (unitId: string) => pluginScopeResolver.resolveGroupsForEffectiveScope(unitId),
    snapshot: async (groupWid: string) => {
      if (!transport.getGroupParticipantSnapshot) throw new Error('Authoritative WhatsApp membership is unavailable');
      return transport.getGroupParticipantSnapshot(groupWid, { requiredProviderId: 'whatsmeow', signal: AbortSignal.timeout(20_000) });
    },
    onGroupAbsent: (groupWid: string) => groupManager.markLeftFromAuthoritativeAbsence(groupWid).then(() => undefined),
  };
  const freshParticipants = createFreshScopeParticipantReader(membershipSource);
  const freshScopeMembers = createFreshScopeMembershipReader({
    ...membershipSource, identity: wid => identityAddresses.resolveStableIdentity(wid),
  });
  const knownAccounts = new KnownAccountService(prisma, undefined, undefined, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
  const privateManagedTargetResolver = new PrivateManagedTargetResolver(
    prisma,
    identityAccess,
    pluginScopeResolver,
    config.RUNTIME_BINDING_ID
  );
  const commandDiscovery = new AssistantCommandDiscovery(async (actorId, privateChat) =>
    `${router.commandInventoryGeneration()}:${await commandDiscoveryRevision(prisma, {
      accountId: config.WHATSAPP_ACCOUNT_ID, bindingId: config.RUNTIME_BINDING_ID, actorId, privateChat
    })}`);
  const assistantIntegrationEnabled = async (pluginId: string, unitId: string): Promise<boolean> => {
    if (!assistantManifest) return false;
    const features = loadedPluginManifests.find(manifest => manifest.pluginId === pluginId)?.integrations
      ?.flatMap(row => row.feature?.provider === assistantManifest.pluginId
        && row.feature.consumer === pluginId && row.feature.settingsOwner === pluginId ? [row.feature] : []);
    if (!features?.length) return true;
    if (!await scopeSettings.isEnabled(assistantManifest.pluginId, unitId)) return false;
    const { config: settings } = await scopeSettings.resolveConfig(pluginId, unitId);
    const prefix = `plugin.${pluginId}.`;
    return features.some(feature => feature.controlIds.some(id => id.startsWith(prefix)
      && (settings[id.slice(prefix.length)] ?? feature.defaultEnabled) === true));
  };
  const assistantCatalog = {
    assistantIntegrationEnabled,
    commandDiscovery,
    listManifests: () => loadedPluginManifests,
    enabledFor: (pluginId: string, unitId: string) => scopeSettings.isEnabled(pluginId, unitId),
    configFor: async (pluginId: string, unitId: string, actorIdentityId?: string | undefined) =>
      (await scopeSettings.resolveConfig(pluginId, unitId, actorIdentityId)).config
  };
  // Core API 0.3.25: the member guide a plugin may send to newcomers, from the same help data as /help.
  const newcomerGuideFor = createNewcomerGuideFor({
    enabledFor: (pluginId, unitId) => scopeSettings.isEnabled(pluginId, unitId),
    listEnabledUnits: (pluginId) => scopeSettings.listEnabledUnits(pluginId),
    commands: () => router.listCommands(),
    translatorForIdentity: (identityId, unitId) => i18n.translatorForIdentity(identityId, unitId),
    catalog: assistantCatalog,
    explainPermission: (permissionInput) => pluginPolicy.explainIdentity(permissionInput)
  });
  const buildScopedAssistantHelpSnapshot = async (input: {
    message: NormalizedMessage;
    actor: MessageActor;
    unitId: string;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    surface: AssistantChatSurface;
  }) => {
    const actorAddress = requireStableIdentityAddress(input.actor);
    const actorIdentityId = actorAddress.identityId;
    const classification = await knownAccounts.classifyIdentity({
      identityId: actorIdentityId,
      transport,
      unitId: input.unitId,
      ...(input.groupId ? { groupId: input.groupId } : {})
    });
    if (!classification.known) {
      return undefined;
    }
    const locale = await i18n.resolveLocale({
      message: input.message,
      actor: input.actor,
      unitId: input.unitId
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
      t: i18n.translator(locale.locale, locale.languagePackSubjects),
      availability: {
        surface: input.surface,
        knownType: classification.type,
        accessPlanes: classification.accessPlanes,
        principals,
        actorIdentityId,
        unitId: input.unitId,
        ...(input.groupId ? { groupId: input.groupId } : {}),
        ...(input.groupWid ? { groupWid: input.groupWid } : {}),
        ...(botCapabilities ? { botCapabilities } : {}),
        catalog: assistantCatalog,
        explainPermission: (permissionInput) => pluginPolicy.explainIdentity(permissionInput),
        hasCurrentManagedGroupMembership: (membershipInput) =>
          identityAccess.hasCurrentManagedGroupMembershipForIdentity({
            identityId: membershipInput.actorIdentityId,
            ...(membershipInput.unitId ? { unitId: membershipInput.unitId } : {}),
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
    // Crew-shared plugins keep their databases in the crew's folder once the crew's data moved there.
    const account = { rootDir: config.PLUGIN_DATABASE_DIR, owner: config.WHATSAPP_ACCOUNT_ID };
    const create = (home: typeof account) => createPluginDatabaseRegistry({
        rootDir: home.rootDir,
        whatsAppAccountId: home.owner,
        pluginId: plugin.manifest.pluginId,
        declarations: plugin.manifest.databases ?? [],
        logger
      });
    const registry = plugin.crewSharedData && crewDataHome ? scopedRegistry(crewDataHome, account, create) : create(account);
    pluginDatabaseRegistries.add(registry);
    pluginDatabaseRegistryById.set(plugin.manifest.pluginId, registry);
    return registry;
  };
  pluginManager.setGroupTimezoneResolver(createPluginGroupTimezoneResolver({
    plugins: loadedPlugins,
    isEnabled: (pluginId, unitId) => scopeSettings.isEnabled(pluginId, unitId),
    databasesFor: databaseRegistryFor
  }));
  type ArchiveSettings = Pick<typeof scopeSettings, 'isEnabled' | 'resolveConfig'>;
  const archiveServiceContext = new AsyncLocalStorage<{ pluginId: string; unitId: string; settings: ArchiveSettings }>();
  const serviceSettings = (pluginId: string, unitId: string): ArchiveSettings => {
    const context = archiveServiceContext.getStore();
    return context?.pluginId === pluginId && context.unitId === unitId ? context.settings : scopeSettings;
  };
  const pluginServiceRegistry = new PluginServiceRegistry({
    conversationPluginId: assistantManifest?.pluginId,
    // Registries ask whether a plugin is on in the unit a call names: the profile this bot uses there.
    pluginManager: { profileFor: (unitId, chatId) => scopeSettings.profileFor(unitId, chatId), isEnabled: (pluginId, unitId) => serviceSettings(pluginId, unitId).isEnabled(pluginId, unitId) },
    identityAddresses,
    audit: new PrismaAuditLogger(prisma),
    logger,
    explainPermission: explainPluginPermission,
    async setMemberBoolean(pluginId, unitId, identityId, setting, value) {
      const result = await pluginManager.configureIdentity(pluginId, unitId, identityId, { [setting]: value }, identityId);
      if (result.kind !== 'updated') throw new Error('Member preference could not be saved.');
    }
  });
  const loadedPluginIds = new Set(loadedPlugins.map((plugin) => plugin.manifest.pluginId));
  const pluginExternalActionRegistry = new PluginExternalActionRegistry({
    // Registries ask whether a plugin is on in the unit a call names: the profile this bot uses there.
    pluginManager: scopeSettings,
    isPluginLoaded: (pluginId) => loadedPluginIds.has(pluginId),
    audit: new PrismaAuditLogger(prisma),
    logger
  });
  // Neutral host: who owns registration and who decides archive access (archiveAccessResolution.ts).
  const loadedManifests = loadedPlugins.map((plugin) => plugin.manifest);
  const memberReader = (binding: string, settings: ArchiveSettings) => archiveMemberReader(prisma, binding, loadedManifests,
    (id, unit) => settings.isEnabled(id, unit),
    (pluginId, serviceId, unitId, groups) => archiveServiceContext.run({ pluginId, unitId, settings }, () =>
      pluginServiceRegistry.forPlugin(pluginId).call<{chatIds: string[]}>({ serviceId, unitId, method: 'readableGroups', input: { groups } })));
  // Which former chats of a community are its retired subgroups: only the plugin declaring the host contract (Community
  // Governor) says so, where it is enabled for the unit; otherwise the archive keeps them as they are (USER 12-14).
  const directoryProvider = hostContractProvider(loadedManifests, HOST_CONTRACTS.communityDirectory);
  const retiredSubgroupsProvider = hostContractProvider(loadedManifests, HOST_CONTRACTS.retiredSubgroups);
  const retiredSubgroupsReader = (settings: ArchiveSettings) => retiredSubgroupsProvider?.serviceId
    ? async (unitId: string, groups: Array<Record<string, unknown>>) => {
      const { pluginId, serviceId } = retiredSubgroupsProvider;
      if (!await settings.isEnabled(pluginId, unitId)) return [];
      const answer = await archiveServiceContext.run({ pluginId, unitId, settings }, () => pluginServiceRegistry.forPlugin(pluginId)
        .call<{ relationships: Array<{ chatId: string; formerParentId: string }> }>({ serviceId: serviceId!, unitId, method: 'retiredSubgroups', input: { groups } }));
      return Array.isArray(answer?.relationships) ? answer.relationships : [];
    } : undefined;
  const archiveAccessFor = (settings: ArchiveSettings) => resolveArchiveAccess({
    manifests: loadedManifests, loadedPluginIds, nativeSite: chatArchiveWebConfig?.mode === 'native',
    allowedUnitIds: () => chatArchiveWebConfig?.allowedUnitIds,
    isEnabled: (pluginId, unitId) => settings.isEnabled(pluginId, unitId),
    resolveConfig: (pluginId, unitId) => settings.resolveConfig(pluginId, unitId),
    callAccessService: (pluginId, serviceId, unitId, feature) => archiveServiceContext.run({ pluginId, unitId, settings }, () =>
      pluginServiceRegistry.forPlugin(pluginId).call<{ allowed: boolean; noticeTemplate?: string }>({
        serviceId, method: 'resolve', unitId, input: { feature }
      }))
  });
  const { managerLoaded, connectionOwnerId, archiveOwnerId, archiveAccess } = archiveAccessFor(scopeSettings);
  // Crew failover: where this bot stands in its crew decides whether the crew relay sends it a role's requests.
  const crewStanding = cachedCrewStanding(prisma, config.RUNTIME_BINDING_ID);
  const deploymentIntegrations = await createDeploymentIntegrations(deploymentPreparation, {
    config, loadedEnv, prisma, identityAddresses, transport, runtimeTransport, sensitiveMessages, i18n, pluginManager,
    pluginExternalActionRegistry, loadedPluginIds, connectionOwnerId, managerLoaded, crewStanding, pluginRecords: pluginRuntime.pluginRecords
  });
  // Crew failover: bots that serve a crew role restart for a plugin update one at a time, so the crew relay always
  // has one of them (crewRecycleTurn.ts).
  const crewRoleChecks: Record<string, () => Promise<boolean>> = {};
  for (const integration of deploymentIntegrations) Object.assign(crewRoleChecks, integration.crewRoles ?? {});
  // An operator can take this bot out of a crew role by hand (Bot crews page): the relay then sends it nothing.
  const crewRoleDrain = cachedCrewRoleDrain(prisma, config.RUNTIME_BINDING_ID);
  const createMemberArchive = (web: NonNullable<typeof chatArchiveWebConfig>, accountId: string,
    bindingId: string, settings: ArchiveSettings) => {
    const { archiveAccess: access } = archiveAccessFor(settings);
    return new ChatArchiveWebService({
      db: prisma, archive: chatArchive, exporter: chatArchiveExporter, whatsAppAccountId: accountId, runtimeBindingId: bindingId,
      issuer: web.issuer, allowedUnitIds: web.allowedUnitIds, scopePluginId: archiveOwnerId,
      memberReader: memberReader(bindingId, settings),
      retiredSubgroups: retiredSubgroupsReader(settings),
      communityDirectory: directoryProvider?.serviceId ? async (unitId, rootId, chatIds) => {
        const { pluginId, serviceId } = directoryProvider;
        if (!await settings.isEnabled(pluginId, unitId)) return { sections: [] };
        return archiveServiceContext.run({ pluginId, unitId, settings }, () => pluginServiceRegistry.forPlugin(pluginId)
          .call({ serviceId: serviceId!, unitId, method: 'communityDirectory', input: { rootId, chatIds } }));
      } : undefined,
      externalAccess: async unitId => (await access(unitId, 'externalAccess')).allowed,
      installationId: web.mode === 'native' ? NATIVE_ARCHIVE_INSTALLATION_ID : config.WORKSPACE_CONNECTOR_INSTALLATION_ID,
      liveUnitIds: true,
      confinements: hostChatReadConfinements(prisma, accountId, bindingId),
      allowLegacyV1: process.env.TOPOMARE_CHATARCHIVE_ALLOW_LEGACY_READS === 'true'
    });
  };
  const memberArchive = chatArchiveWebConfig
    ? createMemberArchive(chatArchiveWebConfig, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID, scopeSettings) : undefined;
  const externalArchiveConfig = chatArchiveWebConfig?.mode === 'native' ? undefined : chatArchiveWebConfig;
  // The archive services this bot reads with, built once each: per (unit account, acting binding). The acting binding
  // is the bot whose Bot Profiles, member records and chats decide access: this bot, or its employer when standby.
  // All bots share the database and the media volume.
  const accountArchives = new Map<string, ChatArchiveWebService>();
  const bindingArchiveSettings = (accountId: string, bindingId: string): ArchiveSettings => {
    if (accountId === config.WHATSAPP_ACCOUNT_ID && bindingId === config.RUNTIME_BINDING_ID) return scopeSettings;
    // The member reader runs with that binding's scope settings, membership evidence and moderation restrictions.
    // Delivery still runs locally.
    const units = new UnitResolver(prisma, bindingId);
    const profiles = pluginManager.readViewForAccount(accountId, bindingId);
    return {
      async isEnabled(pluginId, unitId) {
        const profile = await units.profileForUnit(unitId);
        return profile !== null && await profiles.isEnabled(pluginId, profile);
      },
      async resolveConfig(pluginId, unitId, actorIdentityId) {
        const profile = await units.profileForUnit(unitId);
        return profile ? profiles.resolveConfig(pluginId, profile, actorIdentityId) : { config: {}, sources: [] };
      }
    };
  };
  const accountArchive = (web: NonNullable<typeof chatArchiveWebConfig>, unitAccountId: string,
    acting: { accountId: string; bindingId: string }) => {
    if (unitAccountId === config.WHATSAPP_ACCOUNT_ID && acting.bindingId === config.RUNTIME_BINDING_ID && memberArchive) return memberArchive;
    const key = `${unitAccountId}\u0000${acting.bindingId}`;
    const cached = accountArchives.get(key);
    if (cached) return cached;
    const service = createMemberArchive(web, unitAccountId, acting.bindingId, bindingArchiveSettings(acting.accountId, acting.bindingId));
    service.setArchivedStickerHost(archivedStickerSend);
    accountArchives.set(key, service);
    return service;
  };
  /** The served units per account (refreshed with the served list below). */
  const servedUnitAccounts = new Map<string, string[]>();
  // USER 12-14 ("Archive serves GIZ's units too"): a unit of another account in this deployment is read with the same
  // acting bot, filtered to that account's units; the catalog lists the units of every account.
  const routedArchive = (web: NonNullable<typeof chatArchiveWebConfig>, acting: { accountId: string; bindingId: string }) =>
    routedChatArchiveReader({
      primary: accountArchive(web, acting.accountId, acting),
      peers: async () => [...servedUnitAccounts].filter(([accountId]) => accountId !== acting.accountId)
        .map(([accountId, unitIds]) => ({ accountId, unitIds, reader: accountArchive(web, accountId, acting) }))
    });
  const crewArchiveService = async () => {
    if (!externalArchiveConfig || !archiveOwnerId || !config.WORKSPACE_CONNECTOR_INSTALLATION_ID
      || (await crewRoleDrain()).includes(CHAT_ARCHIVE_CREW_ROLE)) return undefined;
    const standing = await crewStanding();
    if (standing.kind === 'worker' || standing.kind === 'ambiguous') return undefined;
    if (standing.kind !== 'standby') {
      return memberArchive ? routedArchive(externalArchiveConfig, { accountId: config.WHATSAPP_ACCOUNT_ID, bindingId: config.RUNTIME_BINDING_ID }) : undefined;
    }
    const [employer] = await crewServedAccounts(prisma, standing);
    if (!employer) return undefined;
    return routedArchive(externalArchiveConfig, { accountId: employer.whatsAppAccountId, bindingId: employer.bindingId });
  };
  if (externalArchiveConfig) {
    crewRoleChecks[CHAT_ARCHIVE_CREW_ROLE] = async () => Boolean(await crewArchiveService());
  }
  const crewRoleReadiness = new CrewRoleReadinessPublisher({
    ...(workerChannel ? { consumerKey: activePluginRuntime.snapshot().consumerKey } : {}),
    db: prisma, bindingId: config.RUNTIME_BINDING_ID, processInstanceId: activePluginRuntime.snapshot().processInstanceId,
    roles: crewRoleChecks, standing: crewStanding, drained: crewRoleDrain
  });
  const crewRecycleTurn = new CrewRecycleTurn({ db: prisma, bindingId: config.RUNTIME_BINDING_ID, roles: Object.keys(crewRoleChecks) });
  const chatArchiveWeb = chatArchiveWebConfig && memberArchive ? {
    service: memberArchive,
    allowLegacyV1: process.env.TOPOMARE_CHATARCHIVE_ALLOW_LEGACY_READS === 'true',
    ...(externalArchiveConfig ? { crewService: crewArchiveService } : {}),
    // The external site calls with a machine token. WABP's own site uses the internal bot token.
    verifier: chatArchiveWebConfig.mode === 'native'
      ? internalTokenVerifier(config.BOT_INTERNAL_ADMIN_TOKEN)
      : createChatArchiveWebTokenVerifier({ issuer: chatArchiveWebConfig.issuer,
        audience: CHAT_ARCHIVE_WEB_AUDIENCE, clientId: chatArchiveWebConfig.clientId })
  } : undefined;
  const authorizedStickerMedia = new AsyncLocalStorage<AuthorizedArchivedStickerMedia>();
  const archivedStickerSend: ArchivedStickerHost = {
    withAuthorizedMedia: (media, decide) => authorizedStickerMedia.run(media, decide),
    async coveredGroup(unitId, archiveChatId) {
      const group = (await pluginScopeResolver.resolveGroupScopes(archiveChatId)).find((scope) => scope.unitId === unitId);
      return group ? { groupId: group.groupId, groupWid: group.groupWid, managementMode: group.managementMode } : undefined;
    },
    currentMembers: (unitId) => recordedUnitMemberIds(prisma, config.RUNTIME_BINDING_ID, unitId),
    async deliveryChatId(identityId) {
      try { return (await identityAddresses.resolveStableIdentityById(identityId)).deliveryChatId; }
      catch { return undefined; }
    },
    async plugin(input) {
      try {
        if (!await scopeSettings.isEnabled('official.sticker-thief', input.unitId)) return { result: 'refused', reason: 'disabled' };
        const output = await pluginExternalActionRegistry.execute('official.sticker-thief.sendArchivedSticker', input);
        const parsed = z.object({ result: z.enum(['offered', 'sent', 'already-sent', 'refused']), reason: z.string().optional() }).safeParse(output);
        return parsed.success ? { result: parsed.data.result, ...(parsed.data.reason ? { reason: parsed.data.reason } : {}) } : { result: 'refused', reason: 'invalid-plugin-result' };
      } catch { return { result: 'refused', reason: 'unavailable' }; }
    },
    async pluginPack(input) {
      try {
        if (!await scopeSettings.isEnabled('official.sticker-thief', input.unitId)) return { result: 'refused', reason: 'disabled' };
        const output = await pluginExternalActionRegistry.execute('official.sticker-thief.sendArchivedStickerPack', input);
        const parsed = z.object({ result: z.enum(['offered', 'sent', 'already-sent', 'refused']), reason: z.string().optional() }).safeParse(output);
        return parsed.success ? { result: parsed.data.result, ...(parsed.data.reason ? { reason: parsed.data.reason } : {}) } : { result: 'refused', reason: 'invalid-plugin-result' };
      } catch { return { result: 'refused', reason: 'unavailable' }; }
    }
  };
  chatArchiveWeb?.service.setArchivedStickerHost(archivedStickerSend);
  if (chatArchiveWebConfig) {
    const served = externalArchiveConfig ? await crewServedAccounts(prisma, await crewStanding()) : [];
    const scopeAccounts = [config.WHATSAPP_ACCOUNT_ID, ...served.map(account => account.whatsAppAccountId)];
    const scopes = await prisma.unit.findMany({ where: { id: { in: chatArchiveWebConfig.allowedUnitIds },
      whatsAppAccountId: { in: scopeAccounts }, kind: { not: 'BOT' } }, select: { id: true } });
    if (scopes.length !== chatArchiveWebConfig.allowedUnitIds.length) throw new Error('Chat Archive contains an unavailable account scope.');
    if (externalArchiveConfig) {
      // The deployment's units stay served; the console setting adds units of the accounts this bot serves, refreshed in
      // place (the archive services read the list by reference). A unit that isn't available is skipped, never fatal.
      const deploymentUnitIds = [...chatArchiveWebConfig.allowedUnitIds];
      const refreshServedArchiveScopes = async () => {
        const extra = (await runtimeConfig.chatArchiveServedUnitIds()).filter(id => !deploymentUnitIds.includes(id));
        // Units of any account of this deployment (one binding per account); each is read with its own account's archive.
        const bindings = new Map((await prisma.runtimeBinding.findMany({ select: { id: true, whatsAppAccountId: true } }))
          .map(binding => [binding.whatsAppAccountId, binding.id] as const));
        const units = await prisma.unit.findMany({ where: { id: { in: [...deploymentUnitIds, ...extra] },
          whatsAppAccountId: { in: [...bindings.keys()] }, kind: { not: 'BOT' } }, select: { id: true, whatsAppAccountId: true }, orderBy: { id: 'asc' } });
        const available = units.filter(unit => extra.includes(unit.id)).map(unit => unit.id);
        if (available.length < extra.length) logger.warn({ skipped: extra.filter(id => !available.includes(id)) }, 'Archive site skips units of no account in this deployment');
        chatArchiveWebConfig.allowedUnitIds.splice(0, chatArchiveWebConfig.allowedUnitIds.length, ...deploymentUnitIds, ...available);
        servedUnitAccounts.clear();
        for (const unit of units) {
          if (!unit.whatsAppAccountId) continue;
          servedUnitAccounts.set(unit.whatsAppAccountId, [...servedUnitAccounts.get(unit.whatsAppAccountId) ?? [], unit.id]);
        }
      };
      await refreshServedArchiveScopes().catch((error) => logger.warn({ error }, 'Archive served-unit refresh failed'));
      setInterval(() => { void refreshServedArchiveScopes().catch((error) => logger.warn({ error }, 'Archive served-unit refresh failed')); }, 5 * 60_000).unref();
    }
    const backfill = await backfillChatArchiveScopeHistory({ db: prisma, whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID, runtimeBindingId: config.RUNTIME_BINDING_ID });
    logger.info(backfill, 'Chat archive scope history backfill completed');
  }
  const chatArchiveNotice = chatArchiveWebConfig ? new ChatArchiveNoticeService({
    runtimeBindingId: config.RUNTIME_BINDING_ID, archiveUrl: chatArchiveWebConfig.publicUrl, runtimeConfig, outbox,
    translatorFor: (id, scope) => i18n.translatorForIdentity(id, scope),
    noticePolicy: async (unitId, actorId) => {
      if (unitId) return archiveAccess(unitId, 'websiteNotices');
      for (const id of chatArchiveWebConfig.allowedUnitIds) {
        const policy = await archiveAccess(id, 'websiteNotices');
        if (policy.allowed && (await recordedUnitMemberIds(prisma, config.RUNTIME_BINDING_ID, id)).includes(actorId)) return policy;
      }
      return { allowed: false };
    },
    resolveScopeName: unitId => chatArchiveScopeName(prisma, config.WHATSAPP_ACCOUNT_ID, unitId)
  }) : undefined;
  const assistantPlatformContext = async () => {
    const [
      jobCounts,
      outboxJobCounts,
      outboxCounts,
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
      prisma.waMessageSearchDocument.count({ where: { runtimeBindingId: config.RUNTIME_BINDING_ID, redactedAt: null } }),
      prisma.botProfile.count({ where: { whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID } }),
      prisma.groupRegistry.count({ where: { runtimeBindingId: config.RUNTIME_BINDING_ID } }),
      prisma.pluginInstance.count({ where: { enabled: true, botProfile: { whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID } } })
    ]);
    const outboxSummary = outboxCounts
      .map((row) => `${row.status.toLowerCase()}=${row._count._all}`)
      .join(' ') || 'none';
    return {
      summaries: [
        `generalQueue waiting=${Number(jobCounts.waiting ?? 0)} active=${Number(jobCounts.active ?? 0)} delayed=${Number(jobCounts.delayed ?? 0)} failed=${Number(jobCounts.failed ?? 0)} completed=${Number(jobCounts.completed ?? 0)} paused=${Number(jobCounts.paused ?? 0)}`,
        `outboxQueue waiting=${Number(outboxJobCounts.waiting ?? 0)} active=${Number(outboxJobCounts.active ?? 0)} delayed=${Number(outboxJobCounts.delayed ?? 0)} failed=${Number(outboxJobCounts.failed ?? 0)} completed=${Number(outboxJobCounts.completed ?? 0)} paused=${Number(outboxJobCounts.paused ?? 0)}`,
        `outbox ${outboxSummary}`,
        `chatArchive documents=${archivedMessages}`,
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
          ...(session.unitId ? { unitId: session.unitId } : {})
        });
        return i18n.translator(locale.locale, locale.languagePackSubjects);
      }
      return i18n.translatorForIdentity(session.identityId, session.unitId);
    },
    identityAddresses
  );
  const continuations = new PrivateFlowContinuations(prisma, config.RUNTIME_BINDING_ID, {
    blocked: (unit, id, deadline) => assistance.privateDuty(unit, id, 'Private prompt', deadline).catch(assistanceWarning),
    outlook: interactiveOutlook, wake: wakeOutboxOf,
    portable: async session => Boolean(session.ownerPluginId && session.unitId
      && await scopeSettings.isEnabled(session.ownerPluginId, session.unitId) && await flowEngine.portablePrivatePrompt(session)),
    resume: id => flowEngine.ensureSessionStepPromptDelivered(id),
    invitation: async (identity, scope, source, target, token) => (await i18n.translatorForIdentity(identity, scope))('core.flow.continuationOffer', { source, target, token })
  });
  flowEngine.usePrivateContinuationAccess((id, chat, identity) => continuations.mayUseResumed(id, chat, identity));
  flowEngine.useNativeControlPolicy(() => runtimeConfig.cachedNativeControlPolicy());
  // Announced events whose card lags the plugin's latest details are published again after a restart and hourly.
  const sweepEventAnnouncements = () => void flowEngine.sweepEventAnnouncements()
    .catch((error) => logger.warn({ error: describeRuntimeError(error) }, 'Event announcement sweep failed'));
  setTimeout(sweepEventAnnouncements, 2 * 60_000).unref();
  setInterval(sweepEventAnnouncements, 60 * 60_000).unref();
  flowEngine.flowMediaStores = pluginMediaStore;
  flowEngine.configureWorkflowActions({
    native: new NativeWorkflowActions({ db: prisma, transport, identities: identityAddresses,
      translatorFor: (actor, scope) => i18n.translatorForIdentity(actor, scope),
      configFor: async (id, scope) => (await scopeSettings.resolveConfig(id, scope)).config }),
    manifests: () => loadedPluginManifests,
    enabled: (pluginId, unitId) => scopeSettings.isEnabled(pluginId, unitId),
    assistantIntegrationEnabled,
    services: pluginServiceRegistry,
    authorize: workflowAuthorizer({ explainPermission: explainPluginPermission, capabilitiesFor: (groupWid) => transport.getGroupCapabilities(groupWid) })
  });
  flowEngine.assistantContinuationQueue = assistantContinuationQueue;
  flowEngine.assistantTargetGroups = async (principal) => {
    // The groups behind the private target this task was started for.
    const targets = await resolveManagedPrivateAssistantTargetsForIdentity(principal.actorIdentityId);
    const target = targets.find((candidate) => candidate.unitId === principal.unitId
      && (candidate.memberGroups ?? []).some((group) => group.groupWid === principal.groupWid));
    return (target?.memberGroups ?? []).map((group) => ({ ...group }));
  };
  const executeAssistantToolPluginActions = async (input: {
        tool: AssistantTool;
        actorIdentityId: string;
        unitId: string;
        groupId?: string | undefined;
        groupWid?: string | undefined;
        managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
        sourceMessage?: NormalizedMessage | undefined;
        actions: PluginAction[];
        signal?: AbortSignal | undefined;
      }) => {
        if (!assistantManifest) throw new Error('No conversation provider installed.');
        const ownerPluginId = input.tool.descriptor.pluginId ?? assistantManifest.pluginId;
        const manifest = loadedPluginManifests.find((candidate) => candidate.pluginId === ownerPluginId);
        if (!manifest) {
          throw new Error(`No manifest available for assistant tool plugin ${ownerPluginId}.`);
        }
        await pluginActionExecutor.executeMany({
          pluginId: ownerPluginId,
          manifest,
          unitId: input.unitId,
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
  const delegatedCommandInput = (input: PluginCommandExecutionInput) => {
    const mentions = input.message.mentions.filter(mention => input.body.split(/\s+/u).includes(mention.token));
    const command = parseCommand(input.body, mentions.map(mention => mention.wid));
    if (!command || !input.actor) return undefined;
    const message: NormalizedMessage = {
      ...input.message,
      id: isAttachmentMessage(input.message) ? input.message.id
        : input.operationId ?? `${input.message.id}:assistant-command:${command.namespace}:${command.subcommand ?? '*'}`,
      body: input.body,
      mentions: mentionsFromWids(command.mentions, input.body)
    };
    return {
      message, command, transport, actor: input.actor,
      unitId: input.unitId, signal: input.signal,
      privateManagedTargetId: input.privateTargetId,
      delegated: { sourceMessageId: input.message.id, approvedBinding: input.approvedBinding }
    };
  };
  const preflightCommand: PluginCommandPreflight = async (input, options) => {
    const invocation = delegatedCommandInput(input);
    return invocation ? router.preflight(invocation, invocation.delegated, options) : { status: 'unhandled' };
  };
  const executeCommand = async (input: PluginCommandExecutionInput): Promise<PluginCommandExecutionResult> => {
    const invocation = delegatedCommandInput(input);
    if (!invocation) throw new Error('Invalid delegated command or missing requester');
    const result = await executeParsedCommand({
      ...invocation,
      commandRouter: router,
      outbox,
      queue,
      pluginActionExecutor,
      pluginManifests: loadedPluginManifests,
      dispatchResponse: input.dispatchResponse
    });
    const selection = result.privateManagedTargetSelection;
    const handingOff = selection && input.approvedBinding && input.dispatchResponse !== false
      && !assistantFlowExecution.getStore() && Boolean(input.actor);
    if (handingOff) {
      const locale = await i18n.resolveLocale({ message: input.message, actor: input.actor, unitId: input.unitId });
      await privateManagedTargetFlow.start({
        message: input.message,
        command: invocation.command,
        actor: input.actor!,
        selection,
        t: i18n.translator(locale.locale, locale.languagePackSubjects)
      });
    }
    const responseText = commandResponseText(result.response);
    return {
      commandBody: input.body,
      commandConversation: result.commandConversation,
      handled: result.handled,
      outcome: result.outcome,
      selection: handingOff ? undefined : selection,
      metadata: result.metadata,
      ...(result.unitId ? { unitId: result.unitId } : {}),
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
        unitId: input.unitId,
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
  // Bot Profiles v2: the one-time "which one?" question when several of a person's private contexts could answer.
  const privateContextFlow = new PrivateContextFlow(
    flowEngine,
    privateContexts,
    async (input) => { await pluginEventDispatcher?.dispatchPrivateContextAnswer(input); },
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
          t: i18n.translator(locale.locale, locale.languagePackSubjects)
        });
      }
    },
    config.RUNTIME_BINDING_ID,
    (identityId) => identityAddresses.resolveStableIdentityById(identityId)
  );
  const assistantTools: AssistantTool[] = [];
  router.onAccepted((input) => helpNavigationPrompt.acceptCommand(input));
  // Someone who invokes a command may be answered privately for a while without counting as a first contact.
  router.onAccepted(async (input) => { await markPrivateMessageRequester(input.actor.identityAddress.deliveryChatId); });
  // 12-14: plugins' durable functions (pluginRuns.ts) come with the host's polls into every plugin context.
  const hostPollsFor = (plugin: (typeof loadedPlugins)[number]) => ({
    durable: pluginDurable(plugin.manifest.pluginId, config.RUNTIME_BINDING_ID), ...hostPollCapabilitiesFor(plugin)
  });
  const hostPollCapabilitiesFor = (plugin: (typeof loadedPlugins)[number]) => createHostPollCapabilities({
    pluginId: plugin.manifest.pluginId, manifest: plugin.manifest,
    platform: { transport }, audit: new PrismaAuditLogger(prisma),
    logger: logger.child({ pluginId: plugin.manifest.pluginId }),
    ephemeralStore: pluginEphemeralStores.create(plugin.manifest.pluginId),
    enabledFor: (unitId) => scopeSettings.isEnabled(plugin.manifest.pluginId, unitId),
    coveredGroupsForUnit: (unitId) => pluginScopeResolver.resolveGroupsForEffectiveScope(unitId),
    resolveStableIdentityById: (identityId) => identityAddresses.resolveStableIdentityById(identityId),
    resolveIdentityAddress: (wid) => identityAddresses.resolveStableIdentity(wid),
    getCurrentBotWid: () => transport.getCurrentBotWid(),
    getGroupParticipants: pluginGroupParticipants
  });
  const beginCrewContactDelivery = () => startCrewContactDelivery(prisma, config.RUNTIME_BINDING_ID, {
    accountId: config.WHATSAPP_ACCOUNT_ID, transport, actions: pluginActionExecutor, sourceEnabled: sourceContactSyncEnabled,
    resolve: wid => identityAddresses.resolveStableIdentity(wid), contactLookupAddresses: identity => identityAddresses.contactLookupAddresses(identity)
  }, id => pluginManager.getManifest(id), error => logger.warn({ error: describeRuntimeError(error) }, 'Crew contact delivery deferred'));

  let stopCrewContactDelivery = stagingWorker ? undefined : beginCrewContactDelivery();
  pluginEventDispatcher = new PluginEventDispatcher({
    conversationPlugin: conversation?.plugin,
    scopeSettings,
    crewWork,
    assignments,
    privateContexts,
    askPrivateContext: async (input) => {
      const locale = await i18n.resolveLocale({ message: input.message, actor: input.actor });
      await privateContextFlow.ask({ ...input, t: i18n.translator(locale.locale, locale.languagePackSubjects) });
    },
    arrivalRequests,
    privateDeliveryStatusFor: (pluginId) => createPrivateDeliveryStatus({ db: prisma, runtimeBindingId: config.RUNTIME_BINDING_ID,
      sharedBindingIds: pluginRuntime.plugins.find(p => p.manifest.pluginId === pluginId)?.crewSharedData ? scope => crewDataHome?.resolve(scope)?.bindingIds : undefined, pluginId,
      enabledFor: (unitId) => scopeSettings.isEnabled(pluginId, unitId) }),
    privateDeliveryEstimateFor: (pluginId) => createPrivateDeliveryEstimate({ db: prisma, store: privateMessageSafetyStore,
      runtimeBindingId: config.RUNTIME_BINDING_ID, members: () => crewPrivateDelivery.membersForEstimate(),
      enabledFor: (unitId) => scopeSettings.isEnabled(pluginId, unitId) }),
    commandDiscovery,
    messageAttachmentStore: new MessageAttachmentStore(prisma, config.WHATSAPP_ACCOUNT_ID),
    hostPollsFor,
    crewCollectionFor: plugin => pluginCrewCollection(prisma, config.RUNTIME_BINDING_ID, plugin.manifest.pluginId,
      unitId => scopeSettings.isEnabled(plugin.manifest.pluginId, unitId)),
    contactCapabilitiesFor: plugin => createPluginContactCapabilities({
      db: prisma, crewDb: prisma, bindingId: config.RUNTIME_BINDING_ID, accountId: config.WHATSAPP_ACCOUNT_ID, manifest: plugin.manifest,
      sourceEnabled: sourceContactSyncEnabled,
      scopes: pluginScopeResolver, transport, actions: pluginActionExecutor,
      enabledFor: unitId => scopeSettings.isEnabled(plugin.manifest.pluginId, unitId),
      resolve: wid => identityAddresses.resolveStableIdentity(wid),
      contactLookupAddresses: identity => identityAddresses.contactLookupAddresses(identity)
    }),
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
    preflightCommand,
    commandInventory: () => router.listCommands(),
    assistantHelpSnapshotFor: buildScopedAssistantHelpSnapshot,
    assistantPlatformContext,
    assistantTools,
    assistantRunRegistry,
    resolveAssistantQuoteThread: resolveAssistantQuoteThreadForRuntime,
    resolveAssistantAmbientConversation: resolveAssistantAmbientConversationForRuntime,
    assistantSelfActivity,
    assistantReplyMedia,
    assistantPersonality,
    rememberAssistantQuoteThreadMessage: rememberAssistantQuoteThreadMessageForRuntime,
    sendAssistantStatusText: async (status) => {
      await transport.sendText(status.chatId, status.text, {
        ...(status.quotePolicy ? { quotePolicy: status.quotePolicy } : {}),
        ...(status.quotedMessageId ? { quotedMessageId: status.quotedMessageId } : {}),
        ...(status.mentionedWids?.length ? { mentionedWids: status.mentionedWids } : {}),
        ...(status.inlineMentions ? { inlineMentions: true } : {}),
        ...(status.mentionAll ? { mentionAll: true } : {}),
        ...(status.groupMentions?.length ? { groupMentions: status.groupMentions } : {})
      });
    },
    sendText: (chatId, text, options) => transport.sendText(chatId, text, options),
    sendMedia: (chatId, file, options) => transport.sendMedia(chatId, file, options),
    pinMessage: (messageId, durationSeconds) => transport.pinMessage(messageId, durationSeconds),
    unpinMessage: (messageId) => transport.unpinMessage(messageId),
    editMessage: async (messageId, text, options) => {
      if (!transport.editMessage) throw new Error('Message editing is unavailable.');
      await transport.editMessage(messageId, text, options);
    },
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
    getGroupParticipants: pluginGroupParticipants,
    getGroupMembershipRequests: (groupWid) => {
      if (!transport.getGroupMembershipRequests) {
        throw new Error('Join requests are unavailable.');
      }
      return transport.getGroupMembershipRequests(groupWid);
    },
    getUserProfileNames: (wids) => transport.getUserProfileNames(wids),
    getIdentityProfilePicture: async (identityId) => {
      if (!transport.readProfilePicture) return { status: 'unavailable' };
      const address = await identityAddresses.resolveStableIdentityById(identityId, 'whatsmeow');
      return transport.readProfilePicture(address.deliveryChatId);
    },
    getAuthoritativeGroupParticipantSnapshot: (groupWid) => {
      if (!transport.getGroupParticipantSnapshot) {
        throw new Error('Authoritative whatsmeow group participant snapshots are unavailable.');
      }
      return transport.getGroupParticipantSnapshot(groupWid, { requiredProviderId: 'whatsmeow' });
    },
    getCurrentBotWid: async () => transport.getCurrentBotWid().catch(() => undefined),
    getOperatorBots: () => operatorBotsOf(prisma, identityAddresses, config.RUNTIME_BINDING_ID),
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
    coveredGroupsForUnit: (unitId) => pluginScopeResolver.resolveGroupsForEffectiveScope(unitId),
    currentMemberIdentityIdsForUnit: (unitId) =>
      freshScopeMembers(unitId),
    archivedCoveredGroup: async (unitId, groupWid) => {
      const group = (await pluginScopeResolver.resolveGroupScopes(groupWid)).find((scope) => scope.unitId === unitId);
      if (!group) return undefined;
      return {
        unitId: group.unitId,
        groupId: group.groupId,
        groupWid: group.groupWid,
        ...(group.groupDisplayName ? { groupDisplayName: group.groupDisplayName } : {}),
        managementMode: group.managementMode
      };
    },
    recordedUnitMember: (unitId, identityId) =>
      recordedUnitMember(prisma, config.RUNTIME_BINDING_ID, unitId, identityId),
    accessRestrictions,
    newcomerGuideFor,
    privateTextReceipt: pluginId => pluginTextReceipt(prisma, config.RUNTIME_BINDING_ID, pluginId),
    getGroupInviteCode: (groupWid) => transport.getGroupInviteCode(groupWid),
    exportChatArchive: async (input) => chatArchiveExporter.exportChat(input),
    exportChatArchiveSet: async (input) => chatArchiveExporter.exportChatSet(input),
    countNativeHistory: (chatId, until) => countArchivedGroupHistory(chatArchive, chatId, until),
    setFavoriteStickers: (files, favorite) => {
      if (!transport.setFavoriteStickers) {
        throw new Error('The active WhatsApp transport cannot favourite stickers.');
      }
      return transport.setFavoriteStickers(files, favorite);
    },
    listFavoriteStickerIds: async () => {
      if (!transport.listFavoriteStickers) {
        throw new Error('The active WhatsApp transport cannot list favourite stickers.');
      }
      const ids: string[] = [];
      // The daemon pages 30 at a time; the page cap only stops a provider that never says it is done.
      for (let offset = 0, page = 0; page < 200; page += 1) {
        const result = await transport.listFavoriteStickers(offset);
        ids.push(...result.items.map((item) => item.id));
        if (!result.hasMore || result.nextOffset <= offset) break;
        offset = result.nextOffset;
      }
      return ids;
    },
    archivedStickers: {
      list: (input) => chatArchive.listVisibleStickerMedia(input),
      download: async (chatId, mediaId, unitId) => {
        const authorized = authorizedStickerMedia.getStore();
        // The plugin's group check still applies. Only the exact retained file authorized by
        // the member archive can be staged from another bot's copy.
        const archive = authorized?.unitId === unitId && authorized.archiveChatId === chatId && authorized.mediaIds.has(mediaId)
          ? chatArchive.forReadBindings([authorized.archiveBindingId]) : chatArchive;
        const download = await archive.getVisibleStickerDownload(chatId, mediaId);
        return download ? {
          messageId: download.messageId,
          ...(download.media.filename ? { filename: download.media.filename } : {}),
          mimeType: download.media.mimeType ?? 'application/octet-stream',
          buffer: download.buffer
        } : null;
      }
    },
    communityGroupWidForUnit: pluginCommunityOperations.communityGroupWidForUnit,
    communityAnnouncementGroupWidForUnit: pluginCommunityOperations.communityAnnouncementGroupWidForUnit,
    resolveCommunitySuggestionTarget:
      pluginCommunityOperations.resolveCommunitySuggestionTarget,
    listCommunityGroupSuggestions: (communityJid, joinedSubgroupHintJid) =>
      transport.listCommunityGroupSuggestions(communityJid, joinedSubgroupHintJid),
    rejectCommunityGroupSuggestion: (suggestion, joinedSubgroupHintJid) =>
      transport.rejectCommunityGroupSuggestion(suggestion, joinedSubgroupHintJid),
    communityParentGroupWidForGroup: pluginCommunityOperations.communityParentGroupWidForGroup,
    isCommunityChildGroup: pluginCommunityOperations.isCommunityChildGroup,
    createGroup: pluginCommunityOperations.createGroup,
    registerManagedGroup: pluginCommunityOperations.registerManagedGroup,
    detachManagedGroup: pluginCommunityOperations.detachManagedGroup,
    removeParticipant: pluginCommunityOperations.removeParticipant,
    leaveGroup: pluginCommunityOperations.leaveGroup,
    dismantleManagedGroup: pluginCommunityOperations.dismantleManagedGroup,
    explainPermission: explainPluginPermission
  });
  let currentBotIdentityId: string | undefined;
  const messageMentionsCurrentBot = (message: NormalizedMessage): Promise<boolean> => messageMentionsIdentity({
    message,
    targetIdentityId: currentBotIdentityId,
    resolveIdentityId: async (wid) => (await identityAddresses.resolveStableIdentity(wid)).identityId,
    onResolutionError: (error, wid) => {
      logger.debug({ error, wid }, 'Unable to resolve mentioned WhatsApp identity');
    }
  });
  // 12-14: a mention of any crew bot in a group (offline ones too) addresses the crew; one crew bot answers it.
  const crewAddressing = new CrewAddressingResolver(prisma, config.RUNTIME_BINDING_ID, {
    selfIdentityId: () => currentBotIdentityId,
    resolveIdentityId: async (wid) => (await identityAddresses.resolveStableIdentity(wid)).identityId,
    quotedSender: (input) => messageLedger.knownBotMessageSender(input),
    onResolutionError: (error, wid) => logger.debug({ error, wid }, 'Unable to resolve mentioned WhatsApp identity')
  });
  const resolveCrewAddressing = (message: NormalizedMessage): Promise<CrewAddressing | undefined> =>
    crewAddressing.resolveMessage(message).catch((error: unknown) => {
      logger.warn({ error: describeRuntimeError(error), chatId: message.chatId, messageId: message.id },
        'Could not tell whether a message addresses the crew; treating it as addressed to this bot only');
      return undefined;
    });
  /** Flow choice help: the person asks the bot that owns the flow, whichever crew bot they mention. */
  const messageMentionsCrew = async (message: NormalizedMessage): Promise<boolean> =>
    message.context === 'group' ? (await resolveCrewAddressing(message))?.mentionsCrew ?? await messageMentionsCurrentBot(message)
      : messageMentionsCurrentBot(message);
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
    logger.error({ error: describeRuntimeError(reason) }, 'Unhandled runtime promise rejection');
    void exitAfterDisconnect(prisma, 1);
  });
  let worker: Awaited<ReturnType<typeof createBotJobWorker>> | undefined;
  let interactiveMessageOperations = 0;
  let assistantWorker: Awaited<ReturnType<typeof createBotJobWorker>> | undefined;
  let outboxWorker: Awaited<ReturnType<typeof createOutboxDeliveryWorker>> | undefined;
  let runtimeDraining = false;
  const assistance = new CrewAssistanceService(prisma, {
    binding: config.RUNTIME_BINDING_ID, outlook: paceOutlook, warn: assistanceWarning,
    enabled: () => !runtimeDraining, observeOnly: process.env.WAAP_CREW_OBSERVE_ONLY === '1',
    job: (source, id) => botJobQueueFor(source).getJob(id),
    wake: async (target, requestId, delay) => {
      await botJobQueueFor(target).add('crew.assist', { type: 'crew.assist', payload: { requestId } },
        { jobId: 'crew-assist-' + requestId, delay, attempts: 2, priority: 1, removeOnComplete: true });
    },
    capabilities: chatId => withFreshGroupEvidence(() => transport.getGroupCapabilities(chatId)),
    refresh: chatId => withFreshGroupEvidence(() => groupManager.refreshCapabilitySnapshot(chatId, transport)),
    operations: {
      groupLiveDetail: async raw => {
        const { chatId } = raw as { chatId: string };
        return withFreshGroupEvidence(() => groupLiveDetail({ chatId, transport, identities: identityAddresses, includeDirectory: false,
          getCachedStatus: () => groupManager.getGroupStatus(chatId) }));
      },
      addWhatsappGroupParticipants: async raw => {
        const { chatId, participantWids } = raw as { chatId: string; participantWids: [string] };
        return transport.addParticipant(chatId, participantWids[0]);
      },
      setWhatsappGroupParticipantAdmin: async raw => {
        const { chatId, participantWid } = raw as { chatId: string; participantWid: string };
        return transport.promoteParticipant(chatId, participantWid);
      }
    }
  });
  prepareScheduledWork(queue, job => assistance.scheduled(job).catch(assistanceWarning));
  let refreshingConversationAvatars = false;
  const canRefreshConversationAvatars = () => !runtimeDraining && !presentationInFlight && runtimeStatus.whatsappReady;
  const conversationAvatarTimer = setInterval(() => {
    const read = runtimeTransport.readProfilePicture?.bind(runtimeTransport);
    if (!read || refreshingConversationAvatars || !canRefreshConversationAvatars()) return;
    refreshingConversationAvatars = true;
    void chatArchive.refreshRequestedAvatars(read, canRefreshConversationAvatars, avatarChanged)
      .catch(error => logger.debug({ error: describeRuntimeError(error) }, 'Conversation avatar refresh deferred'))
      .finally(() => { refreshingConversationAvatars = false; });
  }, 30_000).unref();
  let presentationTimer: ReturnType<typeof setInterval> | undefined;
  let presentationInFlight = false;
  const syncPresentation = (repairPicture = false) => {
    const ready = () => !runtimeDraining && runtimeStatus.whatsappReady && currentBotIdentityId !== undefined;
    if (!ready() || presentationInFlight) return;
    presentationInFlight = true;
    return syncBotPresentation({ db: prisma, accountId: config.WHATSAPP_ACCOUNT_ID, transport, ready, repairPicture,
      storePicture: async (picture, syncedAt) => {
        if (currentBotWid && await chatArchive.storeAccountAvatar(currentBotWid, picture, syncedAt)) avatarChanged();
      }
    })
      .catch(error => logger.warn({ error: describeRuntimeError(error) }, 'WhatsApp profile sync failed'))
      .finally(() => { presentationInFlight = false; });
  };
  let verifiedReadyInFlight: Promise<void> | undefined;
  let initializeVerifiedPluginRuntime: (() => Promise<void>) | undefined;
  let readyHandledForIdentityId: string | undefined;
  let readyHooksInFlight: Promise<void> | undefined;
  let groupStateRefreshTimer: ReturnType<typeof setInterval> | undefined;
  let groupStateRefreshController: AbortController | undefined;
  let groupStateRefreshInFlight: Promise<void> | undefined;
  let objectStateArchiveRecoveryTimer: ReturnType<typeof setInterval> | undefined;
  let objectStateArchiveRecoveryInFlight = false;
  const server = createServer({
    config,
    ...(chatArchiveWeb ? { chatArchiveWeb } : {}),
    deploymentIntegrations,
    crewRoles: crewRoleChecks,
    crew: {
      bindingId: config.RUNTIME_BINDING_ID,
      standing: crewStanding,
      serving: new CrewRoleServingRecorder(prisma, new PrismaAuditLogger(prisma), config.RUNTIME_BINDING_ID),
      drained: crewRoleDrain,
      contact: crewRoleReadiness
    },
    runtimeStatus: () => runtimeStatusSnapshot({
      current: runtimeStatus,
      pluginRuntime: activePluginRuntime.snapshot(),
      getTransportStatus: async () => transport.getTransportStatus?.(),
      getAppStateRecovery: async () => {
        if (!transport.getAppStateStatus) return [];
        const recoveries = await Promise.all(WATCHED_APP_STATE_COLLECTIONS.map(async (collection) =>
          appStateRecoveryFromStatus(await transport.getAppStateStatus!(collection))));
        return recoveries.filter((recovery): recovery is NonNullable<typeof recovery> => Boolean(recovery));
      },
      reconcileReadiness: (status) => reconcileRuntimeReadinessFromTransportStatus(status, 'status'),
      onBackgroundError: (phase, error) => {
        logger.warn({ phase, error: describeRuntimeError(error) }, 'Runtime status background reconciliation failed');
      }
    }),
    runtimeActions: createRuntimeAdminActions({
      groupSnapshots,
      chatEvents,
      chatState,
      groups: groupManager,
      accounts: accountManager,
      accountSession,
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
      currentBotIdentityId: () => currentBotIdentityId,
      audit: new PrismaAuditLogger(prisma),
      queue,
      pluginExternalActions: pluginExternalActionRegistry,
      archivedStickerSend,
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
        stopGroupStateRefreshTimer();
      }
    })
  });

  const startEmbeddedWorker = async (): Promise<void> => {
    if (runtimeDraining || worker || outboxWorker) {
      return;
    }
    const nextOutboxWorker = await createOutboxDeliveryWorker(config, {
      transport,
      outbox,
      queue: outboxQueue,
      logger
    });
    try {
      worker = await createBotJobWorker(config, {
        assistCrew: async id => {
          if (runtimeDraining) return;
          await assistance.scan(id);
          await recoverOperationalDuties();
        },
        transport,
        outboxQueue,
        flowEngine,
        groups: groupManager,
        contacts: new ContactCacheService(),
        interactiveMessageActive: () => interactiveMessageOperations > 0,
        recoverHistory: job => recoverHistory({ db: prisma, queue, transport, archive: chatArchive,
          session: config.WHATSAPP_SESSION_ID, binding: config.RUNTIME_BINDING_ID }, job),
        prepareLanguageRevision: async revisionId => {
          const state = await prepareLanguageRevision(prisma, config, revisionId);
          if (state === 'superseded') await scheduleLanguageRevisions(prisma, config.WHATSAPP_ACCOUNT_ID, queue);
          if (state !== 'active') return;
          await i18n.reloadInstalledLanguagePacks();
          await i18n.initializeMessageCatalogs(loadedPluginManifests);
        },
        pluginEvents: pluginEventDispatcher
      });
        outboxWorker = nextOutboxWorker;
        assistantWorker = await createBotJobWorker(config, { transport, outboxQueue, flowEngine, groups: groupManager,
          contacts: new ContactCacheService(), interactiveMessageActive: () => interactiveMessageOperations > 0,
          pluginEvents: pluginEventDispatcher }, 'assistant');
    } catch (error) {
      await nextOutboxWorker.close().catch(() => undefined);
      throw error;
    }
    logger.info({
      generalQueueName: queue.name,
      outboxQueueName: getOutboxQueueName(config),
      generalConcurrency: 2,
      outboxConcurrency: 1
    }, 'Embedded general and outbox workers started');
  };

  const runTransportReadyHooksOnce = async (
    normalizedBotWid: string,
    botIdentityId: string
  ): Promise<boolean> => {
    if (readyHandledForIdentityId === botIdentityId) {
      await accountSession.handleBotReady(normalizedBotWid);
      return false;
    }
    if (readyHooksInFlight) {
      await readyHooksInFlight;
      return runTransportReadyHooksOnce(normalizedBotWid, botIdentityId);
    }

    const readyHooks = (async () => {
      await accountSession.handleBotReady(normalizedBotWid);
      await pluginManager.syncDefinitions();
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

  const chatOrganizationSeed = createChatOrganizationSeed({
    missing: () => missingChatOrganization(prisma, config.RUNTIME_BINDING_ID),
    transport: runtimeTransport,
    isReady: () => runtimeStatus.whatsappReady && !runtimeDraining,
    onError: error => logger.warn({ error: describeRuntimeError(error) }, 'WhatsApp organization seed did not complete')
  });

  const handleTransportReady = async (botWid: string, source: string, info?: TransportReadyInfo | undefined): Promise<void> => {
    if (runtimeDraining) {
      return;
    }
    if (verifiedReadyInFlight) {
      await verifiedReadyInFlight;
      return;
    }
    const replacing = stagingWorker && !pluginRuntimeMarkedActive;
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
      if (!replacing) chatOrganizationSeed.ready(normalizedBotWid);
      runtimeStatus.botWid = normalizedBotWid;
      runtimeStatus.lastReadyAt = new Date().toISOString();
      delete runtimeStatus.pairingCode;
      delete runtimeStatus.qrCode;
      delete runtimeStatus.lastError;
      flowEngine.markTransportReady();
      if (!replacing) void syncPresentation(true)?.then(() => chatArchive.queueAccountAvatar(normalizedBotWid))
        .catch(error => logger.debug({ error: describeRuntimeError(error) }, 'Account profile picture refresh unavailable'));
      presentationTimer ??= setInterval(() => { void syncPresentation(); }, 30_000).unref();
      if (replacing) {
        await pluginManager.syncDefinitions();
        readyHandledForIdentityId = currentBotIdentityId;
      }
      const runReadyHooks = !replacing && await runTransportReadyHooksOnce(normalizedBotWid, currentBotIdentityId);
      if (!replacing && (runReadyHooks || source === 'ready-event')) {
        void checkArchiveAfterReady(runtimeStatus.lastDisconnectedAt ? Date.parse(runtimeStatus.lastDisconnectedAt) : interruptedAt)
          .catch(error => logger.warn({ error }, 'Archive recovery scheduling failed'));
      }
      if (runtimeDraining) {
        return;
      }
      const recoveredHelpPrompts = replacing ? 0 : await helpNavigationPrompt.recoverPending().catch((error) => {
        logger.warn({ error: describeRuntimeError(error) }, 'Unable to recover pending help navigation prompts');
        return 0;
      });
      await pluginEventDispatcher.dispatchRuntimeReady({
        botIdentityId: currentBotIdentityId,
        startupBeforeWorker: worker === undefined
      });
      if (runtimeDraining) {
        return;
      }
      await startEmbeddedWorker();
      if (!pluginRuntimeMarkedActive) {
        // Only the supervisor can release queued events after activation commits.
        if (stagingWorker) inboundIngress.open();
        await activePluginRuntime.markActive(loadedPluginManifests, pluginRuntime.skipped);
        pluginRuntimeMarkedActive = true;
        if (stagingWorker) void scheduleLanguageRevisions(prisma, config.WHATSAPP_ACCOUNT_ID, queue)
          .catch(error => logger.warn({ error }, 'Unable to schedule plugin language revisions'));
        stopCrewContactDelivery ??= beginCrewContactDelivery();
        if (!stagingWorker) inboundIngress.open();
      }
      await enqueueOutboxWakeIfNeeded(outboxQueue, outbox, {
        reason: `transport-ready:${source}`,
        idempotencyKey: `transport-ready:${source}`
      }).catch((error) => {
        logger.warn({ error: describeRuntimeError(error), source }, 'Unable to enqueue transport-ready outbox wake');
        return { eligibleMessages: 0, enqueued: false };
      });
      startGroupStateRefreshTimer();
      startTopologyCoverageRequestDrain();
      startScopeTransferNotices();
      logger.info({
        botWid: normalizedBotWid,
        source,
        readyHooks: runReadyHooks,
        recoveredHelpPrompts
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
    const providerId = WHATSAPP_CONNECTION_PROVIDER_ID;
    if (stagingWorker && !pluginRuntimeMarkedActive) {
      if (!match.ok) throw new Error('Refusing to activate plugins for a mismatched account');
      return match.accountWid;
    }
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

  const reconcileRuntimeReadinessFromTransportStatus = createSingleFlightRuntimeReadinessReconciler(async (
    status: TransportStatusSnapshot | undefined,
    source: string
  ): Promise<void> => {
    const primary = status?.components.find((component) => component.providerId === WHATSAPP_CONNECTION_PROVIDER_ID);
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

  const refreshGroupState = (reason: string, signal: AbortSignal): void => {
    if (groupStateRefreshInFlight || signal.aborted) {
      return;
    }
    groupStateRefreshInFlight = groupManager.refreshGroupStateSnapshots(transport, signal)
      .then(({ failures, ...result }) => {
        logger.info({ reason, ...result, failureCount: failures.length }, 'Refreshed active group state snapshots');
        if (failures.length) {
          logger.debug({ failures }, 'Some group state snapshots failed');
        }
      })
      .catch((error) => {
        if (!signal.aborted) {
          logger.warn({ reason, error: describeRuntimeError(error) }, 'Group state refresh failed');
        }
      })
      .finally(() => {
        groupStateRefreshInFlight = undefined;
      });
  };

  // Joiners of a managed group chose to be there: a welcome to them uses the newcomer budget of the
  // private-message guard, not the first-contact cap. Never the bot itself.
  const markGroupNewcomers = async (event: NormalizedParticipantChangeEvent): Promise<void> => {
    if (!NEWCOMER_ACTIONS.has(event.action) || !event.affectedWids.length) return;
    try {
      const group = await prisma.groupRegistry.findUnique({
        where: { runtimeBindingId_chatId: { runtimeBindingId: config.RUNTIME_BINDING_ID, chatId: event.chatId } },
        select: { enrollmentStatus: true, chatProfiles: { take: 1, select: { id: true } } }
      });
      if (group?.enrollmentStatus !== 'ENROLLED' || !group.chatProfiles.length) return;
      for (const wid of event.affectedWids) {
        const address = await identityAddresses.resolve(wid).catch(() => undefined);
        if (!address?.deliveryChatId || (currentBotIdentityId && address.identityId === currentBotIdentityId)) continue;
        await markPrivateMessageNewcomer(address.deliveryChatId);
      }
    } catch (error) {
      logger.warn({ eventId: event.id, chatId: event.chatId, error }, 'Could not record group newcomers');
    }
  };

  const recordSelfMembership = async (event: NormalizedParticipantChangeEvent): Promise<void> => {
    const joining = NEWCOMER_ACTIONS.has(event.action);
    if (!currentBotIdentityId || !event.affectedWids.length || (!joining && event.action !== 'leave' && event.action !== 'remove')) return;
    const matches = await identityAddresses.resolvePersistedStableIdentities(
      [...event.affectedWids, ...(event.actorWid ? [event.actorWid] : [])], undefined, { skipConflicts: true }
    );
    const actor = matches.find(match => match.wid === event.actorWid)?.resolution.identityId;
    const accountAffected = matches.some(match =>
      event.affectedWids.includes(match.wid) && match.resolution.identityId === currentBotIdentityId
    );
    if (!accountAffected) return;
    const departure = joining ? null : actor === currentBotIdentityId ? 'LEFT' : actor ? 'REMOVED' : 'UNKNOWN';
    await groupManager.recordWhatsAppMembership(event.chatId, event.timestamp, departure);
  };

  const syncParticipantChangeMembership = async (event: NormalizedParticipantChangeEvent): Promise<void> => {
    if (!GROUP_PARTICIPANT_SYNC_ACTIONS.has(event.action)) {
      return;
    }
    try {
      await groupManager.syncCurrentGroupMembers(event.chatId, transport, NEWCOMER_ACTIONS.has(event.action) ? event.affectedWids : []);
    } catch (error) {
      logger.warn({ eventId: event.id, action: event.action, chatId: event.chatId, error }, 'Participant lifecycle membership sync failed');
    }
    try {
      await groupManager.refreshCapabilitySnapshot(event.chatId, transport);
    } catch (error) {
      logger.debug({ eventId: event.id, action: event.action, chatId: event.chatId, error }, 'Participant lifecycle capability refresh failed');
    }
  };

  const startGroupStateRefreshTimer = (): void => {
    if (runtimeDraining || groupStateRefreshTimer) {
      return;
    }
    const controller = new AbortController();
    groupStateRefreshController = controller;
    refreshGroupState('ready', controller.signal);
    groupStateRefreshTimer = setInterval(() => {
      refreshGroupState('interval', controller.signal);
    }, GROUP_STATE_REFRESH_INTERVAL_MS);
    groupStateRefreshTimer.unref();
  };

  // Root changes made by the console or worker, which have no plugins loaded.
  // Backs off from 30 s to 5 min while the queue stays empty.
  let topologyCoverageDrainTimer: ReturnType<typeof setTimeout> | undefined;
  const startTopologyCoverageRequestDrain = (delayMs = 1_000): void => {
    if (runtimeDraining || topologyCoverageDrainTimer) {
      return;
    }
    topologyCoverageDrainTimer = setTimeout(() => {
      topologyCoverageDrainTimer = undefined;
      void (async () => {
        const handled = await groupManager.processTopologyCoverageRequests(transport).catch((error) => {
          logger.warn({ error: describeRuntimeError(error) }, 'Topology coverage request drain failed');
          return 0;
        });
        startTopologyCoverageRequestDrain(handled > 0 ? 30_000 : Math.min(Math.max(delayMs * 2, 30_000), 300_000));
      })().catch(() => undefined);
    }, delayMs);
    topologyCoverageDrainTimer.unref();
  };

  // Core API 0.3.45: tell this account's plugins about scopes moved to it (onUnitTransfer), at ready and every 2 min.
  const scopeTransferNotices = new ScopeTransferNotices({
    db: prisma,
    bindingId: config.RUNTIME_BINDING_ID,
    dispatch: async (notice) => {
      if (!pluginEventDispatcher) throw new Error('Plugins are not loaded yet');
      await pluginEventDispatcher.dispatchUnitTransfer(notice);
      await checkArchiveAfterReady(notice.transferredAt.getTime());
    },
    logger
  });
  let scopeTransferNoticeTimer: ReturnType<typeof setInterval> | undefined;
  const recoverOperationalDuties = () => assignments.recover(async (input, work, route) => {
    if (runtimeDraining || interactiveMessageOperations || !work.observedBindingId) return;
    const botIdentityIds = currentBotIdentityId ? [currentBotIdentityId] : [];
    if (input.kind === 'job') {
      if (work.observedBindingId !== config.RUNTIME_BINDING_ID && !input.assistance?.transferable) return;
      const job = await botJobQueueFor(work.observedBindingId).getJob(input.jobId);
      if (!job || job.timestamp !== input.queuedAt || job.data.type !== 'plugin.job'
        || !await pluginEventDispatcher.hasOperationalHook(input.pluginId, 'onPluginJob')) return;
      const payload = job.data.payload;
      if (work.observedBindingId !== config.RUNTIME_BINDING_ID && !payload.assistance?.transferable) return;
      if (payload.commandConversation || payload.groupWid !== route.groupWid || payload.pluginId !== input.pluginId
        || payload.unitId && payload.unitId !== route.unitId) return;
      const status = await job.getState();
      if (status !== 'completed' && status !== 'failed') return;
      return () => pluginEventDispatcher.dispatchPluginJob({
        pluginId: input.pluginId, jobName: payload.jobName, payload: payload.payload,
        unitId: route.unitId, groupWid: route.groupWid, groupId: route.groupId, runAt: new Date(input.queuedAt)
      }, { route, pluginId: input.pluginId });
    }
    if (input.kind === 'participant') {
      if (input.event.chatId !== route.groupWid || !await pluginEventDispatcher.hasOperationalHook(input.pluginId, 'onParticipantChange')) return;
      return () => pluginEventDispatcher.dispatchParticipantChange({ event: { ...input.event, timestamp: new Date(input.event.timestamp) },
        botIdentityIds, receivedAt: new Date(input.observedAt) }, { route, pluginId: input.pluginId });
    }
    const message = await readOperationalArchive(prisma, work.observedBindingId, route.groupWid, input);
    if (!message) return;
    if (input.kind === 'message') {
      if (!await pluginEventDispatcher.hasOperationalHook(input.pluginId, 'onMessage')) return;
      return () => pluginEventDispatcher.dispatchMessage({
        message, actorWid: message.authorWid, isCommandLike: message.body.trim().startsWith('/'), mentionsBot: false,
        botIdentityId: currentBotIdentityId, receivedAt: new Date(input.observedAt)
      }, { route, pluginId: input.pluginId });
    }
    const parsed = parseIncomingMessage(message, { hasActiveFlow: false });
    if (parsed.type !== 'command') return;
    const registered = router.groupRecoveryCommand(parsed.command);
    if (!registered || registered.command !== input.command || registered.pluginId !== input.pluginId) return;
    const actor = await router.resolveActor(message, transport);
    return async () => {
      await executeParsedCommand({
        message, actor, command: parsed.command, commandRouter: router, transport, outbox, queue,
        unitId: route.unitId, recoveredGroupDuty: true
      });
    };
  });
  const deliverScopeTransferNotices = (): void => {
    if (runtimeDraining) return;
    if (!interactiveMessageOperations) void recoverOperationalDuties()
      .catch(error => logger.warn({ error: describeRuntimeError(error) }, 'Group duty recovery deferred'));
    void assistance.scan().catch(assistanceWarning);
    void continuations.scan().catch(error => logger.warn({ error: describeRuntimeError(error) }, 'Private continuation scan deferred'));
    void scopeTransferNotices.deliverPending().catch((error) => {
      logger.warn({ error: describeRuntimeError(error) }, 'Scope transfer notices failed');
    });
  };
  const startScopeTransferNotices = (): void => {
    deliverScopeTransferNotices();
    if (scopeTransferNoticeTimer) return;
    scopeTransferNoticeTimer = setInterval(deliverScopeTransferNotices, 120_000);
    scopeTransferNoticeTimer.unref();
  };

  const stopGroupStateRefreshTimer = (): void => {
    clearInterval(scopeTransferNoticeTimer);
    scopeTransferNoticeTimer = undefined;
    clearTimeout(topologyCoverageDrainTimer);
    topologyCoverageDrainTimer = undefined;
    clearInterval(groupStateRefreshTimer);
    groupStateRefreshTimer = undefined;
    groupStateRefreshController?.abort();
    groupStateRefreshController = undefined;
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
        OBJECT_STATE_ARCHIVE_RECOVERY_BATCH_SIZE,
        undefined,
        chatId => chatEvents.publish(chatId, 'message')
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

  // Bot Profiles v2: a target may stand for one of the person's profiles in its unit (the assistant follows profiles).
  type ManagedPrivateAssistantTarget = PrivateManagedTarget & { plane: 'managed_group'; botProfileId?: string | undefined };
  type PrivateAssistantTarget = ManagedPrivateAssistantTarget;

  type PrivateAssistantTargetResolution =
    | { kind: false }
    | { kind: 'ambiguous'; targets: ManagedPrivateAssistantTarget[] }
    | { kind: 'target'; target: PrivateAssistantTarget; question: string };

  const assistantReplyQuoteOptions = (message: NormalizedMessage, reason: string) => ({
    quotePolicy: requiredQuotePolicy(message.id, message.chatId, reason),
    quotedMessageId: message.id
  });

  let privateAssistantScopeFlow: PrivateAssistantScopeFlow | undefined;
  const handlePrivateAssistantFallbackWithinOrigin = async (input: {
    message: NormalizedMessage;
    actor: MessageActor;
    text: string;
  }, selected?: { targetId: string; unitId: string } | undefined): Promise<boolean> => {
    if (!conversation || !assistantManifest || input.message.context !== 'private' || input.text.trim().startsWith('/')) {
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
          candidate.id === selected.targetId && candidate.unitId === selected.unitId)
      : undefined;
    const target = selected
      ? selectedTarget
        ? { kind: 'target' as const, target: selectedTarget, question: input.text }
        : { kind: false as const }
      : quotedTarget ?? await resolvePrivateAssistantTarget(input.actor, input.text, input.message);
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
        ...(target.targets[0]?.unitId ? { unitId: target.targets[0].unitId } : {})
      });
      const t = i18n.translator(locale.locale, locale.languagePackSubjects);
      const labels = privateManagedTargetLabels(target.targets);
      await privateAssistantScopeFlow.start({
        message: input.message,
        actor: input.actor,
        text: input.text,
        question: t('official.nl-assistant.privateTargetQuestion'),
        failedText: t('official.nl-assistant.failed'),
        choices: target.targets.map((candidate, index) => ({
          id: candidate.id,
          unitId: candidate.unitId,
          label: labels[index] ?? candidate.displayName
        })),
        t
      });
      return true;
    }

    const chosenProfileId = target.target.botProfileId;
    if (chosenProfileId && selected) {
      // The person answered "which one?": remember it, as for commands (Bot Profiles v2, 30 min after last use).
      const context = contextForAssistantTarget(target.target, await privateContexts.contextsFor(actorAddress.identityId));
      if (context) await privateContexts.remember({ identityId: actorAddress.identityId, context });
    }
    const answer = async (): Promise<boolean> => {
    const assistantConfig = parseAssistantConfig(
      (await scopeSettings.resolveConfig(
        assistantManifest.pluginId,
        target.target.unitId,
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
        unitId: target.target.unitId
      });
      const t = i18n.translator(locale.locale, locale.languagePackSubjects);
      await transport.sendText(input.message.chatId, t('official.nl-assistant.questionTooLong', {
        limit: String(assistantConfig.maxQuestionLength)
      }), { ...assistantReplyQuoteOptions(input.message, 'assistant-private-question-too-long'), messageSlot: { key: 'official.nl-assistant.questionTooLong' } });
      return true;
    }

    const invocation = quotedTarget ? 'quote' : 'direct';
    const helpSnapshot = isAssistantHelpQuery(target.question)
      ? await buildScopedAssistantHelpSnapshot({
          message: input.message,
          actor: input.actor,
          unitId: target.target.unitId,
          ...(target.target.groupId ? { groupId: target.target.groupId } : {}),
          ...(target.target.groupWid ? { groupWid: target.target.groupWid } : {}),
          surface: 'private'
        })
      : undefined;
    const result = await conversation.askAssistant({
      message: input.message,
      actor: input.actor,
      botIdentityId: currentBotIdentityId,
      unitId: target.target.unitId,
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
        config: conversationConfig,
        flowEngine,
        ephemeralStore: assistantEphemeralStore,
        assistantPersonality,
        executeCommand,
        preflightCommand,
        executeAssistantToolPluginActions,
        commandInventory: () => router.listCommands(),
        catalog: assistantCatalog,
        botCapabilitiesFor: (groupWid) => transport.getGroupCapabilities(groupWid),
        explainPermission: explainPluginPermission,
        assistantPlatformContext,
        runRegistry: assistantRunRegistry,
        resolveQuoteThread: resolveAssistantQuoteThreadForRuntime,
        // A private run sees its chat's latest messages (photos too), like a group run does.
        resolveAmbientConversation: resolveAssistantAmbientConversationForRuntime,
        selfActivity: assistantSelfActivity,
        replyMedia: assistantReplyMedia,
        rememberQuoteThreadMessage: rememberAssistantQuoteThreadMessageForRuntime,
        sendStatusText: async (status) => {
          await transport.sendText(status.chatId, status.text, {
            ...(status.idempotencyKey ? { idempotencyKey: status.idempotencyKey } : {}),
            ...(status.quotePolicy ? { quotePolicy: status.quotePolicy } : {}),
            ...(status.quotedMessageId ? { quotedMessageId: status.quotedMessageId } : {}),
        ...(status.mentionedWids?.length ? { mentionedWids: status.mentionedWids } : {}),
        ...(status.inlineMentions ? { inlineMentions: true } : {}),
        ...(status.mentionAll ? { mentionAll: true } : {}),
        ...(status.groupMentions?.length ? { groupMentions: status.groupMentions } : {})
          });
        },
        resolveLocale: (localeInput) => i18n.resolveLocale(localeInput),
        resolveUnitLocale: (unitId) => i18n.resolveUnitLocale(unitId),
        translateResolvedLocale: (locale) => i18n.translator(locale.locale, locale.languagePackSubjects)
      },
      ...(quotedTarget ? { isQuoteReplyToBot: true } : {})
    });
    await pluginActionExecutor.executeMany({
      pluginId: assistantManifest.pluginId,
      manifest: assistantManifest,
      unitId: target.target.unitId,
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
      const deliveredChat = sent.deliveryChatId ?? sent.privateDeliveryFallback?.chatId ?? sent.remoteChatId ?? input.message.chatId;
      if (result.visual && deliveredChat === input.message.chatId) {
        await transport.sendMedia(input.message.chatId, result.visual, {
          idempotencyKey: 'assistant:chart:' + input.message.id, quotedMessageId: sent.messageId, requiredRemoteChatId: input.message.chatId
        }).catch(error => logger.warn({ errorName: error instanceof Error ? error.name : 'unknown' }, 'Could not deliver assistant comparison chart'));
      }
      if (result.deliveryActions?.length && deliveredChat === input.message.chatId) {
        await pluginActionExecutor.executeMany({
          pluginId: assistantManifest.pluginId,
          manifest: assistantManifest,
          unitId: target.target.unitId,
          actorIdentityId: actorAddress.identityId,
          ...(target.target.groupId ? { groupId: target.target.groupId } : {}),
          ...(target.target.groupWid ? { groupWid: target.target.groupWid } : {}),
          ...(target.target.managementMode ? { managementMode: target.target.managementMode } : {}),
          deliveryClass: OutboxDeliveryClass.INTERACTIVE,
          actions: result.deliveryActions
        }).catch(error => logger.warn({ errorName: error instanceof Error ? error.name : 'unknown' }, 'Could not deliver the assistant reply\'s native message'));
      }
    }
    return true;
    };
    // Settings, clock and language come from the chosen profile, not from whichever one the unit's main group uses.
    return chosenProfileId
      ? withUnitClockContext({ unitId: target.target.unitId, botProfileId: chosenProfileId }, answer)
      : answer();
  };
  // Private replies come from the assistant even though they skip the plugin hook.
  const handlePrivateAssistantFallback = (
    ...args: Parameters<typeof handlePrivateAssistantFallbackWithinOrigin>
  ) => !assistantManifest ? Promise.resolve(false) : withBotSendOrigin(
    botSendOriginForPlugin(assistantManifest.pluginId, { triggerMessageId: args[0].message.id }),
    () => handlePrivateAssistantFallbackWithinOrigin(...args)
  );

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
    const managedTarget = (await resolveManagedPrivateAssistantTargets(actor))
      .find((candidate) => candidate.unitId === quoted.unitId);
    return managedTarget
      ? { kind: 'target', target: managedTarget, question }
      : { kind: false };
  };

  const resolvePrivateAssistantTarget = async (
    actor: MessageActor,
    text: string,
    message: NormalizedMessage
  ): Promise<PrivateAssistantTargetResolution> => {
    const actorAddress = requireStableIdentityAddress(actor);
    const targets = await resolveManagedPrivateAssistantTargets(actor);
    const continuation = !message.replyTo
      ? conversation?.privateFollowUpTask(await flowEngine.workflowRuns.list({ actorIdentityId: actorAddress.identityId, chatId: message.chatId }))
      : undefined;
    const selection = selectPrivateAssistantManagedTarget({
      targets,
      text,
      preferPlatformDefault: false,
      continuationUnitId: continuation?.state.principal.unitId
    });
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
    // Bot Profiles v2: ask once; the person's remembered answer (shared with commands) settles it.
    const contexts = await privateContexts.contextsFor(actorAddress.identityId);
    const remembered = rememberedAssistantTarget(selection.targets,
      await privateContexts.rememberedChoice(actorAddress.identityId, undefined, contexts));
    if (remembered) return { kind: 'target', target: remembered, question: text };
    return {
      kind: 'ambiguous',
      targets: selection.targets
    };
  };

  const resolveManagedPrivateAssistantTargets = async (
    actor: MessageActor
  ): Promise<ManagedPrivateAssistantTarget[]> =>
    resolveManagedPrivateAssistantTargetsForIdentity(requireStableIdentityAddress(actor).identityId);

  const resolveManagedPrivateAssistantTargetsForIdentity = async (
    actorIdentityId: string
  ): Promise<ManagedPrivateAssistantTarget[]> => {
    if (!conversation || !assistantManifest) return [];
    const actorAddress = { identityId: actorIdentityId };

    const contexts = await privateContexts.contextsFor(actorAddress.identityId);
    // Bot Profiles v2: a unit the person holds profiles in is checked per profile below.
    const inContexts = (unitId: string) => contexts.some((context) => context.source !== 'PRIVATE' && context.unitId === unitId);
    const usableHere = async (target: { unitId: string; groupId?: string | undefined; groupWid?: string | undefined }) => {
      const assistantConfig = parseAssistantConfig(
        (await scopeSettings.resolveConfig(assistantManifest.pluginId, target.unitId, actorAddress.identityId)).config
      );
      if (!assistantConfig.enabled) return false;
      return (await conversation.explainManagedAssistantAccess({
        actorIdentityId: actorAddress.identityId,
        unitId: target.unitId,
        groupId: target.groupId,
        groupWid: target.groupWid,
        config: assistantConfig,
        explainPermission: explainPluginPermission
      })).allowed;
    };
    const targets = await privateManagedTargetResolver.list({
      actorIdentityId: actorAddress.identityId,
      pluginId: assistantManifest.pluginId,
      collapseCommunities: true,
      // A private request is about the community, not about whichever
      // sibling group happens to sort first (often an event subgroup).
      preferCommunityParent: true,
      enabledFor: async (pluginId, unitId) => inContexts(unitId) || scopeSettings.isEnabled(pluginId, unitId),
      available: async (target) => inContexts(target.unitId) || usableHere(target)
    });
    const managed = targets.map((target) => ({ ...target, plane: 'managed_group' as const }));

    return expandAssistantTargetsByProfile({
      targets: managed,
      contexts,
      usable: (target, context) => withUnitClockContext({ unitId: context.unitId, botProfileId: context.botProfileId }, async () =>
        await scopeSettings.isEnabled(assistantManifest.pluginId, context.unitId) && await usableHere(target))
    });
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
        unitId: selection.unitId
      });
      if (!handled) {
        const locale = await i18n.resolveLocale({
          message: selection.message,
          actor: selection.actor,
          unitId: selection.unitId
        });
        await transport.sendText(
          selection.message.chatId,
          i18n.translator(locale.locale, locale.languagePackSubjects)('official.nl-assistant.failed'),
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

  const pluginCancellationHandlers: RuntimePluginCancellationRegistration[] = [];

  const cancellationUnitIdsForMessage = async (message: NormalizedMessage): Promise<string[]> => {
    if (message.context !== 'group') {
      return [];
    }
    try {
      const groupScopes = await pluginScopeResolver.resolveGroupScopes(message.chatId);
      const unitIds = await Promise.all(groupScopes.map(async (groupScope) => [
        groupScope.unitId,
        ...await pluginScopeResolver.resolveEffectiveUnitIds(groupScope.unitId).catch((): string[] => [])
      ]));
      return uniqueNonEmptyStrings(unitIds.flat());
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
    const unitIds = uniqueNonEmptyStrings([
      ...cancelledFlows.map((flow) => flow.unitId),
      ...await cancellationUnitIdsForMessage(message)
    ]);
    const cancelledRuns = assistantRunRegistry.cancel({
      runtimeBindingId: config.RUNTIME_BINDING_ID,
      chatId: message.chatId,
      actorIdentityId,
      reason: 'Assistant request cancelled.'
    });
    const cancelledApprovals = !conversation ? 0 : await conversation.cancelPendingAssistantToolApprovals({
      ephemeralStore: assistantEphemeralStore,
      flowEngine,
      chatId: message.chatId,
      actorIdentityId
    });
    // Standalone menus (help navigation, confirmations) are not flows but still own the chat's replies.
    const cancelledPrompts = await flowEngine.cancelOpenStandalonePrompts({
      chatId: message.chatId,
      voterWid: actorAddress.canonicalWid,
      fromMe: message.fromMe
    });
    const pluginCancellationResults: PluginCancellationResult[] = [];
    for (const handler of pluginCancellationHandlers) {
      try {
        const result = await handler.cancel({
          message,
          actor,
          actorIdentityId,
          actorWid: actorAddress.canonicalWid,
          unitIds,
          cancelledFlows
        });
        if (result) pluginCancellationResults.push(result);
      } catch (error) {
        logger.warn({
          error,
          pluginId: handler.pluginId,
          workflowId: handler.workflowId,
          messageId: message.id
        }, 'Plugin cancellation handler failed');
        pluginCancellationResults.push({ workflowId: handler.workflowId, cancelled: false });
      }
    }

    const unitId = cancelledRuns[0]?.unitId ?? cancelledFlows.find((flow) => flow.unitId)?.unitId ?? unitIds[0];
    // With no scope to read language packs from, a private reply speaks the requester's own language.
    const t = !unitId && message.context === 'private'
      ? await i18n.translatorForIdentity(actorIdentityId)
      : await (async () => {
        const locale = await i18n.resolveLocale({ message, actor, ...(unitId ? { unitId } : {}) });
        return i18n.translator(locale.locale, locale.languagePackSubjects);
      })();
    const pluginSummary = pluginCancellationSummary(pluginCancellationResults);
    const responseTexts = [
      ...(cancelledFlows.length > 0 ? [t('core.flow.cancelled')] : []),
      ...(cancelledRuns.length > 0 || cancelledApprovals > 0 ? [t('official.nl-assistant.cancelled')] : []),
      ...pluginSummary.texts,
      ...(pluginSummary.needsFailureMessage ? [t('core.cancel.failed')] : [])
    ];
    const cancelledWorkCount = cancelledFlows.length + cancelledRuns.length + cancelledApprovals + cancelledPrompts + pluginSummary.cancelledCount;
    await transport.sendText(message.chatId, uniqueNonEmptyStrings(responseTexts).join('\n') || t(cancelledWorkCount > 0 ? 'core.cancel.cancelled' : 'core.cancel.nothing'), {
      quotedMessageId: message.id
    });
    return true;
  };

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
      config: pluginDeploymentConfig(config, pluginId, plugin.manifest),
      flowEngine: scopedFlowEngine(flowEngine, pluginId),
      queue,
      ai: pluginAi(plugin.manifest, i18n, config, pluginManager),
      i18n: pluginLanguageService(i18n, pluginId, config, pluginManager),
      pluginId,
      manifest: plugin.manifest,
      dataStore,
      ephemeralStore: pluginEphemeralStores.create(pluginId),
      mediaStore: pluginMediaStore.forPlugin(pluginId),
      ...(databases ? { databases } : {}),
      services: pluginServiceRegistry.forPlugin(pluginId),
      whatsappAdministration: pluginWhatsAppAdministration({
        transport,
        groups: groupManager,
        hasArchivedMessage: (chatId, messageId) => hasRuntimeArchivedMessage(prisma, config.RUNTIME_BINDING_ID, chatId, messageId),
        authorize: async ({ unitId }, groupWid) =>
          await scopeSettings.isEnabled(pluginId, unitId) && pluginScopeResolver.coversGroup(unitId, undefined, groupWid),
        canAttachChild: async (unitId, actorIdentityId, childGroupWid) =>
          await pluginScopeResolver.coversGroup(unitId, undefined, childGroupWid)
      }),
      ...hostPollsFor(plugin),
      identityAccess: new AccountPluginIdentityAccess(prisma, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID, pluginId, config.TOPOMARE_OIDC_ISSUER),
      clockFor: (unitId: string, context?: UnitClockContext) => scopeSettings.clockFor(unitId, context),
      configFor: async (unitId: string, actorIdentityId?: string | undefined) => (await scopeSettings.resolveConfig(pluginId, unitId, actorIdentityId)).config,
      enabledFor: (unitId: string) => scopeSettings.isEnabled(pluginId, unitId),
      catalog: assistantCatalog,
      botCapabilitiesFor: (groupWid: string) => transport.getGroupCapabilities(groupWid),
      getGroupMetadataSnapshot: (groupWid: string) => transport.getGroupMetadataSnapshot(groupWid),
      getCommunityLinkedGroups: (parentCommunityWid: string) =>
        transport.getCommunityLinkedGroups(parentCommunityWid),
      getGroupParticipants: pluginGroupParticipants,
      getUserProfileNames: (wids: string[]) => transport.getUserProfileNames(wids),
      isKnownContact: (wid: string) => transport.isKnownContact(wid),
      getCurrentBotWid: async () => currentBotWid ?? await transport.getCurrentBotWid().catch(() => undefined),
      getOperatorBots: () => operatorBotsOf(prisma, identityAddresses, config.RUNTIME_BINDING_ID),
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
      protectedWidsForActions: async () => [await accountSession.connectedWid()].filter((wid): wid is string => Boolean(wid)),
      communityGroupWidForUnit: pluginCommunityOperations.communityGroupWidForUnit,
      communityAnnouncementGroupWidForUnit: pluginCommunityOperations.communityAnnouncementGroupWidForUnit,
      communityParentGroupWidForGroup: pluginCommunityOperations.communityParentGroupWidForGroup,
      isCommunityChildGroup: pluginCommunityOperations.isCommunityChildGroup,
      coveredGroupsForUnit: (unitId) => pluginScopeResolver.resolveGroupsForEffectiveScope(unitId),
      listEnabledUnits: () => scopeSettings.listEnabledUnits(pluginId),
      memberUnitFor: unitId => pluginScopeResolver.memberUnitFor(unitId, id => scopeSettings.isEnabled(pluginId, id)),
      currentMemberIdentityIdsForUnit: (unitId) =>
        freshScopeMembers(unitId),
      accessRestrictionsForUnit: pluginAccessRestrictionsReader({
        pluginId, restrictions: accessRestrictions,
        enabledFor: unitId => scopeSettings.isEnabled(pluginId, unitId)
      }),
      newcomerGuideFor: newcomerGuideFor(pluginId),
      privateTextReceipt: pluginTextReceipt(prisma, config.RUNTIME_BINDING_ID, pluginId),
      createGroup: pluginCommunityOperations.createGroup,
      registerManagedGroup: pluginCommunityOperations.registerManagedGroup,
      detachManagedGroup: pluginCommunityOperations.detachManagedGroup,
      removeParticipant: pluginCommunityOperations.removeParticipant,
      leaveGroup: pluginCommunityOperations.leaveGroup,
      dismantleManagedGroup: pluginCommunityOperations.dismantleManagedGroup,
      getGroupInviteCode: (groupWid: string) => transport.getGroupInviteCode(groupWid),
      explainPermission: explainPluginPermission,
      ...(plugin === conversation?.plugin ? { executeCommand, preflightCommand } : {}),
      executeAssistantToolPluginActions,
      commandInventory: () => router.listCommands(),
      assistantPlatformContext,
      assistantTools,
      assistantRunRegistry,
      resolveAssistantQuoteThread: resolveAssistantQuoteThreadForRuntime,
      ...(plugin === conversation?.plugin ? { assistantPersonality, assistantSelfActivity, assistantReplyMedia } : {}),
      rememberAssistantQuoteThreadMessage: rememberAssistantQuoteThreadMessageForRuntime,
      sendAssistantStatusText: async (status) => {
        await transport.sendText(status.chatId, status.text, {
          ...(status.quotePolicy ? { quotePolicy: status.quotePolicy } : {}),
          ...(status.quotedMessageId ? { quotedMessageId: status.quotedMessageId } : {}),
        ...(status.mentionedWids?.length ? { mentionedWids: status.mentionedWids } : {}),
        ...(status.inlineMentions ? { inlineMentions: true } : {}),
        ...(status.mentionAll ? { mentionAll: true } : {}),
        ...(status.groupMentions?.length ? { groupMentions: status.groupMentions } : {})
        });
      },
      setConfig: async (unitId: string, patch: Record<string, unknown>) => {
        await scopeSettings.setConfig(pluginId, unitId, patch);
      },
      configureIdentity: (unitId: string, targetIdentityId: string, patch: Record<string, unknown>, actorIdentityId: string) =>
        pluginManager.configureIdentity(pluginId, unitId, targetIdentityId, patch, actorIdentityId),
      unsetIdentityConfig: (unitId: string, targetIdentityId: string, key: string, actorIdentityId: string) =>
        pluginManager.unsetIdentityConfig(pluginId, unitId, targetIdentityId, key, actorIdentityId),
      enqueuePluginJob: (input: {
        jobName: string;
        unitId?: string | undefined;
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
    const context: PluginServiceRegistrationContext = {
      pluginId,
      manifest: plugin.manifest,
      config: pluginDeploymentConfig(config, pluginId, plugin.manifest),
      flowEngine: scopedFlowEngine(flowEngine, pluginId),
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
      ai: pluginAi(plugin.manifest, i18n, config, pluginManager),
      i18n: pluginLanguageService(i18n, pluginId, config, pluginManager),
      clockFor: (unitId: string, context?: UnitClockContext) => scopeSettings.clockFor(unitId, context),
      configFor: async (unitId: string, actorIdentityId?: string | undefined) =>
        (await serviceSettings(pluginId, unitId).resolveConfig(pluginId, unitId, actorIdentityId)).config,
      enabledFor: (unitId: string) => scopeSettings.isEnabled(pluginId, unitId),
      setConfig: async (unitId: string, patch: Record<string, unknown>) => {
        await scopeSettings.setConfig(pluginId, unitId, patch);
      },
      catalog: assistantCatalog,
      botCapabilitiesFor: (groupWid: string) => transport.getGroupCapabilities(groupWid),
      getGroupParticipants: pluginGroupParticipants,
      getUserProfileNames: (wids: string[]) => transport.getUserProfileNames(wids),
      isKnownContact: (wid: string) => transport.isKnownContact(wid),
      getCurrentBotWid: async () => currentBotWid ?? await transport.getCurrentBotWid().catch(() => undefined),
      getOperatorBots: () => operatorBotsOf(prisma, identityAddresses, config.RUNTIME_BINDING_ID),
      resolveIdentityAddress: (wid: string) => identityAddresses.resolveStableIdentity(wid),
      resolveIdentityReference: (reference: string) => identityAddresses.resolveStableIdentityReference(reference),
      resolveStableIdentityById: (identityId: string) => identityAddresses.resolveStableIdentityById(identityId),
      protectedWidsForActions: async () => [await accountSession.connectedWid()].filter((wid): wid is string => Boolean(wid)),
    pollVoteReadbackFor: (pollWaMsgId, options) => transport.getPollVotes(pollWaMsgId, options),
      communityGroupWidForUnit: pluginCommunityOperations.communityGroupWidForUnit,
      communityAnnouncementGroupWidForUnit: pluginCommunityOperations.communityAnnouncementGroupWidForUnit,
      communityParentGroupWidForGroup: pluginCommunityOperations.communityParentGroupWidForGroup,
      isCommunityChildGroup: pluginCommunityOperations.isCommunityChildGroup,
      coveredGroupsForUnit: (unitId) => pluginScopeResolver.resolveGroupsForEffectiveScope(unitId),
      memberUnitFor: unitId => pluginScopeResolver.memberUnitFor(unitId, id => scopeSettings.isEnabled(pluginId, id)),
      currentMemberIdentityIdsForUnit: (unitId) =>
        freshScopeMembers(unitId),
      accessRestrictionsForUnit: pluginAccessRestrictionsReader({
        pluginId, restrictions: accessRestrictions,
        enabledFor: unitId => scopeSettings.isEnabled(pluginId, unitId)
      }),
      newcomerGuideFor: newcomerGuideFor(pluginId),
      privateTextReceipt: pluginTextReceipt(prisma, config.RUNTIME_BINDING_ID, pluginId),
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
        workflowTransport: createPluginWorkflowTransport(transport, groupManager),
        communityOperations: pluginCommunityOperations
      }
    };
    return { ...context, ...hostPollsFor(plugin) };
  };
  // Core API 0.3.74: how each scope is set up, for plugins writing member news (Bot News' AI drafts).
  const communitySetup: CommunitySetupSources = {
    // WABP's own archive site, or one a separate service runs (the deployment's integration).
    archiveSite: !chatArchiveWebConfig ? undefined : chatArchiveWebConfig.mode === 'native' ? 'wabp' : 'separate',
    archiveWebsiteServes: async (unitId) => (await archiveAccess(unitId, 'browserLinks')).allowed,
    assistantAudience: async (unitId) => {
      if (!assistantManifest || !await scopeSettings.isEnabled(assistantManifest.pluginId, unitId)) return 'off';
      const assistant = parseAssistantConfig((await scopeSettings.resolveConfig(assistantManifest.pluginId, unitId)).config);
      return !assistant.enabled ? 'off' : assistant.access.allowScopeMemberMentions ? 'members' : 'staff';
    }
  };
  const pluginExternalActionRegistrationContextFor = (
    plugin: (typeof loadedPlugins)[number]
  ): PluginExternalActionRegistrationContext => {
    const shared = pluginServiceRegistrationContextFor(plugin);
    return {
      ...shared,
      releaseContext: scopedReleaseContext(pluginManager, prisma, process.env.WABP_RELEASE_SOURCE_COMMIT, communitySetup),
      whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID,
      runtimeBindingId: config.RUNTIME_BINDING_ID,
      flowEngine: scopedFlowEngine(flowEngine, plugin.manifest.pluginId),
      operator: createPluginOperatorCapabilities({ db: prisma, accountId: config.WHATSAPP_ACCOUNT_ID,
        manifest: plugin.manifest, scopeResolver: pluginScopeResolver, archive: chatArchiveExporter,
        canReadArchive,
        actions: pluginActionExecutor, transport, groupParticipants: pluginGroupParticipants, getCurrentBotIdentityId: () => currentBotIdentityId,
        crewWorkers: () => crewWorkersOf(prisma, config.RUNTIME_BINDING_ID) }),
      commandContext: () => pluginCommandContextFor(plugin, assistantTools),
      runtimeContext: () => pluginEventDispatcher.runtimeContextForPlugin(plugin.manifest.pluginId),
      contacts: createPluginContactCapabilities({
        db: prisma, crewDb: prisma, bindingId: config.RUNTIME_BINDING_ID, accountId: config.WHATSAPP_ACCOUNT_ID, manifest: plugin.manifest,
      sourceEnabled: sourceContactSyncEnabled,
        scopes: pluginScopeResolver, transport, actions: pluginActionExecutor,
        enabledFor: unitId => scopeSettings.isEnabled(plugin.manifest.pluginId, unitId),
        resolve: wid => identityAddresses.resolveStableIdentity(wid),
      contactLookupAddresses: identity => identityAddresses.contactLookupAddresses(identity)
      }),
      sendText: (chatId, text, options) => transport.sendText(chatId, text, options),
      deleteMessage: (messageId) => transport.deleteMessage(messageId),
      probeCommunitySubgroupLink: async (input) => {
        const evidence = [];
        for (const participant of input.requiredParticipants) {
          const resolved = await identityAddresses.resolveGroupParticipantEvidenceByIdentityId(participant.identityId);
          identityAddresses.correlateGroupParticipantEvidence([resolved], { jid: participant.participantWid });
          evidence.push(resolved);
        }
        return transport.probeCommunitySubgroupLink(input.subgroupChatId, input.parentCommunityJid, evidence);
      },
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
    const durableFunctions = plugin.registerDurable?.(pluginServiceRegistrationContextFor(plugin));
    if (durableFunctions) registerPluginDurableFunctions(plugin.manifest.pluginId, durableFunctions);
    pluginServiceRegistry.register(plugin, plugin.registerServices?.(pluginServiceRegistrationContextFor(plugin)));
    pluginExternalActionRegistry.register(
      plugin,
      plugin.registerExternalActions?.(pluginExternalActionRegistrationContextFor(plugin))
    );
  }
  assistantTools.push(...pluginServiceRegistry.assistantReads());
  assistantTools.push(...loadedPlugins.flatMap((plugin) =>
    plugin.registerAssistantTools?.(pluginCommandContextFor(plugin, [])) ?? []
  ));

  if (conversation && assistantManifest) flowEngine.enableChoiceHelp(conversation.createAssistantFlowChoiceHelp({
    appConfig: conversationConfig,
    store: assistantEphemeralStore,
    mentionsBot: messageMentionsCrew,
    authorize: async (input) => {
      const session = input.sessionId ? await flowEngine.getSessionSnapshot(input.sessionId) : undefined;
      if (input.sessionId && (!session || session.status !== 'ACTIVE' || session.identityId !== input.actorIdentityId
        || (input.stepId && session.state.currentStepId !== input.stepId) || session.expiresAt <= new Date())) return undefined;
      const originChat = input.message.context === 'group' ? input.chatId : session?.originChatId;
      const scopes = originChat?.endsWith('@g.us') ? await pluginScopeResolver.resolveGroupScopes(originChat) : [];
      const group = session?.unitId ? scopes.find(entry => entry.unitId === session.unitId)
        : scopes.length === 1 ? scopes[0] : undefined;
      const unitId = session?.unitId ?? group?.unitId;
      if (!unitId || !await scopeSettings.isEnabled(assistantManifest.pluginId, unitId)) return undefined;
      const settings = parseAssistantConfig((await scopeSettings.resolveConfig(assistantManifest.pluginId, unitId, input.actorIdentityId)).config);
      if (!settings.enabled) return undefined;
      const permission = await conversation.explainManagedAssistantAccess({
        actorIdentityId: input.actorIdentityId, unitId, groupId: group?.groupId, groupWid: group?.groupWid,
        config: settings, explainPermission: explainPluginPermission
      });
      if (!permission.allowed) return undefined;
      const locale = await i18n.resolveLocale({ message: input.message, unitId });
      return { unitId, groupId: group?.groupId, groupWid: group?.groupWid, config: settings, locale: locale.locale };
    },
    deliver: async (input, scope, text, actions) => {
      if (actions.length) await pluginActionExecutor.executeMany({
        pluginId: assistantManifest.pluginId, manifest: assistantManifest, unitId: scope.unitId,
        groupId: scope.groupId, groupWid: scope.groupWid, actorIdentityId: input.actorIdentityId,
        deliveryClass: OutboxDeliveryClass.INTERACTIVE, actions
      });
      await transport.sendText(input.chatId, text, {
        ...assistantReplyQuoteOptions(input.message, 'assistant.flow.help'),
        idempotencyKey: `assistant-flow-help:${input.message.id}`
      });
    }
  }));

  registerHelpCommand(router, {
    catalog: assistantCatalog,
    explainPermission: (input) => pluginPolicy.explainIdentity(input),
    hasCurrentManagedGroupMembership: (input) =>
      identityAccess.hasCurrentManagedGroupMembershipForIdentity({
        identityId: input.actorIdentityId,
        ...(input.unitId ? { unitId: input.unitId } : {}),
        ...(input.groupId ? { groupId: input.groupId } : {}),
        ...(input.groupWid ? { groupWid: input.groupWid } : {}),
        ...(input.mode ? { mode: input.mode } : {})
      }),
    privateManagedTargetResolver,
    presentNavigation: (input) => helpNavigationPrompt.start(input),
    resolveScopedTranslation: async ({ context, unitId }) => {
      const locale = await i18n.resolveLocale({
        message: context.message,
        actor: context.actor,
        unitId
      });
      return {
        locale: locale.locale,
        t: i18n.translator(locale.locale, locale.languagePackSubjects)
      };
    },
    resolveNaturalLanguageHelp: async (input) => {
      if (!conversation || !assistantManifest) return undefined;
      const unitId = input.target.unitId;
      const actor = input.context.actor;
      if (!unitId || !actor) {
        return undefined;
      }
      const actorAddress = requireStableIdentityAddress(actor);
      if (!(await scopeSettings.isEnabled(assistantManifest.pluginId, unitId))) {
        return undefined;
      }
      const assistantConfig = parseAssistantConfig(
        (await scopeSettings.resolveConfig(
          assistantManifest.pluginId,
          unitId,
          actorAddress.identityId
        )).config
      );
      if (input.query.trim().length > assistantConfig.maxQuestionLength) {
        return undefined;
      }
      const result = await conversation.askAssistantHelp({
        message: input.context.message,
        actor,
        unitId,
        ...(input.target.groupId ? { groupId: input.target.groupId } : {}),
        ...(input.target.groupWid ? { groupWid: input.target.groupWid } : {}),
        ...(input.context.managementMode ? { managementMode: input.context.managementMode } : {}),
        plane: 'managed_group',
        invocation: 'direct',
        chatSurface: input.target.surface,
        query: input.query,
        snapshot: input.snapshot,
        config: assistantConfig,
        runtime: {
          config: conversationConfig,
          ephemeralStore: assistantEphemeralStore,
          explainPermission: explainPluginPermission,
          runRegistry: assistantRunRegistry,
          resolveLocale: (localeInput) => i18n.resolveLocale(localeInput),
          resolveUnitLocale: (unitId) => i18n.resolveUnitLocale(unitId),
          translateResolvedLocale: (locale) => i18n.translator(locale.locale, locale.languagePackSubjects)
        }
      });
      if (result.pluginActions.length > 0) {
        await pluginActionExecutor.executeMany({
          pluginId: assistantManifest.pluginId,
          manifest: assistantManifest,
          unitId,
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

  const memberSubscriptions = new MemberSubscriptions({ plugins: pluginManager, services: pluginServiceRegistry,
    targets: privateManagedTargetResolver,
    isMember: async (unitId, actor) => identityAddresses.isParticipantInRoster(actor, await freshParticipants(unitId)),
    memberScope: (unitId, id) => pluginScopeResolver.memberUnitFor(unitId, s => scopeSettings.isEnabled(id, s)) });
  registerSubscriptions(router, memberSubscriptions, input => helpNavigationPrompt.start(input));
  registerChatArchiveCommands(router, {
    options: archiveCourier({ plugins: pluginManager, actions: pluginExternalActionRegistry,
      explainAccess: input => pluginPolicy.explainIdentity(input),
      webChats: async (id, choices) => {
        if (!chatArchiveWeb) return {};
        const enabled = [];
        for (const choice of choices) {
          if ((await archiveAccess(choice.unitId, 'browserLinks')).allowed) enabled.push(choice);
        }
        const available = await chatArchiveWeb.service.navigationChats(id, enabled);
        return Object.fromEntries(Object.entries(available).map(([scope, chats]) => [scope, Object.keys(chats)]));
      },
      webLink: async (unitId, chatId, wid, id, purpose) => {
        if (!chatArchiveWeb || !chatArchiveWebConfig || !await canReadArchive(wid, chatId)) return undefined;
        if (purpose === 'menu' && !(await archiveAccess(unitId, 'browserLinks')).allowed) return undefined;
        const available = await chatArchiveWeb.service.navigationChats(id, [{ unitId, chatIds: [chatId] }]);
        const internalId = available[unitId]?.[chatId];
        if (!internalId) return undefined;
        // WABP's own site: the link also signs this member in, once, for a few minutes.
        return chatArchiveWebConfig.mode === 'native'
          ? mintArchiveSignInLink(prisma, { identityId: id, runtimeBindingId: config.RUNTIME_BINDING_ID,
            publicUrl: chatArchiveWebConfig.publicUrl, unitId, chatId: internalId })
          : chatArchiveNavigationUrl(chatArchiveWebConfig.publicUrl, unitId, internalId);
      } }),
    notice: chatArchiveNotice,
    archive: chatArchive,
    access: chatArchiveAccess,
    exporter: chatArchiveExporter,
    runtimeConfig,
    config,
    flowEngine,
    audit: new PrismaAuditLogger(prisma)
  });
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
  const registeredCommands = router.listCommands();
  // The host's own help must be complete. A plugin's stale help or operation metadata only makes its help and
  // operation descriptions incomplete: report it and keep the runtime (and every other plugin) running.
  const helpProblems = collectHelpCoverageProblems(registeredCommands, loadedPluginManifests);
  if (helpProblems.core.length) throw new Error(formatHelpCoverageProblems(helpProblems.core));
  const operationProblems = collectCommandOperationProblems(registeredCommands, loadedPluginManifests);
  for (const pluginId of new Set([...helpProblems.plugins.keys(), ...operationProblems.keys()])) {
    logger.error({ pluginId, problems: [...(helpProblems.plugins.get(pluginId) ?? []), ...(operationProblems.get(pluginId) ?? [])] },
      'Plugin command metadata is stale; its help may be incomplete until the plugin is updated');
  }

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
      if (stagingWorker) await pluginManager.prepareSourceBackedDatabases();
      const ownedDataReconciliation = await reconcilePluginOwnedDataAtRuntimeStartup({
        db: prisma,
        transport,
        whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID,
        consumerKey: activePluginRuntime.snapshot().consumerKey,
        processInstanceId: activePluginRuntime.snapshot().processInstanceId
      });
      logger.info(ownedDataReconciliation, 'Plugin-owned data startup reconciliation completed');
      await pluginEventDispatcher.initialize();
      if (!stagingWorker) {
        const recoveredInteractiveBurst = await outbox.recoverDeliveryFairness();
        const startupRecovery = await recoverStartupJobs(
          queue,
          outboxQueue,
          outbox,
          prisma,
          config.RUNTIME_BINDING_ID,
          assistantContinuationQueue
        );
        logger.info({ recoveredInteractiveBurst }, 'Outbox delivery fairness state recovered');
        logger.info(startupRecovery, 'Startup job recovery completed');
      }
      if (!stagingWorker) await recoverPendingObjectStateArchiveUpdates('post-start');
      startObjectStateArchiveRecoveryTimer();
      if (conversation) assistantArchiveLearner.start();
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
  const operateMessage: Operate = async (message, receivedAt, trackedInput) => {
    let readReceiptCandidate: ReadReceiptCandidate | undefined;
    const run = async () => statisticsContext.run(await statisticsTrafficFor(config.RUNTIME_BINDING_ID,
            message.chatId, message.authorWid ?? message.senderWid, message.timestamp), async () => {
            // Receipt and archive admission stay live. Restricted senders must not start plugin work.
            if (await automationHold(prisma, config.WHATSAPP_ACCOUNT_ID)) return;
            interactiveMessageOperations += 1;
            try {
            if (conversation) await rememberOutboundAssistantThreadMessage({
              store: assistantThreadStore,
              message,
              source: 'self_message'
            }).catch((error) => {
              logger.debug({ error, messageId: message.id, chatId: message.chatId }, 'Unable to remember outbound assistant quote-thread message');
            });
            const actor = await resolveMessageActor(message, identityAddresses, transport);
            const actorMessage = messageWithActor(message, actor);
            const tracked = liveInput.getStore();
            if (tracked) tracked.actorId = actor.identityAddress.identityId;
            const actorAddress = requireStableIdentityAddress(actor);
            const dispatchIndependent = (groupProfile?: string) => dispatchConversation({
              db: prisma, accountId: config.WHATSAPP_ACCOUNT_ID, bindingId: config.RUNTIME_BINDING_ID,
              plugins: loadedPlugins, ...(directAssistant ? { directAssistant } : {}), message: actorMessage, actorId: actorAddress.identityId, selfId: currentBotIdentityId,
              peer: async chatId => (await identityAddresses.resolveStableIdentity(chatId)).identityId,
              origins: botSendOrigins, transport, contexts: privateContexts, groupProfile,
              ownsGroupWork: async (pluginId, channelUnitId) => {
                if (!channelUnitId && await commandsLeftToAnotherBot(prisma, { runtimeBindingId: config.RUNTIME_BINDING_ID, chatId: actorMessage.chatId })) return false;
                return await crewWork.decide({ chatId: actorMessage.chatId, workKey: crewMessageWorkKey('command', actorMessage),
                  pluginId, channelUnitId, paceClass: 'groupMessage' }) !== 'theirs';
              },
              translator: async () => {
                const locale = await i18n.resolveLocale({ message: actorMessage, actor });
                return i18n.translator(locale.locale, locale.languagePackSubjects);
              }
            });
            if (actorMessage.fromMe) {
              await dispatchIndependent();
              return;
            }
            const profileId = await servingProfile(actorMessage, actorAddress.identityId);
            if (!profileId && actorMessage.context === 'group') return;
            if (profileId && actorMessage.context !== 'group') {
              const profile = await prisma.unitProfile.findUnique({where:{profileId},select:{unit:{select:{authority:true}}}});
              readReceiptCandidate = {message:actorMessage,sendReceipt:!!profile?.unit.authority?.privateReadReceipts};
            }
            const routeText = () => routeReplyOrCommand({
              message: actorMessage,
              actor,
              commandRouter: router,
              flowLookup: flowEngine,
              transport,
              flowTranslator: async ({ message: flowMessage, actor: flowActor }) => {
                const locale = await i18n.resolveLocale({ message: flowMessage, actor: flowActor });
                return i18n.translator(locale.locale, locale.languagePackSubjects);
              },
              outbox,
              queue,
              pluginActionExecutor,
              pluginManifests: loadedPluginManifests,
              privateManagedTargetFlow,
              answerContinuation: (body, identity, chatId, received, sent) => continuations.answer(body, identity, chatId, received, sent),
              routeGroupCommand: (message, command, run) => {
                const registered = router.groupRecoveryCommand(command);
                const reference = registered && operationalArchiveReference(message, receivedAt);
                return assignments.command(message.chatId, router.pluginOfCommand(command), crewMessageWorkKey('command', message), run,
                  registered && reference ? { kind: 'command', ...registered, ...reference } : undefined);
              },
              leaveCommandToAnotherBot: async (groupMessage, command) => {
                try {
                  const left = await commandsLeftToAnotherBot(prisma, { runtimeBindingId: config.RUNTIME_BINDING_ID, chatId: groupMessage.chatId });
                  if (left) logger.debug({ messageId: groupMessage.id, chatId: groupMessage.chatId }, 'Left a group command to the bot that manages the group');
                  if (left) return true;
                  // Bot Profiles v2: crew bots acting in this chat answer a command once, by the crew's distribution.
                  const decision = await crewWork.decide({ chatId: groupMessage.chatId, workKey: crewMessageWorkKey('command', groupMessage),
                    pluginId: router.pluginOfCommand(command), paceClass: 'groupMessage' });
                  if (decision === 'theirs') logger.debug({ messageId: groupMessage.id, chatId: groupMessage.chatId }, 'Left a group command to another crew bot');
                  return decision === 'theirs';
                } catch (error) {
                  logger.warn({ error, chatId: groupMessage.chatId }, 'Could not resolve command ownership. Deferring the command.');
                  throw error;
                }
              },
              textFallback: ({ message, actor: fallbackActor, text }) =>
                handlePrivateAssistantFallback({ message, actor: fallbackActor, text }),
              receivedAt
            });
            if (tracked?.previous) {
              const prior = tracked.previous;
              if (!profileId || prior.actorId !== actorAddress.identityId) return;
              const notice = async () => {
                if (actorMessage.context !== 'private') return;
                const { locale } = await i18n.resolveLocale({ message: actorMessage, actor });
                const suggestion = prior.namespace && ['edit', 'status'].map(name => '/' + prior.namespace + ' ' + name)
                  .find(text => router.listCommands().some(c => '/' + c.namespace + ' ' + c.subcommand === text));
                const text = locale.startsWith('pt')
                  ? 'Não consegui aplicar a edição. Verifica o resultado anterior antes de enviares um novo pedido.'
                  : 'I couldn’t apply that edit. Check the previous result before sending a new request.';
                await transport.sendText(actorMessage.chatId, suggestion ? text + '\n' + suggestion : text);
              };
              const command = parseCommand(actorMessage.body);
              if (prior.sessionId && prior.route === 'consumed') {
                if (command || !await flowEngine.correctAnswer(actorMessage, { actor }, prior)) return notice();
                tracked.sessionId = prior.sessionId;
                tracked.replaced = true;
                return;
              }
              if (!command || !router.recognizes(command)) return;
              if (prior.route === 'consumed') return;
              if (prior.route === 'command' || prior.sessionId) {
                if (!await flowEngine.withdrawCommand(prior, actorAddress.identityId)) return notice();
              } else if (await flowEngine.hasActiveFlow(actorMessage, { actor })) return notice();
              if (prior.route === 'assistant' || actorMessage.context === 'group') {
                const proposal = await withdrawProposal(prisma, config.RUNTIME_BINDING_ID, actorAddress.identityId,
                  actorMessage.chatId, prior.id);
                if (proposal === 'blocked') return notice();
              }
              // Never broadcast an edit to passive plugin hooks or let it vote on a newer prompt.
              tracked.replaced = true;
              return routeText();
            }
            await routeIncomingInteraction({
              message: actorMessage, flowLookup: flowEngine, transport,
              botOwnMessage: actorMessage.fromMe,
              resolveTranslator: async () => {
                const locale = await i18n.resolveLocale({ message: actorMessage, actor });
                return i18n.translator(locale.locale, locale.languagePackSubjects);
              },
              dispatchPromptLock: lock => dispatchFlowPromptLock(lock),
              onUnclaimed: async (kind) => {
            if (kind === 'ordinary' && await dispatchIndependent(profileId ?? undefined)) return;
            if (!profileId) return;
            const normalizedBody = kind === 'ordinary' ? actorMessage.body.trim().toLowerCase() : '';
            if (kind === 'ordinary' && await handleCancelCommand(actorMessage, actor)) {
              return;
            }
            if (['back', 'skip', 'keep'].includes(coreFlowControlCommand(normalizedBody) ?? '')) {
              const locale = await i18n.resolveLocale({
                message: actorMessage,
                actor
              });
              const t = i18n.translator(locale.locale, locale.languagePackSubjects);
              if (await flowEngine.handleNavigationCommand(actorMessage, { actor, t })) {
                return;
              }
            }

            if (actorMessage.context === 'group') {
              await groupManager.ensureCommunityInheritanceForGroup(actorMessage.chatId, transport);
              // Bookkeeping for access checks: a failure is logged, never the end of the message (or the process).
              await identityAccess.rememberManagedGroupParticipantForIdentity({
                identityId: actorAddress.identityId,
                chatId: actorMessage.chatId
              }).catch((error: unknown) => {
                logger.warn({ error: describeRuntimeError(error), chatId: actorMessage.chatId, messageId: actorMessage.id },
                  'Could not record the sender as a current group member');
              });
              // Whether it addresses the crew is settled here, before any crew bot claims the work (crewAddressing.ts).
              const addressing = await resolveCrewAddressing(actorMessage);
              const isQuoteReplyToBot = addressing ? addressing.isQuoteReplyToBot : actorMessage.replyTo
                ? await messageLedger.isKnownBotMessage({
                    waMsgId: actorMessage.replyTo.messageId,
                    chatId: actorMessage.chatId
                  })
                : false;
              if (conversation) assistantAmbientStore.remember(actorMessage, actorAddress.identityId);
              await pluginEventDispatcher.dispatchMessage({
                message: actorMessage,
                actorWid: actor.wid,
                isCommandLike: kind === 'ordinary' && !isAttachmentMessage(actorMessage) && normalizedBody.startsWith('/'),
                mentionsBot: addressing ? addressing.mentionsBot : await messageMentionsCurrentBot(actorMessage),
                isQuoteReplyToBot,
                ...(addressing ? { crewAddressing: addressing } : {}),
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
                isCommandLike: kind === 'ordinary' && !isAttachmentMessage(actorMessage) && normalizedBody.startsWith('/'),
                mentionsBot: await messageMentionsCurrentBot(actorMessage),
                isQuoteReplyToBot,
                ...(currentBotIdentityId ? { botIdentityId: currentBotIdentityId } : {}),
                receivedAt
              });
            }

            if (kind === 'structured') return;
            await routeText();
              }
            });
            } finally {
              interactiveMessageOperations -= 1;
            }
          });
    if (trackedInput) await liveInput.run(trackedInput, run);
    else await run();
    return { receipt: readReceiptCandidate, tracked: trackedInput };
  };
  workerChannel?.handle('operate', operateMessage);
  try {
    if (workerChannel) {
      await server.listen({ host: '127.0.0.1', port: 0 });
      const address = server.server.address();
      if (!address || typeof address === 'string') throw new Error('Missing worker listener');
      await workerChannel.call('listen', address.port);
    } else await server.listen({ host: config.APP_HOST, port: config.APP_PORT });
    logger.info({ url: `${config.APP_BASE_URL}/health` }, 'HTTP server started');
    await transport.start(inboundIngress.wrap({
      onQrCode: async (qr) => {
        runtimeStatus.whatsappReady = false;
        runtimeStatus.state = 'starting';
        runtimeStatus.qrCode = qr;
        delete runtimeStatus.lastError;
        await updateRuntimeWhatsAppSession(qrSessionUpdate(qr));
      },
      onPairingCode: async (code, providerId) => {
        const receivedAt = new Date();
        const expiresAt = new Date(receivedAt.getTime() + config.WA_PAIRING_CODE_INTERVAL_MS);
        runtimeStatus.whatsappReady = false;
        runtimeStatus.state = 'starting';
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
          state: WhatsAppSessionState.PAIRING_CODE_WAITING,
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
        chatOrganizationSeed.cancel();
        currentBotWid = undefined;
        currentBotIdentityId = undefined;
        runtimeStatus.whatsappReady = false;
        runtimeStatus.state = 'disconnected';
        runtimeStatus.lastDisconnectedAt = new Date().toISOString();
        runtimeStatus.lastError = reason;
        delete runtimeStatus.botWid;
        // Preserve the first provider reason even if a reconnect, QR event or
        // container replacement overwrites the mutable session status.
        await prisma.auditLog.create({
          data: {
            action: 'whatsapp.transport.disconnected',
            targetJson: {
              whatsAppSessionId: config.WHATSAPP_SESSION_ID,
              runtimeBindingId: config.RUNTIME_BINDING_ID,
              providerId: WHATSAPP_CONNECTION_PROVIDER_ID
            },
            metadataJson: { reason: String(reason).slice(0, 1024) }
          }
        }).catch((error) => logger.warn({ error: describeRuntimeError(error) }, 'Failed to audit WhatsApp disconnection'));
        await updateRuntimeWhatsAppSession({
          state: WhatsAppSessionState.DISCONNECTED,
          disconnectedAt: new Date(),
          lastError: reason,
          qrCodeJson: Prisma.JsonNull,
          pairingCodeJson: Prisma.JsonNull
        });
        stopGroupStateRefreshTimer();
      },
      onMessage: observation => admitMessage(observation, operateMessage),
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
          chatEvents.publish(archiveResult.chatId, 'message');
          if (vote.fromMe === true) chatEvents.publish(archiveResult.chatId, 'message-state');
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
        if (await sensitiveMessages.isSuppressed(update.sourceWaMsgId)
          || await sensitiveMessages.isSuppressed(update.targetWaMsgId)) return;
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
        await observeFlowEventRsvp(prisma, config.RUNTIME_BINDING_ID, identityAddresses, update);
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
          chatEvents.publish(archiveResult.chatId, 'message');
          await acknowledgeArchivedObjectStateUpdate(archiveResult.sourceWaMsgId, update.payload.kind);
        }
      },
      onParticipantChange: async (event) => {
        await recordSelfMembership(event).catch(error => {
          logger.warn({ eventId: event.id, error }, 'Could not record account group membership');
        });
        await groupManager.ensureCommunityInheritanceForGroup(event.chatId, transport);
        if (event.action === 'membership_request') await groupManager.prepareMembershipRequest(event.chatId, transport);
        // A leave followed by a rapid rejoin may be invisible in the next complete roster.
        if ((event.action === 'remove' || event.action === 'leave') && event.affectedWids.length) {
          const affected = await identityAddresses.resolvePersistedStableIdentities(event.affectedWids, undefined, { skipConflicts: true });
          const endedAt = new Date();
          await prisma.communityMembershipInterval.updateMany({
            where: { runtimeBindingId: config.RUNTIME_BINDING_ID, chatId: event.chatId, endedAt: null,
              identityId: { in: affected.map(row => row.resolution.identityId) }, startedAt: { lte: endedAt } },
            data: { endedAt }
          });
        }
        await syncParticipantChangeMembership(event);
        await markGroupNewcomers(event);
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
    clearInterval(readTimer);
    clearInterval(crewReclaimTimer);
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    runtimeDraining = true;
    clearInterval(conversationAvatarTimer);
    if (presentationTimer) clearInterval(presentationTimer);
    void (async () => {
      let drainAcknowledged = false;
      // Crew members waiting for their restart turn must not count on this bot from now on (never holding up the drain).
      await Promise.race([
        crewRoleReadiness.stop(),
        new Promise<void>((resolve) => { setTimeout(resolve, 2_000).unref?.(); })
      ]).catch((error) => {
        logger.warn({ error: describeRuntimeError(error) }, 'Failed to record that this bot no longer serves its crew roles');
      });
      try {
        await activePluginRuntime.markDraining();
        drainAcknowledged = true;
      } catch (error) {
        logger.warn({ error: describeRuntimeError(error) }, 'Failed to mark plugin runtime draining');
      }
      try {
        stopGroupStateRefreshTimer();
        stopObjectStateArchiveRecoveryTimer();
        if (conversation) await assistantArchiveLearner.stop();
        const inboundDrained = inboundIngress.beginDrain();
        await Promise.all([server.close(), inboundDrained]);
        await groupStateRefreshInFlight;
        // Readiness and refresh ingress are now fenced and drained, so the
        // embedded worker reference is stable and cannot be recreated after
        // this close.
        await worker?.close();
        await assistantWorker?.close();
        await outboxWorker?.close();
        chatOrganizationSeed.cancel();
        await transport.stop();
        await chatOrganizationSeed.settled();
        await stopCrewContactDelivery?.();
        await pluginEventDispatcher?.shutdown();
        await queue.close();
        await assistantContinuationQueue.close();
        await outboxQueue.close();
        await crewWorkQueues.close();
        clearInterval(durablePruneTimer);
        await shutdownDurableJobs();
        await actionIntents.close?.();
        await crewGroupPace.close();
        await crewGroupCooldown.close();
        await pluginEphemeralStores.close();
        chatEvents.close();
        await botSendOrigins.close();
        await arrivalRequests.close();
        for (const registry of pluginDatabaseRegistries) {
          registry.closeAll();
        }
        if (drainAcknowledged) {
          await activePluginRuntime.markStopped();
        }
      } catch (error) {
        logger.warn({ error: describeRuntimeError(error) }, 'Plugin runtime shutdown did not reach a durable stopped acknowledgement');
      } finally {
        await exitAfterDisconnect(prisma, 0);
      }
    })();
  };

  crewRoleReadiness.start(2_000, (error) => {
    logger.warn({ error: describeRuntimeError(error) }, 'Failed to record whether this bot can serve its crew roles');
  });
  activePluginRuntime.startMonitor(() => shutdown(), {
    mayRecycle: (desired) => crewRecycleTurn.decide(desired.revision)
  });

  // The drain is the only stop handler: library listeners (Prisma's binary engine kills its query engine on
  // the first SIGTERM) are removed, and a repeated signal is ignored by shutdown() instead of killing the
  // process. See stopSignals.ts.
  takeOverStopSignals(shutdown);
}

void main().catch(async (error) => {
  if (startupPluginRuntimeActivation?.snapshot().state === PluginRuntimeActivationState.LOADING) {
    await startupPluginRuntimeActivation.markFailed(error).catch((activationError) => {
      logger.warn({ error: activationError }, 'Failed to record plugin runtime activation failure');
    });
  }
  logger.error({ error: describeRuntimeError(error) }, 'Application failed');
  await exitAfterDisconnect(prisma, 1);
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
    unitId: z.string().trim().min(1).optional(),
    autoSendInviteV4: z.boolean().optional()
  }).strict(),
  communityChildCreate: z.object({
    title: z.string().trim().min(1),
    creatorParticipantIdentityId: z.string().trim().min(1),
    participantWids: z.array(z.string().trim().min(1)).default([]),
    parentCommunityChatId: runtimeGroupChatIdSchema,
    visibility: z.enum(['visible', 'hidden']).optional(),
    unitId: z.string().trim().min(1).optional()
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
  groupScopeLink: z.object({
    unitId: z.string().trim().min(1),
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
  ownerSession: z.object({
    sessionId: z.string().trim().min(1)
  })
};

function createRuntimeAdminActions(input: {
  groupSnapshots: GroupSnapshotCache;
  chatState: ChatStateStore;
  chatEvents: ChatEventPublisher;
  groups: GroupManager;
  accounts: AccountManager;
  accountSession: AccountSessionBinding;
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
  currentBotIdentityId: () => string | undefined;
  audit: PrismaAuditLogger;
  queue: ReturnType<typeof createJobQueue>;
  pluginExternalActions: PluginExternalActionRegistry;
  archivedStickerSend: ArchivedStickerHost;
  runGroupDismantle(input: {
    chatId: string;
    unitId?: string | undefined;
    source: PluginGroupDismantleSource;
  }): Promise<DismantleManagedGroupResult>;
  runCommunityDismantle(input: {
    chatId: string;
    unitId?: string | undefined;
    source: PluginGroupDismantleSource;
  }): Promise<DismantleManagedGroupResult>;
  markWhatsappUnpaired: () => void;
}): RuntimeAdminActionRegistry {
  const pendingMessages = new Set<string>();
  return {
    async execute(actionId, body, onProgress) {
      switch (actionId) {
        case 'operator.capabilities': {
          const {chatId} = z.object({chatId:operatorChatIdSchema}).parse(body);
          const group = await operatorGroupCapabilities(input.transport, chatId);
          const mentionOptions=group?.botIsMember ? (await input.transport.getGroupParticipants(chatId)).map(member=>({value:member.wid,label:member.displayName || member.wid})) : [];
          const status=await input.transport.getTransportStatus?.();
          const supports=(method:string)=>status?status.components.some(component=>component.state!=='unavailable'&&component.capabilities?.includes(method)):typeof (input.transport as unknown as Record<string,unknown>)[method]==='function';
          const chatControls=operatorChatControlsForStatus(status,supports);
          const messageKinds=['text','media','document','sticker','poll',...(supports('sendScheduledEvent')?['event']:[]),...(input.transport.sendStickerPack ? ['sticker-pack'] : []),...(input.transport.operateChat ? ['location','contacts'] : [])];
          const nativeProviders = (status?.components ?? []).filter(component => component.state !== 'unavailable' && (component.ready || component.state === 'idle')).map(component => ({providerId:component.providerId,ready:component.ready,methods:component.capabilities ?? []}));
          const quickReplies = supports('listQuickReplies') && status?.components.some(component =>
            component.accountFeatures?.quickReplies === true);
          return {nativeProviders,mentionOptions,quickReplies,refreshIntervalMs:5000,contactControls:operatorContactControls,chatControls,messageActions:chatControls.map(control=>control.id),groupControls:group?.canApproveMembers ? operatorGroupControls : [],canSend:group?.canSend ?? true,group,contactActions:Boolean(input.transport.operateContact),chatActions:supports('operateChat'),messageKinds,attachmentControls:operatorAttachmentControls.filter(control=>messageKinds.includes(control.messageKind))};
        }
        case 'operator.quickReplies': {
          if (!input.transport.listQuickReplies) throw httpError(501, 'Quick replies are unavailable.');
          return input.transport.listQuickReplies();
        }
        case 'operator.favoriteStickers': {
          const {offset}=z.object({offset:z.number().int().min(0).default(0)}).parse(body);
          if(!input.transport.listFavoriteStickers)throw new Error('Sticker favourites are unavailable.');
          return input.transport.listFavoriteStickers(offset);
        }
        case 'operator.favoriteStickerImage': {
          const {id}=z.object({id:z.string().regex(/^[a-f0-9]{64}$/)}).parse(body);
          if(!input.transport.getFavoriteSticker)throw new Error('Sticker favourites are unavailable.');
          const media=await input.transport.getFavoriteSticker(id);
          return {mimeType:media.mimeType,filename:media.filename ?? 'sticker.webp',sha256:favoriteStickerHash('sha256').update(media.buffer).digest('hex'),bodyBase64:media.buffer.toString('base64')};
        }
        case 'operator.groupJoin': {
          const {inviteLink}=operatorGroupJoinSchema.pick({inviteLink:true}).parse(body);
          if(!input.transport.joinGroupByInvite)throw new Error('Native invite-link joining is unavailable.');
          return input.transport.joinGroupByInvite(inviteLink);
        }
        case 'operator.nativeAccount': {
          const operation = nativeAccountOperation.parse(body);
          if (!input.transport.operateNativeAccount) throw httpError(501, 'Native account operations are unavailable.');
          return input.transport.operateNativeAccount(operation);
        }
        case 'operator.presenceRead':
        case 'operator.presenceSubscribe': {
          const { chatId } = z.object({ chatId: operatorChatIdSchema }).parse(body);
          const isGroup = chatId.endsWith('@g.us');
          const identity = isGroup ? undefined : await input.identityAddresses.savedConversation(chatId);
          const addresses = identity?.addresses ?? [chatId];
          if (actionId === 'operator.presenceSubscribe') {
            if (isGroup || !input.transport.subscribeChatPresence) return {};
            await input.chatState.presence.subscribe(addresses, () => input.transport.subscribeChatPresence!(identity?.deliveryChatId ?? chatId));
            return {};
          }
          const presence = input.chatState.presence.read(addresses);
          if (!isGroup || !presence.length) return presence;
          const names = new Map((await input.identityAddresses.resolvePersistedStableIdentities(
            presence.map(value => value.participant), 'whatsmeow', { skipConflicts: true }
          )).map(match => [match.wid, match.resolution.displayName]));
          return presence.map(value => ({ ...value, name: names.get(value.participant) }));
        }
        case 'operator.composerPresence': {
          const { chatId, kind } = z.object({ chatId: operatorChatIdSchema, kind: composerPresenceKind }).parse(body);
          await sendComposerPresence(input, chatId, kind);
          return {};
        }
        case 'operator.canSend': {
          const {chatId} = z.object({chatId:operatorChatIdSchema}).parse(body);
          if (chatId.endsWith('@g.us') && !(await input.transport.getGroupCapabilities(chatId)).canSend) {
            throw new Error('This WhatsApp account cannot send messages to this group.');
          }
          return { allowed: true, supportsRequiredQuotes: true };
        }
        case 'operator.contact': {
          const {chatId,operation} = z.object({chatId:operatorChatIdSchema,operation:contactOperationSchema}).parse(body);
          if(chatId.endsWith('@g.us')) throw new Error('Choose an individual contact.');
          if (operation.kind === 'business-catalog') {
            if (!input.transport.getBusinessCatalog) throw httpError(501, 'The business catalog provider is unavailable.');
            return input.transport.getBusinessCatalog(chatId, operation.cursor);
          }
          if (operation.kind === 'save' || operation.kind === 'edit-address-book') {
            if (operation.kind === 'save') {
              await input.transport.saveContactToAddressBook(chatId, operation.name);
            } else {
              const name = [operation.firstName, operation.lastName].filter(Boolean).join(' ');
              await input.transport.saveContactToAddressBook(chatId, name, {
                firstName: operation.firstName, syncToAddressBook: operation.syncToAddressBook
              });
            }
            await input.accounts.refreshContacts(input.transport);
            return { completed: true };
          }
          if (input.transport.operateNativeContact) {
            const profile = await input.transport.operateNativeContact(chatId, operation.kind);
            if (operation.kind === 'remove') await input.accounts.forgetSavedContact(chatId);
            if (operation.kind === 'block' || operation.kind === 'unblock') {
              if (typeof profile.blocked === 'boolean') input.chatEvents.publish(chatId, 'state');
              return profile;
            }
            if (operation.kind !== 'inspect') return profile;
            const commonGroups = await input.transport.operateContact?.(chatId, { kind: 'common-groups' }).catch(() => undefined);
            return { ...profile, ...(Array.isArray(commonGroups) ? { commonGroups } : {}) };
          }
          if(!input.transport.operateContact) throw new Error('This account\'s WhatsApp session cannot run contact operations.');
          const result = await input.transport.operateContact(chatId,operation);
          if(operation.kind === 'remove') await input.accounts.forgetSavedContact(chatId);
          return result;
        }
        case 'operator.chat': {
          const {chatId,operation} = z.object({chatId:operatorChatIdSchema,operation:chatOperationSchema}).parse(body);
          if (operation.kind === 'typing' || operation.kind === 'recording' || operation.kind === 'clear-presence') {
            throw httpError(400, 'Use the composer presence action.');
          }
          if (operation.kind === 'past-members') {
            return operateGroupAdministration({
              transport: input.transport,
              hasArchivedMessage: (groupId, messageId) => hasRuntimeArchivedMessage(input.db, input.config.RUNTIME_BINDING_ID, groupId, messageId)
            }, runtimeGroupChatIdSchema.parse(chatId), { kind: operation.kind });
          }
          if (operation.kind === 'chat-favorites' || operation.kind === 'chat-lists' || operation.kind === 'set-chat-favorite' ||
              operation.kind === 'set-chat-list-member' || operation.kind === 'create-chat-list' ||
              operation.kind === 'rename-chat-list' || operation.kind === 'delete-chat-list') {
            if (!input.transport.operateNativeChatSettings) throw httpError(501, 'Synchronized chat organization is unavailable.');
            return input.transport.operateNativeChatSettings(chatId, operation);
          }
          if (operation.kind === 'inspect-settings') {
            if (input.transport.operateNativeChatSettings) {
              return input.transport.operateNativeChatSettings(chatId, { kind: 'inspect' });
            }
            return operateOperatorChat(input.transport, chatId, { kind: 'inspect' });
          }
          if (operation.kind === 'disappearing' && chatId.endsWith('@g.us')) {
            if (!(await input.transport.getGroupCapabilities(chatId)).canChangeInfo) {
              throw httpError(403, 'The WhatsApp account cannot change this group’s settings.');
            }
            await input.transport.setGroupDisappearingMessages(chatId, operation.durationSeconds);
            return { completed: true };
          }
          if (operation.kind === 'direct-privacy' || operation.kind === 'disappearing' || operation.kind === 'mute' || operation.kind === 'unmute') {
            if (input.transport.operateNativeChatSettings) {
              return input.transport.operateNativeChatSettings(chatId, operation);
            }
            if (operation.kind === 'disappearing' || operation.kind === 'direct-privacy') {
              throw httpError(501, 'This account has no socket route for that direct-chat setting.');
            }
          }
          if ('hintGroupId' in operation) {
            const parent = await input.transport.getGroupMetadataSnapshot(chatId, { requiredProviderId: 'whatsmeow' });
            const hint = runtimeGroupChatIdSchema.parse(operation.hintGroupId);
            const hintGroup = await input.transport.getGroupMetadataSnapshot(hint, { requiredProviderId: 'whatsmeow' });
            if (!parent.isCommunity || hintGroup.linkedParent !== chatId || !(await input.transport.getGroupCapabilities(hint)).botIsMember) {
              throw httpError(403, 'Choose a joined group in the selected community.');
            }
            const role = await input.transport.getGroupCapabilities(chatId);
            if (!role.botIsMember) throw httpError(403, 'The account must be a community member.');
            if (operation.kind === 'suggest-existing-subgroup' || operation.kind === 'suggest-new-subgroup') {
              if (!input.transport.operateCommunitySuggestions) throw httpError(501, 'Subgroup suggestion submission is unavailable.');
              if (operation.kind === 'suggest-new-subgroup') {
                return input.transport.operateCommunitySuggestions(chatId, hint, {
                  kind: 'submit-new', title: operation.title, hidden: operation.hidden
                });
              }
              const childGroupJid = runtimeGroupChatIdSchema.parse(operation.groupId);
              if (!(await input.transport.getGroupCapabilities(childGroupJid)).botIsAdmin) {
                throw httpError(403, 'You must administer the group you are suggesting.');
              }
              return input.transport.operateCommunitySuggestions(chatId, hint, {
                kind: 'submit', childGroupJid, hidden: operation.hidden
              });
            }
            if (!role.botIsAdmin) throw httpError(403, 'You must administer this community to review subgroup suggestions.');
            if (operation.kind === 'subgroup-suggestions') return input.transport.listCommunityGroupSuggestions(chatId, hint);
            const childGroupJid = runtimeGroupChatIdSchema.parse(operation.groupId);
            const creatorJid = operation.creatorId;
            return decideCommunityGroupSuggestion(input, { communityJid: chatId, childGroupJid, creatorJid }, hint,
              operation.kind === 'reject-subgroup-suggestion' ? 'reject' : 'approve');
          }
          if (operation.kind === 'join-subgroup') {
            if (!input.transport.operateNativeGroupSettings) throw httpError(501, 'Joining linked groups is unavailable.');
            const groupId = runtimeGroupChatIdSchema.parse(operation.groupId);
            const result = await input.transport.operateNativeGroupSettings(chatId, { kind: 'join-subgroup', target: groupId });
            if (objectValue(result).status === 'joined') {
              const metadata = await input.transport.getGroupMetadataSnapshot(groupId, { requiredProviderId: 'whatsmeow' });
              await input.groups.registerLinkedCommunityChild({
                childChatId: groupId, parentCommunityChatId: chatId, displayName: metadata.displayName,
                enroll: false, metadataSource: 'operator.chat.join-subgroup', transport: input.transport
              });
              await input.groups.syncCurrentGroupMembers(groupId, input.transport);
            }
            return result;
          }
          if(['group-requests','approve-request','reject-request'].includes(operation.kind)) {
            if(!chatId.endsWith('@g.us') || !(await input.transport.getGroupCapabilities(chatId)).canApproveMembers)throw new Error('This WhatsApp account cannot manage join requests.');
            if(operation.kind === 'group-requests') {
              if(!input.transport.getGroupMembershipRequests)throw new Error('Join requests are unavailable.');
              return input.transport.getGroupMembershipRequests(chatId);
            }
            if(operation.kind === 'approve-request' || operation.kind === 'reject-request') {
              await input.transport[operation.kind === 'approve-request' ? 'approveMembershipRequest' : 'rejectMembershipRequest'](chatId,operation.participantWid);
              return {completed:true};
            }
          }
          // Reactions and pins are read from the archive, which records every reaction and pin notice.
          if(operation.kind === 'pinned-messages') return input.chatArchive.getPinnedMessages(chatId);
          if(operation.kind === 'message') {
            const aliases = chatId.endsWith('@g.us') ? undefined : await input.identityAddresses.savedPrivateAddresses(chatId);
            const { expectedState, ...messageOperation } = operation;
            const addresses = chatAddresses({ chatId, aliases: aliases ?? [] });
            const archived = await input.db.waMessage.findFirst({ where: {
              runtimeBindingId: input.config.RUNTIME_BINDING_ID, chatId: { in: addresses }, waMsgId: operation.messageId
            }, include: { searchDocument: { select: { bodyText: true, redactedAt: true } } } });
            if (!archived) throw httpError(404, 'Select a message recorded in this conversation.');
            if (pendingMessages.has(archived.id)) throw httpError(409, 'A message action is already in progress.');
            pendingMessages.add(archived.id);
            try {
              const disappearing = archived.archiveDisappearing === true;
              const target = { runtimeBindingId: input.config.RUNTIME_BINDING_ID, addresses, waMsgId: archived.waMsgId, fromMe: archived.fromMe, disappearing };
              const state = await readMessageActionState(input.db, target);
              if (operation.action !== 'delete-local' && (state.deleted || archived.archiveDisposition !== 'user_content' ||
                  archived.searchDocument?.redactedAt)) {
                throw httpError(409, 'The message content is unavailable.');
              }
              if (operation.action === 'report-to-admins') {
                if (!chatId.endsWith('@g.us') || archived.fromMe) throw httpError(400, 'Choose a received group message.');
                await operateGroupAdministration({
                  transport: input.transport,
                  hasArchivedMessage: (groupId, messageId) => hasRuntimeArchivedMessage(input.db, input.config.RUNTIME_BINDING_ID, groupId, messageId)
                }, chatId, { kind: 'report', messageId: archived.waMsgId });
                return { completed: true };
              }
              if (isPairedMessageAction(operation.action)) {
                const pair = messageActionPair[operation.action];
                if (pair === 'pin' && !archived.chatId.endsWith('@g.us')) throw httpError(400, 'Message pinning is available only in group chats.');
                if (pair === 'keep' && !disappearing) throw httpError(400, 'Only disappearing messages can be kept.');
                if (expectedState !== undefined && (expectedState !== state.revisions[pair] ||
                    pairedMessageAction(state, pair) !== operation.action)) {
                  throw httpError(409, 'The message state changed. Open the message menu again.');
                }
                if (pair === 'pin') {
                  const result = operation.action === 'pin-message'
                    ? await input.transport.pinMessage(operation.messageId, operation.durationSeconds ?? 86400, { reportState: true })
                    : await input.transport.unpinMessage(operation.messageId, { reportState: true });
                  if (result) return result;
                  logger.warn({ action: operation.action }, 'WhatsApp accepted a message action without a recording result');
                  return { completed: true, state: 'unknown' };
                }
                return await operateOperatorChat(input.transport, archived.chatId, messageOperation as ChatOperation);
              }
              if (operation.action === 'forward' && !canForwardArchivedMessage(archived)) {
                throw httpError(409, 'This kind of message cannot be forwarded.');
              }
              if(operation.action === 'reactions') return input.chatArchive.getMessageReactions(archived.chatId, operation.messageId);
              if (operation.action === 'react') {
                const result = await operateOperatorChat(input.transport, archived.chatId, messageOperation as ChatOperation);
                if (archived.fromMe && archived.chatId.endsWith('@g.us')) {
                  const receipt = z.object({ reactionMessageId: z.string().min(1) }).safeParse(result);
                  // Only an authenticated console operation with an exact new provider receipt
                  // can mark an observation from a companion as manually sent.
                  const reactionId = receipt.success ? receipt.data.reactionMessageId : null;
                  if (reactionId || !operation.emoji || !['😂', '🤣'].includes(operation.emoji.replace(/\uFE0F/gu, ''))) {
                    await input.db.waMessage.update({ where: { id: archived.id }, data: { operatorReactionId: reactionId, processedAt: new Date() } });
                  }
                }
                return result;
              }
              if(operation.action === 'vote') return operateOperatorChat(input.transport, archived.chatId, {
                kind: 'message', action: 'vote', messageId: operation.messageId, options: operation.options ?? []
              }, archived.payloadJson);
              if(operation.action === 'favorite-sticker' || operation.action === 'unfavorite-sticker') {
                if(!input.transport.setFavoriteStickers)throw new Error('Sticker favorites are unavailable.');
                if(archived.messageType !== 'sticker')throw new Error('Select a sticker message.');
                // The provider's in-memory message journal is empty after a restart.
                // Retained archive media remains subject to its visibility/expiry checks.
                const stored=await input.chatArchive.getVisibleStickerMessageDownload(archived.chatId,operation.messageId);
                const media=stored ? {filename:stored.media.filename ?? 'sticker.webp',mimeType:stored.media.mimeType ?? 'image/webp',buffer:stored.buffer} : await input.transport.downloadMedia(operation.messageId);
                if(!media)throw new Error('Sticker media is unavailable.');
                return input.transport.setFavoriteStickers([{filename:media.filename ?? 'sticker.webp',mimeType:media.mimeType,buffer:media.buffer}],operation.action === 'favorite-sticker');
              }
              if(operation.action === 'edit') {
                if (!canEditArchivedMessage(archived, archived.searchDocument?.bodyText ?? '')) {
                  throw httpError(409, 'Only recent text or captions sent by this account can be edited.');
                }
                if(!input.transport.editMessage) throw new Error('Message editing is unavailable.');
                await input.transport.editMessage(operation.messageId, operation.text!,
                  editCaptionTypes.includes(archived.messageType) ? { editCaption: true } : undefined);
                return { completed: true };
              }
              if(operation.action === 'delete-everyone') {
                if(!archived.fromMe && (!archived.chatId.endsWith('@g.us') || !(await input.transport.getGroupCapabilities(archived.chatId)).canDeleteMessages)) throw new Error('This account cannot delete that message for everyone.');
                return await input.transport.deleteMessage(operation.messageId);
              }
              return await operateOperatorChat(input.transport, archived.chatId, messageOperation as ChatOperation);
            } finally {
              pendingMessages.delete(archived.id);
            }
          }
          if (operation.kind === 'unread' && chatId.endsWith('@g.us')) {
            await cancelPendingRead(input.db, chatId, input.config.RUNTIME_BINDING_ID);
          }
          if(operation.kind==='read' && chatId.endsWith('@g.us')){
            const policy=await new RuntimeConfigService(input.db,input.config.WHATSAPP_ACCOUNT_ID).cachedGroupControlGovernorPolicy();
            await scheduleRead(input.db,chatId,input.config.RUNTIME_BINDING_ID,policy,true);
            return {completed:true,status:'scheduled'};
          }
          const result = await operateOperatorChat(input.transport, chatId, operation as ChatOperation);
          if ((operation.kind === 'clear' || operation.kind === 'delete') && objectValue(result).completed === true) {
            input.chatEvents.publish(chatId, 'state');
          }
          return result;
        }
        case 'operator.archivedStickerOffer':
        case 'operator.archivedStickerSend': {
          const parsed = z.object({
            chatId: operatorChatIdSchema,
            messageId: z.string().regex(/^[A-Za-z0-9_-]{1,160}$/),
            identityIds: z.array(z.string().trim().min(1).max(200)).max(32)
          }).strict().parse(body);
          const facts = await input.chatArchive.getStickerActionFacts({ chatId: parsed.chatId, searchDocumentId: parsed.messageId });
          const scopes = await input.scopeResolver.resolveGroupScopes(parsed.chatId);
          const intent = actionId === 'operator.archivedStickerOffer' ? 'offer' as const : 'send' as const;
          const decision = await decideArchivedSticker(input.archivedStickerSend, {
            message: facts, archiveChatId: parsed.chatId, identityIds: parsed.identityIds,
            unitIds: scopes.map((scope) => scope.unitId), now: new Date(), intent
          });
          return intent === 'offer'
            ? { offered: decision.result === 'offered', ...(decision.action ? { actionId: decision.action } : {}) }
            : { result: decision.result === 'sent' || decision.result === 'already-sent' ? decision.result : 'refused' };
        }

        case 'community.subgroupLink.probe':
          return executeCommunitySubgroupLinkProbeAction(input.transport, input.identityAddresses, body);
        case 'community.subgroupLink.rearmNeverAttempted':
          return executeCommunitySubgroupLinkRearmAction(input.transport, body);
        case 'group.discover': {
          const groups = await input.groups.discover(input.transport);
          await input.groups.refreshCapabilitySnapshots(input.transport);
          return groups;
        }
        case 'group.liveDetail': {
          const parsed = runtimeActionSchemas.groupChat.extend({ includeDirectory: z.boolean().optional() }).parse(body);
          return groupLiveDetail({
            chatId: parsed.chatId,
            getCachedStatus: () => input.groups.getGroupStatus(parsed.chatId),
            includeDirectory: parsed.includeDirectory,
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
          const group = parsed.unitId
            ? (await input.groups.attach(parsed.unitId, created.chatId, created.title), await input.groups.getGroupStatus(created.chatId))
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
            hidden: parsed.visibility === 'hidden',
            checkpointStandalone: async (candidate) => {
              if (parsed.unitId) {
                await input.groups.attach(parsed.unitId, candidate.chatId, candidate.title);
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
            ...(parsed.unitId ? { unitId: parsed.unitId } : { enroll: true }),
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
        case 'group.attach': {
          const parsed = runtimeActionSchemas.groupScopeLink.parse(body);
          await input.groups.attach(parsed.unitId, parsed.chatId);
          const [communityMetadata, participantCount] = await Promise.all([
            input.groups.syncGroupCommunityMetadata(parsed.chatId, input.transport),
            input.groups.syncCurrentGroupMembers(parsed.chatId, input.transport)
          ]);
          return { unitId: parsed.unitId, chatId: parsed.chatId, attached: true, communityMetadata, participantCount };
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
          const startedAt = new Date();
          if (!(await input.transport.getGroupCapabilities(parsed.chatId)).botIsMember) {
            throw httpError(403, 'The WhatsApp account is no longer in this group.');
          }
          await input.transport.leaveGroup(parsed.chatId);
          await input.groups.recordWhatsAppMembership(parsed.chatId, startedAt, 'LEFT');
          await input.groups.markLeft(parsed.chatId);
          input.chatEvents.publish(parsed.chatId, 'state');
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
        case 'native.community.group.attach':
        case 'native.community.group.unlink':
        case 'native.community.deactivate':
        case 'native.community.transferOwner':
        case 'native.community.groupCreatePermission.set':
        case 'native.community.members.add':
        case 'native.community.inviteLink.reset':
        case 'native.community.inviteLink.view':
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
        case 'native.group.inviteLinkPermission.set':
        case 'native.group.disappearingMessages.set':
        case 'native.group.sendForAdminReview.set':
        case 'native.group.memberTag.set':
        case 'native.group.historyShareMode.set':
        case 'native.group.historyBundle.send':
        case 'native.group.advancedChatPrivacy.set':
        case 'native.group.adminReports.list':
        case 'native.group.adminReports.submit':
        case 'native.group.dismantle':
          return executeNativeControlMutation(actionId, body, {
            transport: input.transport,
            groups: input.groups,
            identities: input.identityAddresses,
            currentBotIdentityId: input.currentBotIdentityId,
            hasArchivedMessage: (chatId, messageId) => hasRuntimeArchivedMessage(input.db, input.config.RUNTIME_BINDING_ID, chatId, messageId),
            runGroupDismantle: input.runGroupDismantle,
            runCommunityDismantle: input.runCommunityDismantle
          });
        case 'transport.privateProbes.status':
          if (!input.transport.getPrivateProbeStatuses) {
            throw httpError(501, 'Current transport does not expose private probe status.');
          }
          return asStatisticsFixture(() => input.transport.getPrivateProbeStatuses!(z.object({ startIfIdle: z.boolean().optional() }).parse(body ?? {}).startIfIdle
            ? { startIfIdle: true } : undefined));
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
          onProgress?.({ phase: 'discovering' });
          const replayTargets = await replayTargetChats(
            input.groups,
            input.transport,
            input.identityAddresses,
            parsed.mode,
            parsed.chatId,
            parsed.chatIds
          );
          onProgress?.({ phase: 'targets', chatCount: replayTargets.length });
          const options = {
            ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
            ...(parsed.since ? { since: new Date(parsed.since) } : {}),
            ...(parsed.until ? { until: new Date(parsed.until) } : {}),
            ...(parsed.fromMe !== undefined ? { fromMe: parsed.fromMe } : {}),
          };
          const results: ChatArchiveReplayResult[] = [];
          for (const [targetIndex, target] of replayTargets.entries()) {
            onProgress?.({
              phase: 'chat-start',
              chatId: target.chatId,
              ...(target.displayName ? { displayName: target.displayName } : {}),
              index: targetIndex + 1,
              total: replayTargets.length
            });
            let result: ChatArchiveReplayResult;
            try {
              result = await input.chatArchive.replayChatHistoryIfEligible(input.transport, target.chatId, {
                ...options,
                ...(target.displayName ? { chatDisplayName: target.displayName } : {})
              });
            } catch (error) {
              logger.warn({ chatId: target.chatId, error: describeRuntimeError(error) }, 'Unable to replay chat archive history for chat');
              result = {
                chatId: target.chatId,
                error: errorMessage(error),
                fetched: 0,
                considered: 0,
                archived: 0,
                skipped: 0,
                skippedReasons: {},
                ...(options.since ? { since: options.since } : {}),
                ...(options.until ? { until: options.until } : {})
              };
            }
            results.push(result);
            onProgress?.({
              phase: 'chat-complete',
              index: targetIndex + 1,
              total: replayTargets.length,
              ...result
            });
          }
          return {
            chatCount: results.length,
            results,
            totals: summarizeChatArchiveReplay(results)
          };
        }
        case 'chatArchive.delete': {
          const parsed = runtimeActionSchemas.chatArchiveDelete.parse(body);
          const deleted = await input.chatArchive.deleteChat(parsed.chatId);
          if (deleted.deletedMessages || deleted.deletedChat) input.chatEvents.publish(deleted.chatId, 'message');
          return deleted;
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
          const providerId = whatsAppConnectionProviderId(parsed.providerId);
          if (!input.transport.requestPairingCode) {
            throw httpError(501, 'Current transport does not support pairing-code requests.');
          }
          const code = acknowledgedPairingCodeValue(providerId, await input.transport.requestPairingCode(
            parsed.phoneNumber,
            parsed.showNotification,
            parsed.intervalMs
          ));
          return {
            requested: true,
            providerId,
            ...(code ? { code } : {})
          };
        }
        case 'whatsapp.transport.qr.start': {
          const parsed = runtimeActionSchemas.transportProvider.parse(body);
          whatsAppConnectionProviderId(parsed.providerId);
          // The live bot never set up a QR code for its own connection (the router refused it for the primary): the
          // account linker does, and restarting the connection here would close this process's pace gate.
          throw httpError(409, 'QR setup for the WhatsApp connection runs in the account linker: use Connect account in the operator console.');
        }
        case 'whatsapp.transport.unpair': {
          const parsed = runtimeActionSchemas.transportProvider.parse(body);
          const providerId = whatsAppConnectionProviderId(parsed.providerId);
          if (!input.transport.unpair) {
            throw httpError(501, 'Current transport does not support WhatsApp unpair.');
          }
          await input.transport.unpair();
          const previousWid = await input.accountSession.clearWhatsAppSessionBinding(OPERATOR_CONSOLE_ACTOR_WID);
          input.markWhatsappUnpaired();
          return {
            unpaired: true,
            providerId,
            previousWid
          };
        }
        case 'whatsapp.account.displayName.set': {
          const parsed = runtimeActionSchemas.accountDisplayName.parse(body);
          const bot = await input.db.bot.findUnique({ where: { whatsAppAccountId: input.config.WHATSAPP_ACCOUNT_ID },
            select: { id: true, revision: true } });
          if (bot) {
            await editBotPresentation(input.db, { botId: bot.id, revision: bot.revision, name: parsed.displayName });
            return { queued: true, displayName: parsed.displayName };
          }
          await input.transport.setAccountDisplayName(parsed.displayName);
          return { updated: true, displayName: parsed.displayName };
        }
        case 'whatsapp.session.unpair': {
          if (!input.transport.unpair) {
            throw httpError(501, 'Current transport does not support WhatsApp unpair.');
          }
          await input.transport.unpair();
          const previousWid = await input.accountSession.clearWhatsAppSessionBinding(OPERATOR_CONSOLE_ACTOR_WID);
          input.markWhatsappUnpaired();
          return { unpaired: true, previousWid };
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function hasRuntimeArchivedMessage(db: Pick<PrismaClient, 'waMessage'>, runtimeBindingId: string, chatId: string, waMsgId: string): Promise<boolean> {
  return Boolean(await db.waMessage.findFirst({
    where: { runtimeBindingId, chatId, waMsgId },
    select: { waMsgId: true }
  }));
}

async function executeNativeControlMutation(
  actionId: string,
  body: unknown,
  deps: {
    transport: TransportAdapter;
    groups: GroupManager;
    identities: IdentityAddressService;
    currentBotIdentityId: () => string | undefined;
    hasArchivedMessage(chatId: string, messageId: string): Promise<boolean>;
    runGroupDismantle(input: {
      chatId: string;
      unitId?: string | undefined;
      source: PluginGroupDismantleSource;
    }): Promise<DismantleManagedGroupResult>;
    runCommunityDismantle(input: {
      chatId: string;
      unitId?: string | undefined;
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
      await deps.transport.setGroupPicture(parsed.chatId, transportGroupPhoto(stringValue(input.photo)));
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
        hidden: input.visibility === 'hidden',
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
    case 'native.community.group.attach': {
      const childChatId = runtimeGroupChatIdSchema.parse(objectValue(value).childChatId);
      const hidden = objectValue(value).visibility === 'hidden';
      const readback = await attachExistingCommunityGroup(deps, parsed.chatId, childChatId, hidden);
      return { chatId: parsed.chatId, controlId: descriptor.id, childChatId, linked: true, ...readback };
    }
    case 'native.community.group.unlink': {
      const parentCommunityChatId = runtimeGroupChatIdSchema.parse(stringValue(objectValue(value).parentCommunityChatId));
      const child = await deps.transport.getGroupMetadataSnapshot(parsed.chatId, { requiredProviderId: 'whatsmeow' });
      if (child.linkedParent !== parentCommunityChatId) throw httpError(409, 'The active parent community changed. Refresh and retry.');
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
    case 'native.community.transferOwner': {
      if (!deps.transport.operateNativeGroupSettings) throw httpError(501, 'Community ownership transfer is unavailable.');
      const target = operatorChatIdSchema.parse(objectValue(value).ownerWid);
      await assertDestructiveNativeControlTargets([target], deps);
      await deps.transport.operateNativeGroupSettings(parsed.chatId, { kind: 'transfer-owner', target });
      return { chatId: parsed.chatId, controlId: descriptor.id, transferred: true };
    }
    case 'native.community.deactivate': {
      await deps.transport.deactivateCommunity(parsed.chatId);
      await deps.groups.markLeft(parsed.chatId);
      return { chatId: parsed.chatId, controlId: descriptor.id, deactivated: true };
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
      if (!messageId.trim() || !await deps.hasArchivedMessage(parsed.chatId, messageId)) {
        throw httpError(400, 'Select an archived message from this conversation.');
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
    case 'native.community.inviteLink.view':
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
    case 'native.group.inviteLinkPermission.set':
      await deps.transport.setGroupInviteLinkAdminsOnly(parsed.chatId, stringValue(value) === 'admins_only');
      return { chatId: parsed.chatId, controlId: descriptor.id, updated: true };
    case 'native.group.disappearingMessages.set':
      await deps.transport.setGroupDisappearingMessages(parsed.chatId, disappearingDurationSeconds(stringValue(value)));
      return { chatId: parsed.chatId, controlId: descriptor.id, updated: true };
    case 'native.group.advancedChatPrivacy.set':
      await operateGroupAdministration(deps, parsed.chatId, { kind: 'advanced-chat-privacy', enabled: value === true });
      return { chatId: parsed.chatId, controlId: descriptor.id, updated: true };
    case 'native.group.adminReports.list':
      return operateGroupAdministration(deps, parsed.chatId, { kind: 'reports' });
    case 'native.group.adminReports.submit': {
      const messageId = stringValue(objectValue(value).messageId);
      await operateGroupAdministration(deps, parsed.chatId, { kind: 'report', messageId });
      return { chatId: parsed.chatId, controlId: descriptor.id, reported: true };
    }

    case 'native.group.memberTag.set':
      await deps.transport.setGroupMemberTag(parsed.chatId, stringValue(value));
      return { chatId: parsed.chatId, controlId: descriptor.id, updated: true };
    case 'native.group.historyShareMode.set': {
      const mode = z.enum(['admin_share', 'all_member_share']).parse(value);
      await deps.transport.setGroupHistoryShareMode(parsed.chatId, mode);
      const metadata = await deps.transport.getGroupMetadataSnapshot(parsed.chatId, { requiredProviderId: 'whatsmeow' });
      const observedMode = objectValue(metadata.raw).memberShareGroupHistoryMode;
      return { chatId: parsed.chatId, controlId: descriptor.id, status: observedMode === mode ? 'succeeded' : 'partial', observedMode };
    }
    case 'native.group.historyBundle.send': {
      if (!deps.transport.sendGroupHistoryBundle) throw httpError(501, 'Group history sharing is unavailable.');
      const args = objectValue(value);
      const recipients = stringArrayValue(args.participantWids);
      if (!recipients.length) throw httpError(400, 'Choose at least one recent group member.');
      const result = await deps.transport.sendGroupHistoryBundle(parsed.chatId, recipients, {
        selectedMessageCount: groupHistoryMessageCount(args.selectedMessageCount)
      });
      return { chatId: parsed.chatId, controlId: descriptor.id, status: result.skippedReason ? 'partial' : 'succeeded', result };
    }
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

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
}

function transportGroupPhoto(photo: string): TransportFile {
  if (photo.length > 61_440 || !/^[A-Za-z0-9+/]+={0,2}$/.test(photo)) {
    throw httpError(400, 'Choose a JPEG group photo smaller than 45 KiB.');
  }
  const buffer = Buffer.from(photo, 'base64');
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8 || buffer[2] !== 0xff ||
      buffer[buffer.length - 2] !== 0xff || buffer[buffer.length - 1] !== 0xd9) {
    throw httpError(400, 'The group photo is not a valid JPEG.');
  }
  return { filename: 'group-photo.jpg', mimeType: 'image/jpeg', buffer };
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

function uniqueNonEmptyStrings(values: Array<string | undefined>): string[] {
  return [...new Set(values.map((value) => value?.trim()).filter((value): value is string => Boolean(value)))];
}

/** The runtime's transport actions name the bot's one WhatsApp connection; another provider is the caller's error. */
function whatsAppConnectionProviderId(providerId: string): typeof WHATSAPP_CONNECTION_PROVIDER_ID {
  if (providerId !== WHATSAPP_CONNECTION_PROVIDER_ID) {
    throw httpError(400, `This bot has one WhatsApp connection (${WHATSAPP_CONNECTION_PROVIDER_ID}); ${providerId} is not one of its providers.`);
  }
  return WHATSAPP_CONNECTION_PROVIDER_ID;
}

function httpError(statusCode: number, message: string): Error & { statusCode: number } {
  const error = new Error(message) as Error & { statusCode: number };
  error.statusCode = statusCode;
  return error;
}

const UNDELIVERED_OUTBOX_STATUSES = [OutboxStatus.PENDING, OutboxStatus.RETRYING, OutboxStatus.FAILED];

/** Queued messages for one chat that have not been delivered, newest first. */
async function listUndeliveredAssistantMessages(
  db: Pick<typeof prisma, 'outboxMessage'>,
  runtimeBindingId: string,
  query: { chatId: string; since: Date; limit: number }
): Promise<AssistantUndeliveredMessage[]> {
  const rows = await db.outboxMessage.findMany({
    where: {
      runtimeBindingId,
      chatId: query.chatId,
      status: { in: UNDELIVERED_OUTBOX_STATUSES },
      createdAt: { gte: query.since }
    },
    orderBy: { createdAt: 'desc' },
    take: Math.max(1, Math.min(20, Math.floor(query.limit))),
    select: { chatId: true, createdAt: true, status: true, attempts: true, payloadJson: true, lastError: true }
  });
  return rows.map((row) => {
    const payload = (row.payloadJson ?? {}) as Record<string, unknown>;
    const described = describeQueuedPayload(payload);
    const origin = payload.kind === 'operator-message'
      ? { kind: 'operator' as const }
      : parseBotSendOrigin(payload.origin);
    return {
      chatId: row.chatId,
      queuedAt: row.createdAt,
      status: row.status === OutboxStatus.FAILED ? 'failed' : row.status === OutboxStatus.RETRYING ? 'retrying' : 'waiting',
      attempts: row.attempts,
      kind: described.kind,
      text: truncateActivityText(described.text, ASSISTANT_ACTIVITY_TEXT_MAX_CHARACTERS),
      ...(origin ? { origin } : {}),
      ...(row.lastError ? { lastError: truncateActivityText(row.lastError, 200) } : {})
    };
  });
}

function describeQueuedPayload(payload: Record<string, unknown>): Pick<AssistantUndeliveredMessage, 'kind' | 'text'> {
  const content = payload.kind === 'operator-message' && payload.content && typeof payload.content === 'object'
    ? payload.content as Record<string, unknown>
    : payload;
  const text = (value: unknown) => typeof value === 'string' ? value : '';
  switch (content.kind) {
    case 'text':
      return { kind: 'text', text: text(content.text) };
    case 'poll':
      return { kind: 'poll', text: text(content.question) };
    case 'scheduled-event':
      return { kind: 'event', text: text((content.event as Record<string, unknown> | undefined)?.title) };
    case 'event':
      return { kind: 'event', text: text(content.title) };
    default:
      return { kind: 'media', text: text(content.caption) };
  }
}

function ambientContent(content: AssistantMessageContent | undefined): { content?: AssistantMessageContent } {
  return content ? { content } : {};
}
