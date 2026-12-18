import type { PluginAuthorization } from './access-types';
import type { DurablePluginCommandContext, DurablePluginRuntimeContext, DurablePluginServiceContext, DurableCommandRuntime } from './durable-plugin';
import { requireDurableCommandRuntime } from './durable-plugin';
import type { PluginCoveredGroup } from './hook-plugin';
import type { PluginLifecycleHooks, PluginLogger } from './plugin-lifecycle';
import type { PluginManifest } from './manifest';
import type { PluginIdentityAccess } from './identity-access';
import type { PluginExternalActionRegistration } from './external-actions';
import type { PluginDatabaseRegistry } from './database';
import type { PluginRuntimeHooks } from './hooks';
import type { PluginCancellationRegistration } from './cancellations';
import type { PluginServiceRegistration } from './services';
import type { AssistantTool } from './assistant-tools';
import type { PluginWhatsAppAdministration } from './whatsapp-administration';
export type { PluginWhatsAppAdministration, WhatsAppAdministrationOperation, WhatsAppAdministrationResult } from './whatsapp-administration';
import type { PluginChatArchiveExportInput, ChatArchiveExportDocument, ChatArchiveExportDocumentSet } from './chat-archive';
import type { CommunitySuggestionTargetInput, CommunitySuggestionTarget, PluginGroupDismantleResult, PluginCommunityOperations } from './managed-group-operations';
import type { GroupCapabilities, GroupParticipant, WhatsAppUserProfileNames, CommunityGroupSuggestion, CommunityGroupSuggestionRejectionResult,
  CreatedGroup, SendTextOptions, SendMediaOptions, TransportFile, OutboundSendResult, MessageDeletionResult, TransportAdapter, QuotePolicy, GroupMetadataSnapshot, CommunityLinkedGroup, CommunitySubgroupLinkProbe } from './transport';

export interface PluginSubgroupLinkProbeInput {
  subgroupChatId: string;
  parentCommunityJid: string;
  requiredParticipants: Array<{ identityId: string; participantWid: string }>;
}

export interface ManagedGroupExternalActionContext<Configuration = unknown> extends ManagedGroupRuntimeContext<Configuration> {
  unitId?: string | undefined;
  profileId?: string | undefined;
  releaseContext?: import('./ai').PluginReleaseContext | undefined;
  commandContext?: (() => ManagedGroupOperationContext<Configuration>) | undefined;
  runtimeContext?: (() => ManagedGroupRuntimeContext<Configuration>) | undefined;
  probeCommunitySubgroupLink?: ((input: PluginSubgroupLinkProbeInput) => Promise<CommunitySubgroupLinkProbe>) | undefined;
}

