import { PluginGroupDismantleResult } from '../../../../packages/plugin-sdk/src/managed-group-operations';
export { type PluginGroupDismantleResult } from '../../../../packages/plugin-sdk/src/managed-group-operations';
import type { ChatArchiveNativeHistoryCount, PluginChatArchiveExportInput, PluginNativeHistoryCountInput } from '../../../../packages/plugin-sdk/src/chat-archive';
export type { PluginChatArchiveExportInput } from '../../../../packages/plugin-sdk/src/chat-archive';
import type { PluginCoveredGroup } from '../../../../packages/plugin-sdk/src/hook-plugin';
import type { ScopeClock, ScopeClockContext } from '../../governance/scopes/scopeClock';
import type { Logger } from 'pino';
import type { AuditLogger } from '../../audit/auditLog';
import type {
  ChatArchiveExportDocument,
  ChatArchiveExportDocumentSet,
  ChatArchiveExportFormat,
  ChatArchiveExportOverflowStrategy,
  ChatArchivePolicy,
  ChatArchiveReplayResult
} from '../../chatArchive';
import type { AppConfig } from '../../config/runtimeConfig';
import type { PluginServiceCaller } from '../pluginServices';
import type { DismantleManagedGroupStep } from '../../governance/groups/groupLifecycle';
import type { CurrentManagedGroupMembershipMode } from '../../governance/authz/accessPlanes';
import type { MessageActor } from '../../identity/messageActor';
import type { StableIdentityAddressResolution } from '../../identity/identityAddressService';
import type { PluginScopedI18n } from '../../../../packages/plugin-sdk/src/durable-plugin';
import type { BotJobQueue } from '../../jobs/queue';
import type { FlowEngine } from '../../../adminBot/flows/flowEngine';
import type { CommandRouter } from '../../../adminBot/router/commandRouter';
import type {
  CommunityGroupSuggestion,
  CommunityGroupSuggestionRejectionResult,
  CreatedGroup,
  GroupCapabilities,
  GroupParticipant,
  GroupParticipantSnapshot,
  NormalizedMessage,
  OutboundSendResult,
  PollVoteReadback,
  PollVoteReadbackOptions,
  QuotePolicy,
  SendMediaOptions,
  SendTextOptions,
  TransportFile,
  WhatsAppUserProfileNames
} from '../../transport/transportTypes';
import type { PluginManifest } from '../manifest';
import type { PluginDataStore } from '../manager/pluginDataStore';
import type { PluginEphemeralStore } from './pluginEphemeralStore';
import type { PluginMediaStore } from './pluginMediaStore';
import type { PluginDatabaseRegistry } from './pluginDatabase';
import type {
  CommunitySuggestionTarget,
  CommunitySuggestionTargetInput
} from './pluginCommunityOperations';
import type {
  PluginCommandExecutionInput,
  PluginCommandExecutionResult,
  PluginCommandPreflight
} from './pluginCommandExecution';
import type { PluginAction } from './pluginActionTypes';
import type {
  AssistantChatSurface,
  AssistantAmbientConversationContext,
  AssistantConversationContext,
  AssistantInvocationKind,
  AssistantHelpSnapshot,
  AssistantPlatformContext,
  ResolveAssistantAmbientConversationInput,
  AssistantRunRegistry,
  AssistantSelfActivityReader,
  AssistantTool
} from '../../nlAssistant';

export type PluginGroupCapabilities = GroupCapabilities;

export interface PluginPermissionExplanation {
  allowed: boolean;
  reasons: string[];
}

export type PluginIdentityConfigMutationResult =
  | { kind: 'unknown-plugin'; pluginId: string }
  | { kind: 'unknown-key'; pluginId: string; key: string; knownKeys: string[] }
  | { kind: 'invalid-config'; pluginId: string; reason: string }
  | {
      kind: 'noop';
      reason: 'key-not-set' | 'already-default';
      pluginId: string;
      scopeId: string;
      identityId: string;
      key?: string | undefined;
      removedKeys: number;
    }
  | {
      kind: 'updated';
      pluginId: string;
      scopeId: string;
      identityId: string;
      updatedKeys: string[];
      removedKeys: number;
      removedKey?: string | undefined;
    };

export interface PluginRuntimeCatalog {
  commandDiscovery?: import('../../nlAssistant/discoveryCache').AssistantCommandDiscovery | undefined;
  listManifests(): PluginManifest[];
  enabledFor(pluginId: string, scopeId: string): Promise<boolean>;
  assistantIntegrationEnabled?(pluginId: string, scopeId: string): Promise<boolean>;
  configFor(pluginId: string, scopeId: string, actorIdentityId?: string | undefined): Promise<Record<string, unknown>>;
}

