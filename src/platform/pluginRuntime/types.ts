import type { PluginCancellationRegistration } from '../../../packages/plugin-sdk/src/cancellations';
export type { PluginCancellationRequest, PluginCancellationResult, PluginCancellationRegistration } from '../../../packages/plugin-sdk/src/cancellations';
import type { PluginRuntimeHooks } from '../../../packages/plugin-sdk/src/hooks';
import type { ScopeClock, ScopeClockContext } from '../governance/scopes/scopeClock';
import type { Logger } from 'pino';
import type { AuditLogger } from '../audit/auditLog';
import type { ChatArchiveReplayResult } from '../chatArchive';
import type { AppConfig } from '../config/runtimeConfig';
import type { DismantleManagedGroupResult, DismantleManagedGroupStep } from '../governance/groups/groupLifecycle';
import type { CurrentManagedGroupMembershipMode } from '../governance/authz/accessPlanes';
import type { MessageActor } from '../identity/messageActor';
import type { StableIdentityAddressResolution } from '../identity/identityAddressService';
import type { PluginScopedI18n } from '../../../packages/plugin-sdk/src/durable-plugin';
import type { FlowEngine, FlowSessionSnapshot } from '../../adminBot/flows/flowEngine';
import type { BotJobQueue } from '../jobs/queue';
import type { CommandRouter } from '../../adminBot/router/commandRouter';
import type {
  CommunityLinkedGroup,
  CreatedGroup,
  GroupCapabilities,
  GroupMetadataSnapshot,
  GroupParticipant,
  KnownContact,
  NormalizedMessage,
  OutboundSendResult,
  PollVoteReadback,
  PollVoteReadbackOptions,
  PollVoteUpdate,
  SendTextOptions,
  TransportAdapter,
  WhatsAppUserProfileNames
} from '../transport/transportTypes';
import type { PluginManifest } from './manifest';
import type { PluginServiceCaller, PluginServiceRegistration } from './pluginServices';
import type { PluginExternalActionRegistration } from './pluginExternalActions';
import type { PluginDataStore } from './manager/pluginDataStore';
import type { PluginAction } from './runtime/pluginActionTypes';
import type { PluginCommandExecutionInput, PluginCommandExecutionResult, PluginCommandPreflight } from './runtime/pluginCommandExecution';
import type { PluginEphemeralStore } from './runtime/pluginEphemeralStore';
import type { PluginMediaStore } from './runtime/pluginMediaStore';
import type { PluginDatabaseRegistry } from './runtime/pluginDatabase';
import type { PluginCommunityOperations } from './runtime/pluginCommunityOperations';
import type {
  AssistantChatSurface,
  AssistantAmbientConversationContext,
  AssistantConversationContext,
  AssistantInvocationKind,
  AssistantPlatformContext,
  ResolveAssistantAmbientConversationInput,
  AssistantRunRegistry,
  AssistantSelfActivityReader,
  AssistantTool
} from '../nlAssistant';
import type {
  PluginIdentityConfigMutationResult,
  PluginPermissionExplanation,
  PluginRuntimeCatalog,
  PluginRuntimeContext
} from './runtime/pluginRuntimeContext';