export interface ManagedGroupCapabilities {
  listEnabledScopes?(): Promise<import('./integration-plugin').PluginEnabledScope[]>;
  identityAccess?: PluginIdentityAccess | undefined;
  catalog?: {
    listManifests(): PluginManifest[];
    enabledFor(pluginId: string, scopeId: string): Promise<boolean>;
    configFor(pluginId: string, scopeId: string, actorIdentityId?: string): Promise<Record<string, unknown>>;
  } | undefined;
  getGroupMetadataSnapshot?(groupWid: string): Promise<GroupMetadataSnapshot>;
  getCommunityLinkedGroups?(parentCommunityWid: string): Promise<CommunityLinkedGroup[]>;
  setConfig?(scopeId: string, config: Record<string, unknown>): Promise<void>;
  sendAssistantStatusText?: ((input: { chatId: string; text: string } & SendTextOptions) => Promise<void>) | undefined;
  botCapabilitiesFor?(groupWid: string): Promise<GroupCapabilities | undefined>;
  getGroupParticipants?(groupWid: string): Promise<GroupParticipant[]>;
  getUserProfileNames?(wids: string[]): Promise<WhatsAppUserProfileNames[]>;
  isKnownContact?(wid: string): Promise<boolean>;
  transportProviderReady?(providerId: string): Promise<boolean>;
  protectedWidsForActions?(): Promise<string[]>;
  communityGroupWidForScope?: ((scopeId: string) => Promise<string | undefined>) | undefined;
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
  getGroupInviteCode?(groupWid: string): Promise<string | null>;
  exportChatArchive?(input: PluginChatArchiveExportInput): Promise<ChatArchiveExportDocument>;
  exportChatArchiveSet?(input: PluginChatArchiveExportInput): Promise<ChatArchiveExportDocumentSet>;
  createGroup?(input: {
    title: string;
    participantWids: string[];
    autoSendInviteV4?: boolean | undefined;
  }): Promise<CreatedGroup>;
  registerManagedGroup?(input: {
    unitId?: string | undefined;
    profileId?: string | undefined;
    /** @deprecated Use unitId for data and profileId for settings. */
    scopeId: string;
    chatId: string;
    displayName?: string | undefined;
  }): Promise<void>;
  detachManagedGroup?(input: {
    unitId?: string | undefined;
    profileId?: string | undefined;
    /** @deprecated Use unitId for data and profileId for settings. */
    scopeId: string;
    chatId: string;
  }): Promise<void>;
  removeParticipant?(chatId: string, participantWid: string): Promise<void>;
  leaveGroup?(chatId: string): Promise<void>;
  dismantleManagedGroup?(input: {
    unitId?: string | undefined;
    profileId?: string | undefined;
    /** @deprecated Use unitId for data and profileId for settings. */
    scopeId: string;
    chatId: string;
    reason?: string | undefined;
  }): Promise<PluginGroupDismantleResult>;
  sendText?(chatId: string, text: string, options?: SendTextOptions | undefined): Promise<OutboundSendResult>;
  sendMedia?(
    chatId: string,
    file: TransportFile,
    options?: SendMediaOptions | undefined
  ): Promise<OutboundSendResult>;
  deleteMessage?(messageId: string): Promise<MessageDeletionResult>;
  setGroupSubject?(chatId: string, subject: string): Promise<void>;
  coveredGroupsForScope?: ((scopeId: string) => Promise<PluginCoveredGroup[]>) | undefined;
  /** Core API 0.3.24: active moderation standings in a scope where the plugin is enabled. */
  /** Community or standalone scope that owns member preferences and editions. */
  memberScopeFor?: import('./hook-plugin').PluginMemberScopeFor | undefined;
  memberStandingsForScope?: import('./member-standing').PluginMemberStandingsForScope | undefined;
  /** Core API 0.3.77: the plugin's own active permission suspensions in an enabled scope. */
  /** Core API 0.3.77: what the plugin could suspend in an enabled scope, and whether the operator allows it. */
  /** Durable outbox status for a private text sent with this plugin, scope and idempotency key. */
  privateTextReceipt?: ((scopeId: string, key: string) => Promise<'MISSING' | 'PENDING' | 'RETRYING' | 'SENT' | 'FAILED'>) | undefined;
  /** Core API 0.3.25: a member guide for a scope where the plugin is enabled, built from the /help data. */
  newcomerGuideFor?: import('./newcomer-guide').PluginNewcomerGuideFor | undefined;
  currentMemberIdentityIdsForScope?: ((scopeId: string) => Promise<string[]>) | undefined;
}
export interface ManagedGroupCommandContext<Configuration = unknown> extends DurablePluginCommandContext<Configuration>, ManagedGroupCapabilities {
  unitId?: string | undefined;
  profileId?: string | undefined;
  logger?: PluginLogger | undefined;
  /** Core API 0.3.64. WhatsApp group and community administration for an authorized command. */
  whatsappAdministration?: PluginWhatsAppAdministration | undefined;
}
export type ManagedGroupOperationContext<Configuration = unknown> = Omit<ManagedGroupCommandContext<Configuration>, 'router'>;
export interface ManagedGroupRuntimeContext<Configuration = unknown> extends DurablePluginRuntimeContext<Configuration>, ManagedGroupCapabilities {
  unitId?: string | undefined;
  profileId?: string | undefined;
  logger: PluginLogger;
}
export interface ManagedGroupServiceContext<Configuration = unknown> extends DurablePluginServiceContext<Configuration>, ManagedGroupCapabilities {
  unitId?: string | undefined;
  profileId?: string | undefined;
  logger: PluginLogger;
  platform: { transport: DurablePluginServiceContext['platform']['transport']; communityOperations?: PluginCommunityOperations | undefined;
    workflowTransport?: Pick<TransportAdapter, 'sendText' | 'deleteMessage' | 'setGroupSubject'> | undefined };
}
export function requireManagedGroupCommandRuntime<Configuration>(context: ManagedGroupOperationContext<Configuration>): ManagedGroupCommandRuntime<Configuration> {
  return { ...requireDurableCommandRuntime(context),
    ...(context.communityGroupWidForScope ? { communityGroupWidForScope: context.communityGroupWidForScope } : {}),
    ...(context.sendAssistantStatusText ? { sendAssistantStatusText: context.sendAssistantStatusText } : {}) };
}
export type ManagedGroupCommandRuntime<Configuration = unknown> =
  Omit<DurableCommandRuntime<Configuration>, 'databases' | 'mediaStore' | 'services'>
  & Partial<Pick<DurableCommandRuntime<Configuration>, 'databases' | 'mediaStore' | 'services'>>
  & Pick<ManagedGroupCapabilities, 'communityGroupWidForScope' | 'sendAssistantStatusText'>;