export type { PluginCoveredGroup } from '../../../../packages/plugin-sdk/src/hook-plugin';

export type { PluginEnabledScope } from '../../../../packages/plugin-sdk/src/integration-plugin';
import type { IntegrationRuntimeContext, PluginEnabledScope } from '../../../../packages/plugin-sdk/src/integration-plugin';

export interface PluginRuntimeContext {
  ai?: import('../../../../packages/plugin-sdk/src/ai').PluginAi | undefined;
  assistantPersonality?: import('../../nlAssistant/personalityStore').AssistantPersonalityStore | undefined;
  polls?: import('../../../../packages/plugin-sdk/src/host-polls').HostPolls | undefined;
  privatePolls?: import('../../../../packages/plugin-sdk/src/host-polls').HostPrivatePolls | undefined;
  crewCollection?: import('../../../../packages/plugin-sdk/src/data-store').PluginCrewCollection | undefined;
  contacts?: import('../../../../packages/plugin-sdk/src/contacts').PluginContactCapabilities | undefined;
  identityAccess?: import('../../../../packages/plugin-sdk/src/identity-access').PluginIdentityAccess | undefined;
  clockFor?(scopeId: string, context?: ScopeClockContext): Promise<ScopeClock>;
  pluginId: string;
  manifest: PluginManifest;
  config: AppConfig;
  logger: Logger;
  audit: AuditLogger;
  dataStore: PluginDataStore;
  ephemeralStore: PluginEphemeralStore;
  mediaStore?: PluginMediaStore | undefined;
  databases?: PluginDatabaseRegistry | undefined;
  services?: PluginServiceCaller | undefined;
  queue: BotJobQueue;
  enqueuePluginJob?(input: import('../../../../packages/plugin-sdk/src/jobs').PluginJobInput): Promise<void>;
  /** Core API 0.3.42: where the plugin's own queued private messages stand. */
  privateDeliveryStatus?: import('../../../../packages/plugin-sdk/src/private-delivery').PluginPrivateDeliveryStatus | undefined;
  /** Core API 0.3.61: how long private messages to these people would take under the bot's limits. */
  privateDeliveryEstimate?: import('../../../../packages/plugin-sdk/src/private-delivery').PluginPrivateDeliveryEstimate | undefined;
  i18n: PluginScopedI18n;
  messageSlotsWithAttachments?: IntegrationRuntimeContext<unknown>['messageSlotsWithAttachments'];
  flowEngine?: FlowEngine | undefined;