export interface PluginCommandContext {
  durable?: import('../../../packages/plugin-sdk/src/durable').PluginDurable | undefined;
  whatsappAdministration?: import('../../../packages/plugin-sdk/src/whatsapp-administration').PluginWhatsAppAdministration | undefined;
  ai?: import('../../../packages/plugin-sdk/src/ai').PluginAi | undefined;
  assistantPersonality?: import('../nlAssistant/personalityStore').AssistantPersonalityStore | undefined;
  polls?: import('../../../packages/plugin-sdk/src/host-polls').HostPolls | undefined;
  privatePolls?: import('../../../packages/plugin-sdk/src/host-polls').HostPrivatePolls | undefined;
  identityAccess?: import('../../../packages/plugin-sdk/src/identity-access').PluginIdentityAccess | undefined;
  logger?: Logger | undefined;
  clockFor?(scopeId: string, context?: ScopeClockContext): Promise<ScopeClock>;
  router: CommandRouter;
  config: AppConfig;
  flowEngine: FlowEngine;
  queue: BotJobQueue;
  i18n: PluginScopedI18n;
  pluginId?: string | undefined;
  manifest?: PluginManifest | undefined;
  dataStore?: PluginDataStore | undefined;
  ephemeralStore?: PluginEphemeralStore | undefined;
  mediaStore?: PluginMediaStore | undefined;
  databases?: PluginDatabaseRegistry | undefined;
  services?: PluginServiceCaller | undefined;
  configFor?(scopeId: string, actorIdentityId?: string | undefined): Promise<Record<string, unknown>>;
  enabledFor?(scopeId: string): Promise<boolean>;
  setConfig?(scopeId: string, config: Record<string, unknown>): Promise<void>;
  configureIdentity?(
    scopeId: string,
    targetIdentityId: string,
    config: Record<string, unknown>,
    actorIdentityId: string
  ): Promise<PluginIdentityConfigMutationResult>;
  unsetIdentityConfig?(
    scopeId: string,
    targetIdentityId: string,
    key: string,
    actorIdentityId: string
  ): Promise<PluginIdentityConfigMutationResult>;
  catalog?: PluginRuntimeCatalog | undefined;
  botCapabilitiesFor?(groupWid: string): Promise<GroupCapabilities | undefined>;
  getGroupMetadataSnapshot?(groupWid: string): Promise<GroupMetadataSnapshot>;
  getCommunityLinkedGroups?(parentCommunityWid: string): Promise<CommunityLinkedGroup[]>;
  getGroupParticipants?(groupWid: string): Promise<GroupParticipant[]>;
  getUserProfileNames?(wids: string[]): Promise<WhatsAppUserProfileNames[]>;
  isKnownContact?(wid: string): Promise<boolean>;
  getCurrentBotWid?(): Promise<string | undefined>;
  getOperatorBots?: import('../../../packages/plugin-sdk/src/operator-bots').PluginGetOperatorBots | undefined;
  resolveIdentityAddress?(wid: string): Promise<StableIdentityAddressResolution>;
  resolveIdentityReference?(reference: string): Promise<StableIdentityAddressResolution>;
  resolveStableIdentityById?(identityId: string): Promise<StableIdentityAddressResolution>;
  protectedWidsForActions?(): Promise<string[]>;
  pollVoteReadbackFor?(pollWaMsgId: string, options?: PollVoteReadbackOptions): Promise<PollVoteReadback>;
  releasePollSendReceipt?(chatId: string, idempotencyKey: string): Promise<boolean>;
  communityGroupWidForScope?(scopeId: string): Promise<string | undefined>;
  communityAnnouncementGroupWidForScope?(scopeId: string): Promise<string | undefined>;
  communityParentGroupWidForGroup?(groupWid: string): Promise<string | undefined>;
  isCommunityChildGroup?(groupWid: string): Promise<boolean>;
  coveredGroupsForScope?: PluginRuntimeContext['coveredGroupsForScope'] | undefined;
  listEnabledScopes?: PluginRuntimeContext['listEnabledScopes'] | undefined;
  accessRestrictionsForScope?: PluginRuntimeContext['accessRestrictionsForScope'] | undefined;
  memberScopeFor?: PluginRuntimeContext['memberScopeFor'] | undefined;
  privateTextReceipt?: ((scopeId: string, key: string) => Promise<'MISSING' | 'PENDING' | 'RETRYING' | 'SENT' | 'FAILED'>) | undefined;
  newcomerGuideFor?: PluginRuntimeContext['newcomerGuideFor'] | undefined;
  currentMemberIdentityIdsForScope?: PluginRuntimeContext['currentMemberIdentityIdsForScope'] | undefined;
  getGroupInviteCode?(groupWid: string): Promise<string | null>;
  createGroup?(input: {
    title: string;
    participantWids: string[];
    autoSendInviteV4?: boolean | undefined;
  }): Promise<CreatedGroup>;
  registerManagedGroup?(input: {
    scopeId: string;
    chatId: string;
    displayName?: string | undefined;
  }): Promise<void>;
  detachManagedGroup?(input: {
    scopeId: string;
    chatId: string;
  }): Promise<void>;
  removeParticipant?(chatId: string, participantWid: string): Promise<void>;
  leaveGroup?(chatId: string): Promise<void>;
  dismantleManagedGroup?(input: {
    scopeId: string;
    chatId: string;
    reason?: string | undefined;
  }): Promise<PluginGroupDismantleResult>;
  explainPermission?(input: {
    actorIdentityId: string;
    action: string;
    scopeId: string;
    pluginId?: string | undefined;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    requiresCurrentManagedGroupMembership?: boolean | undefined;
    currentManagedGroupMembershipMode?: CurrentManagedGroupMembershipMode | undefined;
    allowCurrentManagedGroupMember?: boolean | undefined;
    targetIdentityId?: string | undefined;
  }): Promise<PluginPermissionExplanation>;
  enqueuePluginJob?(input: {
    jobName: string;
    scopeId?: string | undefined;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    payload: unknown;
    runAt?: Date | undefined;
    delayMs?: number | undefined;
    dedupeKey?: string | undefined;
  }): Promise<void>;
  executeCommand?(input: PluginCommandExecutionInput): Promise<PluginCommandExecutionResult>;
  preflightCommand?: PluginCommandPreflight | undefined;
  executeAssistantToolPluginActions?(input: {
    tool: AssistantTool;
    actorIdentityId: string;
    scopeId: string;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
    sourceMessage?: NormalizedMessage | undefined;
    actions: PluginAction[];
    signal?: AbortSignal | undefined;
  }): Promise<void>;
  commandInventory?(): ReturnType<CommandRouter['listCommands']>;
  assistantPlatformContext?(): Promise<AssistantPlatformContext>;
  assistantTools?: AssistantTool[] | undefined;
  assistantRunRegistry?: AssistantRunRegistry | undefined;
  resolveAssistantQuoteThread?(input: {
    scopeId: string;
    message: NormalizedMessage;
    actor: MessageActor;
    question: string;
  }): Promise<AssistantConversationContext | undefined>;
  resolveAssistantAmbientConversation?(
    input: ResolveAssistantAmbientConversationInput
  ): Promise<AssistantAmbientConversationContext | undefined>;
  assistantSelfActivity?: AssistantSelfActivityReader | undefined;
  /** Favourite stickers and conversation media for the assistant's native replies. */
  assistantReplyMedia?: import('../nlAssistant/replyMedia').AssistantReplyMediaSource | undefined;
  rememberAssistantQuoteThreadMessage?(input: {
    scopeId: string;
    message: NormalizedMessage;
    role: 'user' | 'assistant';
    actor?: MessageActor | undefined;
    text?: string | undefined;
    source: string;
    invocation?: AssistantInvocationKind | undefined;
    chatSurface?: AssistantChatSurface | undefined;
    storeText?: boolean | undefined;
  }): Promise<void>;
  sendAssistantStatusText?: PluginRuntimeContext['sendAssistantStatusText'] | undefined;
}

