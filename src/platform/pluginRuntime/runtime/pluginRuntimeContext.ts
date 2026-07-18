import type { Logger } from 'pino';
import type { AuditLogger } from '../../audit/auditLog';
import type {
  ChatArchiveExportDocument,
  ChatArchiveExportFormat,
  ChatArchivePolicy,
  ChatArchiveReplayResult
} from '../../chatArchive';
import type { AppConfig } from '../../config/runtimeConfig';
import type { PluginServiceCaller } from '../pluginServices';
import type { DismantleManagedGroupStep } from '../../governance/groups/groupLifecycle';
import type { MessageActor } from '../../identity/messageActor';
import type { PrivateRecipientResolution } from '../../identity/privateRecipientResolver';
import type { I18nService } from '../../i18n';
import type { BotJobQueue } from '../../jobs/queue';
import type { FlowEngine } from '../../../adminBot/flows/flowEngine';
import type { CommandRouter } from '../../../adminBot/router/commandRouter';
import type {
  CreatedGroup,
  GroupCapabilities,
  GroupParticipant,
  NormalizedMessage,
  OutboundSendResult,
  PollVoteUpdate,
  QuotePolicy
} from '../../transport/transportTypes';
import type { PluginManifest } from '../manifest';
import type { PluginDataStore } from '../manager/pluginDataStore';
import type { PluginEphemeralStore } from './pluginEphemeralStore';
import type { PluginMediaStore } from './pluginMediaStore';
import type { PluginDatabaseRegistry } from './pluginDatabase';
import type { ManagedCommunitySubgroupCreationPolicy } from './pluginCommunityOperations';
import type {
  PluginCommandExecutionInput,
  PluginCommandExecutionResult
} from './pluginCommandExecution';
import type { PluginAction } from './pluginActionTypes';
import type {
  AssistantChatSurface,
  AssistantConversationContext,
  AssistantInvocationKind,
  AssistantPlatformContext,
  AssistantRunRegistry,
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
  listManifests(): PluginManifest[];
  enabledFor(pluginId: string, scopeId: string): Promise<boolean>;
  configFor(pluginId: string, scopeId: string, actorWid?: string | undefined): Promise<Record<string, unknown>>;
}

export interface PluginCoveredGroup {
  scopeId: string;
  groupId: string;
  groupWid: string;
  groupDisplayName?: string | undefined;
  managementMode: 'OBSERVE' | 'ASSIST' | 'MANAGE';
}

export interface PluginChatArchiveExportInput {
  scopeId: string;
  actorWid: string;
  chatId: string;
  format: ChatArchiveExportFormat;
  since?: Date | undefined;
  until?: Date | undefined;
  skipAuthorization?: boolean | undefined;
}

export interface PluginRuntimeContext {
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
  i18n: I18nService;
  flowEngine?: FlowEngine | undefined;

  configFor(scopeId: string, actorWid?: string | undefined): Promise<Record<string, unknown>>;
  enabledFor(scopeId: string): Promise<boolean>;
  setConfig?(scopeId: string, config: Record<string, unknown>): Promise<void>;
  catalog?: PluginRuntimeCatalog | undefined;
  botCapabilitiesFor?(groupWid: string): Promise<PluginGroupCapabilities | undefined>;
  getGroupParticipants?(groupWid: string): Promise<GroupParticipant[]>;
  getCurrentBotWid?(): Promise<string | undefined>;
  resolvePrivateRecipient?(wid: string): Promise<PrivateRecipientResolution>;
  protectedWidsForActions?(): Promise<string[]>;
  pollVotesFor?(pollWaMsgId: string): Promise<PollVoteUpdate[]>;
  communityGroupWidForScope?(scopeId: string): Promise<string | undefined>;
  communityAnnouncementGroupWidForScope?(scopeId: string): Promise<string | undefined>;
  communityParentGroupWidForGroup?(groupWid: string): Promise<string | undefined>;
  isCommunityChildGroup?(groupWid: string): Promise<boolean>;
  coveredGroupsForScope?(scopeId: string): Promise<PluginCoveredGroup[]>;
  doasPublishPoll?(input: DoasPollPublishInput): Promise<OutboundSendResult>;
  getGroupInviteCode?(groupWid: string): Promise<string | null>;
  exportChatArchive?(input: PluginChatArchiveExportInput): Promise<ChatArchiveExportDocument>;
  ensureChatArchivePolicyForScope?(scopeId: string): Promise<ChatArchivePolicy>;
  createManagedCommunitySubgroup?(input: {
    scopeId: string;
    actorWid: string;
    title: string;
    description?: string | undefined;
    participantWids: string[];
    parentCommunityWid: string;
    creationPolicy: ManagedCommunitySubgroupCreationPolicy;
  }): Promise<{
    created: CreatedGroup;
    participantCount?: number | undefined;
  }>;
  createGroup?(input: {
    title: string;
    participantWids: string[];
    parentGroupWid?: string | undefined;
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
    actorWid: string;
    action: string;
    scopeId: string;
    pluginId?: string | undefined;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    requiresCurrentManagedGroupMembership?: boolean | undefined;
    allowCurrentManagedGroupMember?: boolean | undefined;
  }): Promise<PluginPermissionExplanation>;
  executeCommand?(input: PluginCommandExecutionInput): Promise<PluginCommandExecutionResult>;
  executeAssistantToolPluginActions?(input: {
    tool: AssistantTool;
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
  sendAssistantStatusText?(input: {
    chatId: string;
    text: string;
    quotePolicy?: QuotePolicy | undefined;
    quotedMessageId?: string | undefined;
  }): Promise<void>;
}

export interface DoasPollPublishInput {
  actorWid: string;
  scopeId: string;
  groupId?: string | undefined;
  groupWid: string;
  question: string;
  options: string[];
  allowMultipleAnswers?: boolean | undefined;
  reason?: string | undefined;
  sourcePluginId?: string | undefined;
}

export interface PluginGroupDismantleResult {
  chatId: string;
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