  configFor(scopeId: string, actorIdentityId?: string | undefined): Promise<Record<string, unknown>>;
  enabledFor(scopeId: string): Promise<boolean>;
  setConfig?(scopeId: string, config: Record<string, unknown>): Promise<void>;
  catalog?: PluginRuntimeCatalog | undefined;
  botCapabilitiesFor?(groupWid: string): Promise<PluginGroupCapabilities | undefined>;
  getGroupParticipants?(groupWid: string): Promise<GroupParticipant[]>;
  getGroupMembershipRequests?(groupWid: string): Promise<import('../../../../packages/plugin-sdk/src/transport').GroupMembershipRequest[]>;
  getUserProfileNames?(wids: string[]): Promise<WhatsAppUserProfileNames[]>;
  getAuthoritativeGroupParticipantSnapshot?(groupWid: string): Promise<GroupParticipantSnapshot>;
  isKnownContact?(wid: string): Promise<boolean>;
  getCurrentBotWid?(): Promise<string | undefined>;
  getOperatorBots?: import('../../../../packages/plugin-sdk/src/operator-bots').PluginGetOperatorBots | undefined;
  transportProviderReady?(providerId: string): Promise<boolean>;
  resolveIdentityAddress?(wid: string): Promise<StableIdentityAddressResolution>;
  resolveStableIdentityById?(identityId: string): Promise<StableIdentityAddressResolution>;
  protectedWidsForActions?(): Promise<string[]>;
  pollVoteReadbackFor?(pollWaMsgId: string, options?: PollVoteReadbackOptions): Promise<PollVoteReadback>;
  releasePollSendReceipt?(
    chatId: string,
    idempotencyKey: string
  ): Promise<boolean>;
  communityGroupWidForScope?(scopeId: string): Promise<string | undefined>;
  communityAnnouncementGroupWidForScope?(scopeId: string): Promise<string | undefined>;
  resolveCommunitySuggestionTarget?(
    input: CommunitySuggestionTargetInput
  ): Promise<CommunitySuggestionTarget>;
  listCommunityGroupSuggestions?(
    communityJid: string,
    joinedSubgroupHintJid: string
  ): Promise<CommunityGroupSuggestion[]>;
  rejectCommunityGroupSuggestion?(
    suggestion: CommunityGroupSuggestion,
    joinedSubgroupHintJid: string
  ): Promise<CommunityGroupSuggestionRejectionResult>;
  communityParentGroupWidForGroup?(groupWid: string): Promise<string | undefined>;
  isCommunityChildGroup?(groupWid: string): Promise<boolean>;
  listEnabledScopes?(): Promise<PluginEnabledScope[]>;
  coveredGroupsForScope?(scopeId: string): Promise<PluginCoveredGroup[]>;
  /** Community or standalone scope that owns member preferences and editions. */
  memberScopeFor?: import('../../../../packages/plugin-sdk/src/hook-plugin').PluginMemberScopeFor | undefined;
  accessRestrictionsForScope?: import('../../../../packages/plugin-sdk/src/access-restrictions').PluginAccessRestrictionsForScope | undefined;
  permissionHoldersForScope?: import('../../../../packages/plugin-sdk/src/permission-holders').PluginPermissionHoldersForScope | undefined;
  permissionSuspensionsForScope?: import('../../../../packages/plugin-sdk/src/permission-suspensions').PluginPermissionSuspensionsForScope | undefined;
  suspendablePermissionsForScope?: import('../../../../packages/plugin-sdk/src/permission-suspensions').PluginSuspendablePermissionsForScope | undefined;
  privateTextReceipt?: ((scopeId: string, key: string) => Promise<'MISSING' | 'PENDING' | 'RETRYING' | 'SENT' | 'FAILED'>) | undefined;
  newcomerGuideFor?: import('../../../../packages/plugin-sdk/src/newcomer-guide').PluginNewcomerGuideFor | undefined;
  currentMemberIdentityIdsForScope?(scopeId: string): Promise<string[]>;
  /** One enrolled group. Archived sticker offers use this and do not list every group. */
  archivedCoveredGroup?(scopeId: string, groupWid: string): Promise<PluginCoveredGroup | undefined>;
  /** Recorded membership for one identity. Archived sticker offers do not ask WhatsApp. */
  recordedScopeMember?(scopeId: string, identityId: string): Promise<boolean>;
  getGroupInviteCode?(groupWid: string): Promise<string | null>;
  exportChatArchive?(input: PluginChatArchiveExportInput): Promise<ChatArchiveExportDocument>;
  exportChatArchiveSet?(input: PluginChatArchiveExportInput): Promise<ChatArchiveExportDocumentSet>;
  /** Core API 0.3.72: what a native history share could carry from the archive. */
  countNativeHistory?(input: PluginNativeHistoryCountInput): Promise<ChatArchiveNativeHistoryCount>;
  archivedStickers?: import('../../../../packages/plugin-sdk/src/chat-archive').PluginArchivedStickers;
  accountStickers?: import('../../../../packages/plugin-sdk/src/integration-plugin').PluginAccountStickers;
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
    permissionAllowedByDefault?: boolean | undefined;
    targetIdentityId?: string | undefined;
  }): Promise<PluginPermissionExplanation>;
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
  assistantHelpSnapshotFor?(input: {
    message: NormalizedMessage;
    actor: MessageActor;
    scopeId: string;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    surface: AssistantChatSurface;
  }): Promise<AssistantHelpSnapshot | undefined>;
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
  assistantReplyMedia?: import('../../nlAssistant/replyMedia').AssistantReplyMediaSource | undefined;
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
  sendAssistantStatusText?(input: { chatId: string; text: string } & SendTextOptions): Promise<void>;
  pinMessage?(messageId: string, durationSeconds: number): Promise<void>;
  unpinMessage?(messageId: string): Promise<void>;
  editMessage?(messageId: string, text: string, options?: SendTextOptions): Promise<void>;
  sendText?(chatId: string, text: string, options?: SendTextOptions | undefined): Promise<OutboundSendResult>;
  sendMedia?(
    chatId: string,
    file: TransportFile,
    options?: SendMediaOptions | undefined
  ): Promise<OutboundSendResult>;
  deleteMessage?(messageId: string): Promise<import('../../transport/transportTypes').MessageDeletionResult>;
  setGroupSubject?(chatId: string, subject: string): Promise<void>;
}