/** Domain operations shared by commands and actor-aware plugin services. */
export type PluginOperationContext = Omit<PluginCommandContext, 'router' | 'permissions'>;

export interface PluginServiceRegistrationContext {
  durable?: import('../../../packages/plugin-sdk/src/durable').PluginDurable | undefined;
  ai?: import('../../../packages/plugin-sdk/src/ai').PluginAi | undefined;
  polls?: import('../../../packages/plugin-sdk/src/host-polls').HostPolls | undefined;
  privatePolls?: import('../../../packages/plugin-sdk/src/host-polls').HostPrivatePolls | undefined;
  identityAccess?: import('../../../packages/plugin-sdk/src/identity-access').PluginIdentityAccess | undefined;
  enqueuePluginJob?(input: import('../../../packages/plugin-sdk/src/jobs').PluginJobInput): Promise<void>;
  clockFor?(scopeId: string, context?: ScopeClockContext): Promise<ScopeClock>;
  flowEngine?: FlowEngine | undefined;
  pluginId: string;
  manifest: PluginManifest;
  config: AppConfig;
  logger: Logger;
  audit: AuditLogger;
  dataStore: PluginDataStore;
  ephemeralStore: PluginEphemeralStore;
  mediaStore?: PluginMediaStore | undefined;
  databases?: PluginDatabaseRegistry | undefined;
  queue: BotJobQueue;
  i18n: PluginScopedI18n;
  services?: PluginServiceCaller | undefined;
  configFor(scopeId: string, actorIdentityId?: string | undefined): Promise<Record<string, unknown>>;
  enabledFor(scopeId: string): Promise<boolean>;
  setConfig?(scopeId: string, config: Record<string, unknown>): Promise<void>;
  catalog?: PluginRuntimeCatalog | undefined;
  botCapabilitiesFor?(groupWid: string): Promise<GroupCapabilities | undefined>;
  getGroupParticipants?(groupWid: string): Promise<GroupParticipant[]>;
  getUserProfileNames?(wids: string[]): Promise<WhatsAppUserProfileNames[]>;
  isKnownContact?(wid: string): Promise<boolean>;
  getCurrentBotWid?(): Promise<string | undefined>;
  getOperatorBots?: import('../../../packages/plugin-sdk/src/operator-bots').PluginGetOperatorBots | undefined;
  resolveIdentityAddress?(wid: string): Promise<StableIdentityAddressResolution>;
  resolveIdentityReference?(reference: string): Promise<StableIdentityAddressResolution>;
  resolveStableIdentityById?(identityId: string): Promise<StableIdentityAddressResolution>;
  protectedWidsForActions?(): Promise<string[]>;
  pollVoteReadbackFor?(pollWaMsgId: string, options?: PollVoteReadbackOptions): Promise<PollVoteReadback>;
  communityGroupWidForScope?(scopeId: string): Promise<string | undefined>;
  communityAnnouncementGroupWidForScope?(scopeId: string): Promise<string | undefined>;
  communityParentGroupWidForGroup?(groupWid: string): Promise<string | undefined>;
  isCommunityChildGroup?(groupWid: string): Promise<boolean>;
  coveredGroupsForScope?: PluginRuntimeContext['coveredGroupsForScope'] | undefined;
  accessRestrictionsForScope?: PluginRuntimeContext['accessRestrictionsForScope'] | undefined;
  memberScopeFor?: PluginRuntimeContext['memberScopeFor'] | undefined;
  privateTextReceipt?: ((scopeId: string, key: string) => Promise<'MISSING' | 'PENDING' | 'RETRYING' | 'SENT' | 'FAILED'>) | undefined;
  newcomerGuideFor?: PluginRuntimeContext['newcomerGuideFor'] | undefined;
  currentMemberIdentityIdsForScope?: PluginRuntimeContext['currentMemberIdentityIdsForScope'] | undefined;
  getGroupInviteCode?(groupWid: string): Promise<string | null>;
  createGroup?(input: {
    title: string;
    participantWids: string[];
    autoSendInviteV4?: boolean | undefined;
  }): Promise<CreatedGroup>;
  registerManagedGroup?(input: {
    scopeId: string;
    chatId: string;
    displayName?: string | undefined;
  }): Promise<void>;
  detachManagedGroup?(input: {
    scopeId: string;
    chatId: string;
  }): Promise<void>;
  removeParticipant?(chatId: string, participantWid: string): Promise<void>;
  leaveGroup?(chatId: string): Promise<void>;
  dismantleManagedGroup?(input: {
    scopeId: string;
    chatId: string;
    reason?: string | undefined;
  }): Promise<PluginGroupDismantleResult>;
  explainPermission?(input: {
    actorIdentityId: string;
    action: string;
    scopeId: string;
    pluginId?: string | undefined;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    requiresCurrentManagedGroupMembership?: boolean | undefined;
    currentManagedGroupMembershipMode?: CurrentManagedGroupMembershipMode | undefined;
    allowCurrentManagedGroupMember?: boolean | undefined;
    targetIdentityId?: string | undefined;
  }): Promise<PluginPermissionExplanation>;
  platform: {
    workflowTransport?: Pick<TransportAdapter, 'sendText' | 'deleteMessage' | 'setGroupSubject'> | undefined;
    transport: Pick<
      TransportAdapter,
      'getGroupCapabilities' | 'sendPoll' | 'getPollSendReceipt' | 'releasePollSendReceipt'
    >;
    communityOperations?: PluginCommunityOperations | undefined;
  };
}