export function pluginWorkflowOperationContext<Configuration>(context: ManagedGroupServiceContext<Configuration>): ManagedGroupOperationContext<Configuration> {
  if (!context.flowEngine || !context.enqueuePluginJob) throw new Error('Plugin workflow runtime is unavailable');
  return { ...context, flowEngine: context.flowEngine,
    releasePollSendReceipt: (chatId, key) => {
      if (!context.platform.transport.releasePollSendReceipt) throw new Error('Poll receipt release is unavailable');
      return context.platform.transport.releasePollSendReceipt(chatId, key, context.pluginId, { requiredProviderId: 'whatsmeow' });
    } };
}
export interface ManagedGroupPlugin<Configuration = unknown> extends PluginAuthorization {
  registerConsoleOperations?: import('./console-operations').ConsolePlugin['registerConsoleOperations'];
  manifest: PluginManifest;
  resolveGroupTimezone?(context: { scopeId: string; groupWid: string; databases?: PluginDatabaseRegistry | undefined }):
    { timezone: string; resourceId: string } | undefined | Promise<{ timezone: string; resourceId: string } | undefined>;
  lifecycle?: PluginLifecycleHooks | undefined;
  /**
   * Core API 0.3.78 (Bot Profiles): this plugin's databases can be shared by the bots of a crew. Set it once the plugin
   * is safe with several writers (no exclusive in-memory caches, idempotent jobs, short transactions); the host then
   * keeps its databases in the crew's folder once the crew's data moved there. Default false (one set per bot).
   */
  crewSharedData?: boolean | undefined;
  registerCommands?(context: ManagedGroupCommandContext<Configuration>): void | Promise<void>;
  registerCancellations?(context: ManagedGroupCommandContext<Configuration>): PluginCancellationRegistration[] | void;
  registerHooks?(context: ManagedGroupRuntimeContext<Configuration>): PluginRuntimeHooks | void;
  registerAssistantTools?(context: ManagedGroupCommandContext<Configuration>): AssistantTool[] | void;
  registerServices?(context: ManagedGroupServiceContext<Configuration>): PluginServiceRegistration[] | void;
  registerExternalActions?(context: ManagedGroupExternalActionContext<Configuration>): PluginExternalActionRegistration<any, any>[] | void;
  /** Core API 0.3.95: the plugin's durable functions by name (durable.ts). */
  registerDurable?(context: ManagedGroupServiceContext<Configuration>): import('./durable').PluginDurableFunctions | void;
}
