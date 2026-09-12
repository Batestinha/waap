import type { ScopeClock, ScopeClockContext } from '../governance/scopes/scopeClock';
import type { Logger } from 'pino';
import type { AuditLogger } from '../audit/auditLog';
import type { ChatArchivePolicy, ChatArchiveReplayResult } from '../chatArchive';
import type { AppConfig } from '../config/runtimeConfig';
import type { DismantleManagedGroupResult, DismantleManagedGroupStep } from '../governance/groups/groupLifecycle';
import type { CurrentManagedGroupMembershipMode } from '../governance/authz/accessPlanes';
import type { MessageActor } from '../identity/messageActor';
import type { StableIdentityAddressResolution } from '../identity/identityAddressService';
import type { I18nService } from '../i18n';
import type { PermissionManager } from '../governance/permissions/permissionManager';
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
import type { PluginCommandExecutionInput, PluginCommandExecutionResult } from './runtime/pluginCommandExecution';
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
  AssistantTool
} from '../nlAssistant';
import type {
  PluginIdentityConfigMutationResult,
  PluginPermissionExplanation,
  PluginRuntimeCatalog,
  PluginRuntimeContext
} from './runtime/pluginRuntimeContext';

export interface PluginCommandContext {
  clockFor?(scopeId: string, context?: ScopeClockContext): Promise<ScopeClock>;
  router: CommandRouter;
  permissions: PermissionManager;
  config: AppConfig;
  flowEngine: FlowEngine;
  queue: BotJobQueue;
  i18n: I18nService;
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
  currentMemberIdentityIdsForScope?: PluginRuntimeContext['currentMemberIdentityIdsForScope'] | undefined;
  getGroupInviteCode?(groupWid: string): Promise<string | null>;
  ensureChatArchivePolicyForScope?(scopeId: string): Promise<ChatArchivePolicy>;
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
  i18n: I18nService;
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
  currentMemberIdentityIdsForScope?: PluginRuntimeContext['currentMemberIdentityIdsForScope'] | undefined;
  getGroupInviteCode?(groupWid: string): Promise<string | null>;
  ensureChatArchivePolicyForScope?(scopeId: string): Promise<ChatArchivePolicy>;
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

export interface PluginCancellationRequest {
  message: NormalizedMessage;
  actor: MessageActor;
  actorIdentityId: string;
  actorWid: string;
  scopeIds: string[];
  cancelledFlows: FlowSessionSnapshot[];
}

export interface PluginCancellationResult {
  workflowId: string;
  cancelled: boolean;
  text?: string | undefined;
  reason?: string | undefined;
}

export interface PluginCancellationRegistration {
  workflowId: string;
  cancel(input: PluginCancellationRequest): Promise<PluginCancellationResult | undefined> | PluginCancellationResult | undefined;
}

export interface BotPlugin {
  manifest: PluginManifest;
  /** Read the explicit resource clock for this group, using only this plugin's account database. */
  resolveGroupTimezone?(context: {
    scopeId: string;
    groupWid: string;
    databases?: PluginDatabaseRegistry | undefined;
  }): { timezone: string; resourceId: string } | undefined | Promise<{ timezone: string; resourceId: string } | undefined>;
  registerCommands?(context: PluginCommandContext): void | Promise<void>;
  registerCancellations?(context: PluginCommandContext): PluginCancellationRegistration[] | void;
  registerHooks?(context: PluginRuntimeContext): PluginRuntimeHooks | void;
  registerAssistantTools?(context: PluginCommandContext): AssistantTool[] | void;
  registerServices?(context: PluginServiceRegistrationContext): PluginServiceRegistration[] | void;
  registerExternalActions?(
    context: PluginExternalActionRegistrationContext
  ): PluginExternalActionRegistration[] | void;
  lifecycle?: PluginLifecycleHooks | undefined;
}

export interface PluginBaseEvent {
  pluginId: string;
  scopeId: string;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
  receivedAt: Date;
}

export interface PluginMessageEvent extends PluginBaseEvent {
  message: NormalizedMessage;
  actor: MessageActor;
  actorIdentityId: string;
  actorWid: string;
  isCommandLike: boolean;
  mentionsBot: boolean;
  isQuoteReplyToBot?: boolean | undefined;
  botIdentityId?: string | undefined;
}

/**
 * Deliberately excludes message content and media metadata. Plugins that opt in
 * to private-message delivery may use this envelope only to look up a durable
 * route they already own.
 */
export interface PluginPrivateMessageRoutingEnvelope {
  pluginId: string;
  chatId: string;
  actorIdentityId: string;
  receivedAt: Date;
}

export type PluginPrivateMessageRoute =
  | {
      scopeId: string;
      groupWid: string;
      groupId?: string | undefined;
    }
  | {
      /** Handler-authorized direct scope, bound to the exact originating chat. */
      scopeId: `direct:${string}`;
      privateChatId: string;
    };

/**
 * Deliberately excludes ballot selections and delivery addresses. A plugin may
 * use the provider poll message ID and stable voter identity only to resolve a
 * durable private-ballot route it already owns.
 */
export interface PluginPrivatePollVoteRoutingEnvelope {
  pluginId: string;
  pollWaMsgId: string;
  voterIdentityId: string;
  receivedAt: Date;
}

export interface PluginPrivatePollVoteRoute {
  scopeId: string;
  groupWid: string;
  groupId?: string | undefined;
}

/**
 * An identity principal resolved by the platform before a participant event is
 * exposed to plugins. Addresses are delivery metadata only; plugins must use
 * identityId for equality, authorization, and deduplication.
 */
export interface PluginParticipantIdentity {
  identityId: string;
  displayName?: string | undefined;
  sourceWid: string;
  deliveryChatId: string;
  canonicalWid: string;
  mentionWid: string;
  addressBookWid: string;
}

export interface PluginParticipantChangeEvent extends PluginBaseEvent {
  eventId: string;
  chatId: string;
  occurredAt?: Date | undefined;
  groupDisplayName?: string | undefined;
  actorIdentity?: PluginParticipantIdentity | undefined;
  affectedIdentities: PluginParticipantIdentity[];
  botIdentityIds: string[];
  action:
    | 'join'
    | 'leave'
    | 'add'
    | 'remove'
    | 'promote'
    | 'demote'
    | 'membership_request'
    | 'membership_approved'
    | 'membership_rejected'
    | 'unknown';
}

export interface PluginGroupScopeCoveredEvent extends PluginBaseEvent {
  chatId: string;
  groupDisplayName?: string | undefined;
  source: 'community-inheritance';
  communityGroupWid?: string | undefined;
  linkedParentChatId?: string | undefined;
  previousEnrollmentStatus?: string | undefined;
  newEnrollmentStatus?: string | undefined;
  previousManagementMode?: string | undefined;
  newManagementMode?: string | undefined;
}

export interface PluginPollVotePluginEvent extends PluginBaseEvent {
  vote: PluginPollVote;
}

/**
 * A poll vote whose principal and delivery address were projected by the
 * platform identity service. Plugins must key voter state by voterIdentityId;
 * voterWid is delivery metadata only.
 */
export interface PluginPollVote extends PollVoteUpdate {
  voterIdentityId: string;
}

export interface PluginJobEvent extends PluginBaseEvent {
  jobName: string;
  payload: unknown;
  runAt: Date;
}

export type PluginGroupDismantleSource =
  | { kind: 'runtime_action'; actionId: string; reason?: string | undefined }
  | { kind: 'native_control'; controlId: string; reason?: string | undefined }
  | { kind: 'plugin_action'; pluginId: string; actionType: string; reason?: string | undefined };

export interface PluginGroupDismantledEvent extends PluginBaseEvent {
  chatId: string;
  result: DismantleManagedGroupResult;
  source?: PluginGroupDismantleSource | undefined;
}

export interface PluginRuntimeHooks {
  onShutdown?(): Promise<void> | void;
  resolvePrivateMessageRoute?(
    envelope: PluginPrivateMessageRoutingEnvelope
  ): Promise<PluginPrivateMessageRoute | void> | PluginPrivateMessageRoute | void;
  resolvePrivatePollVoteRoute?(
    envelope: PluginPrivatePollVoteRoutingEnvelope
  ): Promise<PluginPrivatePollVoteRoute | void> | PluginPrivatePollVoteRoute | void;
  onMessage?(event: PluginMessageEvent): Promise<PluginAction[] | void> | PluginAction[] | void;
  onParticipantChange?(
    event: PluginParticipantChangeEvent
  ): Promise<PluginAction[] | void> | PluginAction[] | void;
  onGroupScopeCovered?(
    event: PluginGroupScopeCoveredEvent
  ): Promise<PluginAction[] | void> | PluginAction[] | void;
  onPollVote?(event: PluginPollVotePluginEvent): Promise<PluginAction[] | void> | PluginAction[] | void;
  onPluginJob?(job: PluginJobEvent): Promise<PluginAction[] | void> | PluginAction[] | void;
  onGroupDismantled?(event: PluginGroupDismantledEvent): Promise<void> | void;
}

export interface PluginLifecycleContext {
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