export interface PluginExternalActionMessaging {
  sendText(
    chatId: string,
    text: string,
    options?: SendTextOptions | undefined,
    signal?: AbortSignal | undefined
  ): Promise<OutboundSendResult>;
}

export interface PluginExternalActionContacts {
  resolveIdentityReference(reference: string, signal?: AbortSignal | undefined): Promise<StableIdentityAddressResolution>;
  getKnownContacts(signal?: AbortSignal | undefined): Promise<KnownContact[]>;
  isKnownContact(wid: string, signal?: AbortSignal | undefined): Promise<boolean>;
}

export interface PluginExternalActionRegistrationContext
  extends Omit<PluginServiceRegistrationContext, 'platform'> {
  crewCollection?: import('../../../packages/plugin-sdk/src/data-store').PluginCrewCollection | undefined;
  contacts?: import('../../../packages/plugin-sdk/src/contacts').PluginContactCapabilities | undefined;
  operator?: import('../../../packages/plugin-sdk/src/operator-actions').PluginOperatorCapabilities | undefined;
  releaseContext?: import('../../../packages/plugin-sdk/src/ai').PluginReleaseContext | undefined;
  commandContext?: (() => Omit<PluginCommandContext, 'router'>) | undefined;
  runtimeContext?: (() => import('./runtime/pluginRuntimeContext').PluginRuntimeContext) | undefined;
  sendText?: NonNullable<import('../../../packages/plugin-sdk/src/managed-group-plugin').ManagedGroupCapabilities['sendText']>;
  deleteMessage?: NonNullable<import('../../../packages/plugin-sdk/src/managed-group-plugin').ManagedGroupCapabilities['deleteMessage']>;
  probeCommunitySubgroupLink?: import('../../../packages/plugin-sdk/src/managed-group-plugin').ManagedGroupExternalActionContext['probeCommunitySubgroupLink'];
  whatsAppAccountId: string;
  runtimeBindingId: string;
  flowEngine: FlowEngine;
  platform: {
    messaging: PluginExternalActionMessaging;
    contacts: PluginExternalActionContacts;
    communityOperations?: PluginCommunityOperations | undefined;
  };
}

export interface PluginGroupDismantleResult {
  chatId: string;
  alreadyAbsent: boolean;
  removedWids: string[];
  failedRemovals: Array<{ wid: string; reason: string }>;
  archiveReplay: ChatArchiveReplayResult;
  steps: DismantleManagedGroupStep[];
  linkedParentChatId?: string | undefined;
  communityUnlinked: boolean;
  communityUnlinkFailed?: string | undefined;
  left: boolean;
  leaveFailed?: string | undefined;
  chatDeleted: boolean;
  chatDeleteFailed?: string | undefined;
  communityDeactivated?: boolean | undefined;
  communityDeactivateFailed?: string | undefined;
  managementMarkedLeft: boolean;
  managementMarkLeftFailed?: string | undefined;
}

import type { PluginAuthorization } from '../../../packages/plugin-sdk/src/access-types';

import type { BotHandler } from '../../../packages/plugin-sdk/src/execution';
export interface BotPlugin extends PluginAuthorization, BotHandler {
  registerInstallationConsoleOperations?: import('../../../packages/plugin-sdk/src/console-operations').ConsolePlugin['registerInstallationConsoleOperations'];
  registerConsoleOperations?: import('../../../packages/plugin-sdk/src/console-operations').ConsolePlugin['registerConsoleOperations'];
  manifest: PluginManifest;
  /** Read the explicit resource clock for this group, using only this plugin's account database. */
  resolveGroupTimezone?(context: {
    scopeId: string;
    groupWid: string;
    databases?: PluginDatabaseRegistry | undefined;
  }): { timezone: string; resourceId: string } | undefined | Promise<{ timezone: string; resourceId: string } | undefined>;
  /**
   * Core API 0.3.78 (Bot Profiles): this plugin's databases can be shared by the bots of a crew. Set it once the plugin
   * is safe with several writers (no exclusive in-memory caches, idempotent jobs, short transactions); the host then
   * keeps its databases in the crew's folder once the crew's data moved there. Default false (one set per bot).
   */
  crewSharedData?: boolean | undefined;
  registerCommands?(context: PluginCommandContext): void | Promise<void>;
  registerCancellations?(context: PluginCommandContext): PluginCancellationRegistration[] | void;
  registerHooks?(context: PluginRuntimeContext): PluginRuntimeHooks | void;
  registerAssistantTools?(context: PluginCommandContext): AssistantTool[] | void;
  registerServices?(context: PluginServiceRegistrationContext): PluginServiceRegistration[] | void;
  /** Core API 0.3.95: the plugin's durable functions (plugin SDK durable.ts, host jobs/pluginRuns.ts). */
  registerDurable?(context: PluginServiceRegistrationContext): import('../../../packages/plugin-sdk/src/durable').PluginDurableFunctions | void;
  registerExternalActions?(
    context: PluginExternalActionRegistrationContext
  ): PluginExternalActionRegistration[] | void;
  lifecycle?: PluginLifecycleHooks | undefined;
}

export * from '../../../packages/plugin-sdk/src/hooks';

export interface PluginLifecycleContext {
  migrateConfiguration?: import('../../../packages/plugin-sdk/src/plugin-lifecycle').PluginConfigurationMigrator | undefined;
  pluginId: string;
  whatsAppAccountId: string;
  /** Stable removal generation used to make retried removal hooks idempotent. */
  lifecycleOperationId?: string | undefined;
  fromVersion?: string | undefined;
  toVersion: string;
  fromDataVersion?: string | undefined;
  toDataVersion?: string | undefined;
  logger: Logger;
  pluginDataStore: PluginDataStore;
  databases?: PluginDatabaseRegistry | undefined;
  /** Exact persisted lookup owned by the platform identity service. */
  resolvePersistedIdentityId?(wid: string): Promise<string>;
  config?: Record<string, unknown> | undefined;
}

export interface PluginLifecycleHooks {
  onInstall?(ctx: PluginLifecycleContext): Promise<void>;
  onUpdate?(ctx: PluginLifecycleContext): Promise<void>;
  /** Must be idempotent for repeated calls with the same lifecycleOperationId. */
  onRemove?(ctx: PluginLifecycleContext): Promise<void>;
  migrateData?(ctx: PluginLifecycleContext): Promise<void>;
}
