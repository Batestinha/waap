import { stagingWorker } from '../worker/channel';
import { DBOS } from '@dbos-inc/dbos-sdk';
import type { OperationalAssignments, OperationalRoute } from '../../governance/crews/operationalAssignments';
import { operationalArchiveReference, type OperationalRecovery } from '../../governance/crews/operationalWorkRecovery';
import { dispatchedJobPluginId } from '../manager/retiredPluginAliases';
import { crewMessageWorkKey, type CrewWorkArbiter } from '../../governance/crews/crewWork';
import type { CrewAddressing } from '../../governance/crews/crewAddressing';
import { decidePrivateContext, type PrivateContext, type PrivateContextResolver } from '../../governance/units/privateContextResolver';
import type { UnitKeyedPluginSettings } from '../../governance/units/pluginUnitSettings';
import { pluginDeploymentConfig } from './pluginDeploymentConfig';
import { loggableError } from '../../logging/errorDetails';
import type {
  ChatArchiveNativeHistoryCount, PluginArchivedSticker, PluginArchivedStickers, PluginNativeHistoryCountInput
} from '../../../../packages/plugin-sdk/src/chat-archive';
import type { TransportFile } from '../../transport/transportTypes';
import { arrivalAction, type ArrivalRequests } from './arrivalKind';
import type { PluginAccountStickers } from '../../../../packages/plugin-sdk/src/integration-plugin';
import type { UnitClockContext } from '../../governance/scopes/unitClock';
import { currentInvocationUnitId, currentUnitClockContext, withUnitClockContext } from '../../governance/scopes/unitClockContext';
import { botSendOriginForPlugin, withBotSendOrigin } from '../../delivery/sendOrigin';
import type { Logger } from 'pino';
import type { AuditLogger } from '../../audit/auditLog';
import type { ChatArchiveExportDocument, ChatArchiveExportDocumentSet } from '../../chatArchive';
import { pluginAi } from './pluginAi';
import { pluginLanguageService, type I18nService } from '../../i18n/i18nService';
import type { MessageActor } from '../../identity/messageActor';
import type { StableIdentityAddressResolution } from '../../identity/identityAddressService';
import type { AppConfig } from '../../config/runtimeConfig';
import { enqueuePluginJob, type BotJobQueue } from '../../jobs/queue';
import type { PluginJobInput } from '../../../../packages/plugin-sdk/src/jobs';
import type {
  CommunityGroupSuggestion,
  CommunityGroupSuggestionRejectionResult,
  CreatedGroup,
  NormalizedMessage,
  NormalizedParticipantChangeEvent,
  PollVoteReadback,
  PollVoteReadbackOptions,
  PollVoteUpdate,
  GroupCapabilities
} from '../../transport/transportTypes';
import type { PluginEventSubscription } from '../manifest';
import type { PluginServiceRegistryProvider } from '../pluginServices';
import { PrismaPluginDataStore, type PluginDataStore } from '../manager/pluginDataStore';
import type { PluginManager } from '../manager/pluginManager';
import type {
  BotPlugin,
  PluginGroupDismantledEvent,
  PluginGroupDismantleSource,
  PluginGroupUnitCoveredEvent,
  PluginJobEvent,
  PluginMessageEvent,
  PluginParticipantChangeEvent,
  PluginPrivateMessageRoute,
  PluginPrivatePollVoteRoute,
  PluginPollVotePluginEvent,
  PluginRuntimeHooks,
  PluginUnitTransferredEvent
} from '../types';
import type { PluginAction } from './pluginActionTypes';
import type { PluginActionOutcome } from './pluginActionExecutor';
import { PluginActionExecutor } from './pluginActionExecutor';
import { MemoryPluginEphemeralStore, type PluginEphemeralStore } from './pluginEphemeralStore';
import type { PluginMediaStore } from './pluginMediaStore';
import type { PluginDatabaseRegistry } from './pluginDatabase';
import { PluginScopeResolver, type ResolvedPluginScope } from './pluginScopeResolver';
import type { PluginChatArchiveExportInput, PluginPermissionExplanation, PluginRuntimeContext } from './pluginRuntimeContext';
import type { MessageAttachmentStore } from '../../delivery/messageAttachmentStore';
import { scopedFlowEngine } from '../../../adminBot/flows/pluginFlowOwner';
import type { FlowEngine } from '../../../adminBot/flows/flowEngine';
import type { CommandRouter } from '../../../adminBot/router/commandRouter';
import type { PluginCommandExecutionInput, PluginCommandExecutionResult, PluginCommandPreflight } from './pluginCommandExecution';
import type {
  AssistantChatSurface,
  AssistantConversationContext,
  AssistantHelpSnapshot,
  AssistantInvocationKind,
  AssistantPlatformContext,
  AssistantRunRegistry,
  AssistantTool
} from '../../nlAssistant';
import type { DismantleManagedGroupResult } from '../../governance/groups/groupLifecycle';
import type { CurrentManagedGroupMembershipMode } from '../../governance/authz/accessPlanes';
import {
  pluginParticipantIdentity,
  resolvePluginParticipantIdentities
} from './pluginParticipantIdentity';
import { projectPluginPollVote } from './pluginPollVoteIdentity';
import { pluginAccessRestrictionsReader } from '../../governance/access/accessRestrictionService';
import type {
  PluginTopologyCoverageEnvelope,
  PluginTopologyCoveragePolicyChange,
  PluginTopologyCoveragePolicyRoot,
  PluginTopologyCoveragePolicyState,
  PluginDeliveryAuthorizationInput
} from '../../../../packages/plugin-sdk/src/hooks';

type HookName = Exclude<
  keyof PluginRuntimeHooks,
  | 'resolvePrivateMessageRoute'
  | 'resolvePrivatePollVoteRoute'
  | 'onRuntimeReady'
  | 'onShutdown'
  | 'resolveTopologyCoverage'
  | 'readTopologyCoveragePolicy'
  | 'onTopologyCoveragePolicyChange'
  | 'authorizeDelivery'
  | 'authorizeParticipantPromotion'
>;

/** Outcome of one bounded call into a plugin decision hook (topology coverage, delivery authorization). */
export type PluginTopologyHookResult<T> =
  | { kind: 'unavailable'; reason: string }
  | { kind: 'answered'; value: T }
  | { kind: 'failed'; reason: string };

interface DispatchScope {
  /** The unit (community or group) plugins see as unitId. */
  unitId: string;
  /** The Bot Profile this bot uses there (Bot Profiles v2); the unit itself until then. */
  botProfileId?: string | undefined;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  groupDisplayName?: string | undefined;
  managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
  directPrivateChatId?: string | undefined;
  operationalRoute?: OperationalRoute;
}

export interface ArchivedStickerSource {
  list(input: { chatId: string; afterMediaId?: string | undefined; limit: number }): Promise<PluginArchivedSticker[]>;
  download(chatId: string, mediaId: string, unitId: string): Promise<{ messageId: string; filename?: string | undefined; mimeType: string; buffer: Buffer } | null>;
}

/** 12-09: the actions for one group of a scope, run from a hook with their outcomes (executeGroupActions). */
export interface HookGroupActionsInput {
  unitId: string;
  groupWid: string;
  actions: PluginAction[];
}

export interface PluginEventDispatcherDeps {
  conversationPlugin?: BotPlugin | undefined;
  hostPollsFor?: ((plugin: BotPlugin) => { polls: import('../../../../packages/plugin-sdk/src/host-polls').HostPolls;
    privatePolls: import('../../../../packages/plugin-sdk/src/host-polls').HostPrivatePolls }) | undefined;
  identityAccessFactory?: ((pluginId: string) => import('../../../../packages/plugin-sdk/src/identity-access').PluginIdentityAccess) | undefined;
  plugins: BotPlugin[];
  config: AppConfig;
  pluginManager: PluginManager;
  /** Settings by the unit a plugin names. */
  scopeSettings: UnitKeyedPluginSettings;
  /** Bot Profiles v2: crew bots acting in one group handle each message's plugins once (crewWork.ts). */
  assignments?: OperationalAssignments | undefined;
  admissionAuthority?: Pick<OperationalAssignments, 'canApprove'> | undefined;
  crewWork?: Pick<CrewWorkArbiter, 'decideMany'> | undefined;
  /** Bot Profiles v2: a person's private contexts with this bot, for `private.profile.message`. */
  privateContexts?: Pick<PrivateContextResolver, 'contextsFor' | 'rememberedChoice'> | undefined;
  /** Bot Profiles v2: ask the person once which of several contexts they mean (the answer re-dispatches). */
  askPrivateContext?: ((input: { message: NormalizedMessage; actor: MessageActor; pluginIds: string[]; contexts: PrivateContext[] }) => Promise<void>) | undefined;
  actionExecutor: PluginActionExecutor;
  scopeResolver: PluginScopeResolver;
  logger: Logger;
  audit: AuditLogger;
  queue: BotJobQueue;
  i18n: I18nService;
  messageAttachmentStore?: Pick<MessageAttachmentStore, 'effective'> | undefined;
  flowEngine?: FlowEngine | undefined;
  executeCommand?: ((input: PluginCommandExecutionInput) => Promise<PluginCommandExecutionResult>) | undefined;
  preflightCommand?: PluginCommandPreflight | undefined;
  commandDiscovery?: import('../../nlAssistant/discoveryCache').AssistantCommandDiscovery | undefined;
  commandInventory?: (() => ReturnType<CommandRouter['listCommands']>) | undefined;
  assistantHelpSnapshotFor?: ((input: {
    message: NormalizedMessage;
    actor: MessageActor;
    unitId: string;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    surface: AssistantChatSurface;
  }) => Promise<AssistantHelpSnapshot | undefined>) | undefined;
  assistantPlatformContext?: (() => Promise<AssistantPlatformContext>) | undefined;
  assistantTools?: AssistantTool[] | undefined;
  assistantRunRegistry?: AssistantRunRegistry | undefined;
  assistantPersonality?: PluginRuntimeContext['assistantPersonality'];
  resolveAssistantQuoteThread?: ((input: {
    unitId: string;
    message: NormalizedMessage;
    actor: MessageActor;
    question: string;
  }) => Promise<AssistantConversationContext | undefined>) | undefined;
  resolveAssistantAmbientConversation?: NonNullable<
    PluginRuntimeContext['resolveAssistantAmbientConversation']
  > | undefined;
  assistantSelfActivity?: PluginRuntimeContext['assistantSelfActivity'];
  assistantReplyMedia?: PluginRuntimeContext['assistantReplyMedia'];
  rememberAssistantQuoteThreadMessage?: ((input: {
    unitId: string;
    message: NormalizedMessage;
    role: 'user' | 'assistant';
    actor?: MessageActor | undefined;
    text?: string | undefined;
    source: string;
    invocation?: AssistantInvocationKind | undefined;
    chatSurface?: AssistantChatSurface | undefined;
    storeText?: boolean | undefined;
  }) => Promise<void>) | undefined;
  sendAssistantStatusText?: NonNullable<PluginRuntimeContext['sendAssistantStatusText']> | undefined;
  sendText?: NonNullable<PluginRuntimeContext['sendText']> | undefined;
  sendMedia?: NonNullable<PluginRuntimeContext['sendMedia']> | undefined;
  pinMessage?: NonNullable<PluginRuntimeContext['pinMessage']> | undefined;
  unpinMessage?: NonNullable<PluginRuntimeContext['unpinMessage']> | undefined;
  editMessage?: NonNullable<PluginRuntimeContext['editMessage']> | undefined;
  deleteMessage?: NonNullable<PluginRuntimeContext['deleteMessage']> | undefined;
  setGroupSubject?: NonNullable<PluginRuntimeContext['setGroupSubject']> | undefined;
  dataStoreFactory?: ((pluginId: string) => PluginDataStore) | undefined;
  crewCollectionFor?: ((plugin: BotPlugin) => NonNullable<PluginRuntimeContext['crewCollection']>) | undefined;
  contactCapabilitiesFor?: ((plugin: BotPlugin) => NonNullable<PluginRuntimeContext['contacts']>) | undefined;
  privateDeliveryStatusFor?: ((pluginId: string) => import('../../../../packages/plugin-sdk/src/private-delivery').PluginPrivateDeliveryStatus) | undefined;
  privateDeliveryEstimateFor?: ((pluginId: string) => import('../../../../packages/plugin-sdk/src/private-delivery').PluginPrivateDeliveryEstimate) | undefined;
  ephemeralStoreFactory?: ((pluginId: string) => PluginEphemeralStore) | undefined;
  mediaStoreFactory?: ((pluginId: string) => PluginMediaStore) | undefined;
  databaseRegistryFactory?: ((plugin: BotPlugin) => PluginDatabaseRegistry | undefined) | undefined;
  services?: PluginServiceRegistryProvider | undefined;
  botCapabilitiesFor?: ((groupWid: string) => Promise<GroupCapabilities | undefined>) | undefined;
  getGroupMetadataSnapshot?: NonNullable<PluginRuntimeContext['getGroupMetadataSnapshot']> | undefined;
  getGroupParticipants?: NonNullable<PluginRuntimeContext['getGroupParticipants']> | undefined;
  getGroupMembershipRequests?: NonNullable<PluginRuntimeContext['getGroupMembershipRequests']> | undefined;
  getUserProfileNames?: NonNullable<PluginRuntimeContext['getUserProfileNames']> | undefined;
  getIdentityProfilePicture?: PluginRuntimeContext['getIdentityProfilePicture'];
  getAuthoritativeGroupParticipantSnapshot?: NonNullable<
    PluginRuntimeContext['getAuthoritativeGroupParticipantSnapshot']
  > | undefined;
  getCurrentBotWid?: NonNullable<PluginRuntimeContext['getCurrentBotWid']> | undefined;
  getOperatorBots?: PluginRuntimeContext['getOperatorBots'];
  transportProviderReady?: NonNullable<PluginRuntimeContext['transportProviderReady']> | undefined;
  isKnownContact?: NonNullable<PluginRuntimeContext['isKnownContact']> | undefined;
  pollVoteReadbackFor?: ((
    pollWaMsgId: string,
    options?: PollVoteReadbackOptions
  ) => Promise<PollVoteReadback>) | undefined;
  releasePollSendReceipt?: ((
    chatId: string,
    idempotencyKey: string,
    historyHoldOwner: string
  ) => Promise<boolean>) | undefined;
  resolveIdentityAddress: (wid: string) => Promise<StableIdentityAddressResolution>;
  /** Join requests seen or approved, so that an approved request reaches plugins as `membership_approved` (arrivalKind.ts). */
  arrivalRequests?: ArrivalRequests | undefined;
  resolveStableIdentityById?: NonNullable<PluginRuntimeContext['resolveStableIdentityById']> | undefined;
  communityGroupWidForUnit?: ((unitId: string) => Promise<string | undefined>) | undefined;
  communityAnnouncementGroupWidForUnit?: ((unitId: string) => Promise<string | undefined>) | undefined;
  resolveCommunitySuggestionTarget?: NonNullable<
    PluginRuntimeContext['resolveCommunitySuggestionTarget']
  > | undefined;
  listCommunityGroupSuggestions?: ((
    communityJid: string,
    joinedSubgroupHintJid: string
  ) => Promise<CommunityGroupSuggestion[]>) | undefined;
  rejectCommunityGroupSuggestion?: ((
    suggestion: CommunityGroupSuggestion,
    joinedSubgroupHintJid: string
  ) => Promise<CommunityGroupSuggestionRejectionResult>) | undefined;
  communityParentGroupWidForGroup?: NonNullable<PluginRuntimeContext['communityParentGroupWidForGroup']> | undefined;
  isCommunityChildGroup?: NonNullable<PluginRuntimeContext['isCommunityChildGroup']> | undefined;
  coveredGroupsForUnit?: NonNullable<PluginRuntimeContext['coveredGroupsForUnit']> | undefined;
  accessRestrictions?: Pick<import('../../governance/access/accessRestrictionService').AccessRestrictionService, 'ownForUnit'> | undefined;
  /** Builds the newcomer guide for one plugin; the plugin id limits it to the plugin's enabled scopes. */
  privateTextReceipt?: (pluginId: string) => NonNullable<PluginRuntimeContext['privateTextReceipt']>;
  newcomerGuideFor?: ((pluginId: string) => import('../../../../packages/plugin-sdk/src/newcomer-guide').PluginNewcomerGuideFor) | undefined;
  /** Lists who holds one of a plugin's own declared permissions in a scope where it is enabled. */
  currentMemberIdentityIdsForUnit?: NonNullable<PluginRuntimeContext['currentMemberIdentityIdsForUnit']> | undefined;
  archivedCoveredGroup?: NonNullable<PluginRuntimeContext['archivedCoveredGroup']> | undefined;
  recordedUnitMember?: NonNullable<PluginRuntimeContext['recordedUnitMember']> | undefined;
  getGroupInviteCode?: NonNullable<PluginRuntimeContext['getGroupInviteCode']> | undefined;
  exportChatArchive?: ((input: PluginChatArchiveExportInput) => Promise<ChatArchiveExportDocument>) | undefined;
  exportChatArchiveSet?: ((input: PluginChatArchiveExportInput) => Promise<ChatArchiveExportDocumentSet>) | undefined;
  /** What a native history share could carry from this account's archive for a member who joined at `until`. */
  countNativeHistory?: ((chatId: string, until: Date) => Promise<ChatArchiveNativeHistoryCount>) | undefined;
  /** Host transport hook for the audited `accountStickers` plugin capability. */
  setFavoriteStickers?: ((files: TransportFile[], favorite: boolean) => Promise<{ count: number }>) | undefined;
  /** Host transport hook for `accountStickers.listFavorites`: every favourite sticker's file SHA-256 (hex). */
  listFavoriteStickerIds?: (() => Promise<string[]>) | undefined;
  /** Host archive source for the scope-checked `archivedStickers` plugin capability. */
  archivedStickers?: ArchivedStickerSource | undefined;
  createGroup?: ((input: {
    title: string;
    participantWids: string[];
    autoSendInviteV4?: boolean | undefined;
  }) => Promise<CreatedGroup>) | undefined;
  registerManagedGroup?: ((input: {
    unitId: string;
    chatId: string;
    displayName?: string | undefined;
  }) => Promise<void>) | undefined;
  detachManagedGroup?: ((input: {
    unitId: string;
    chatId: string;
  }) => Promise<void>) | undefined;
  removeParticipant?: ((chatId: string, participantWid: string) => Promise<void>) | undefined;
  leaveGroup?: ((chatId: string) => Promise<void>) | undefined;
  dismantleManagedGroup?: NonNullable<PluginRuntimeContext['dismantleManagedGroup']> | undefined;
  explainPermission?: ((input: {
    actorIdentityId: string;
    action: string;
    unitId: string;
    pluginId?: string | undefined;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    requiresCurrentManagedGroupMembership?: boolean | undefined;
    currentManagedGroupMembershipMode?: CurrentManagedGroupMembershipMode | undefined;
    allowCurrentManagedGroupMember?: boolean | undefined;
  }) => Promise<PluginPermissionExplanation>) | undefined;
}

export interface DispatchPluginMessageInput {
  message: NormalizedMessage;
  actorWid: string;
  isCommandLike: boolean;
  mentionsBot: boolean;
  isQuoteReplyToBot?: boolean | undefined;
  botIdentityId?: string | undefined;
  /** Group messages: whether it addresses the crew (crewAddressing.ts), resolved alike on every crew bot. */
  crewAddressing?: Pick<CrewAddressing, 'mentionsCrew' | 'crewMentionIdentityIds' | 'mentionedBindingIds' | 'quotedBotBindingId'> | undefined;
  receivedAt?: Date | undefined;
}

/** A group message addressed to the crew (a crew bot mentioned or quoted), for plugins that declare `crewMentions`. */
interface CrewRequest {
  addressing: NonNullable<DispatchPluginMessageInput['crewAddressing']>;
  mentionsBot: boolean;
}

function crewRequestOf(input: DispatchPluginMessageInput): CrewRequest | undefined {
  const addressing = input.crewAddressing;
  return addressing && (addressing.mentionsCrew || addressing.quotedBotBindingId)
    ? { addressing, mentionsBot: input.mentionsBot } : undefined;
}

export interface DispatchPluginParticipantChangeInput {
  event: NormalizedParticipantChangeEvent;
  botIdentityIds: string[];
  receivedAt?: Date | undefined;
}

export interface DispatchGroupUnitCoveredInput {
  unitId: string;
  groupId: string;
  groupWid: string;
  groupDisplayName?: string | undefined;
  managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
  source: 'community-inheritance';
  communityGroupWid?: string | undefined;
  linkedParentChatId?: string | undefined;
  previousEnrollmentStatus?: string | undefined;
  newEnrollmentStatus?: string | undefined;
  previousManagementMode?: string | undefined;
  newManagementMode?: string | undefined;
  receivedAt?: Date | undefined;
}

export interface DispatchPluginPollVoteInput {
  vote: PollVoteUpdate;
  receivedAt?: Date | undefined;
}

export interface DispatchPluginJobInput {
  pluginId: string;
  jobName: string;
  payload: unknown;
  unitId?: string | undefined;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  runAt?: Date | undefined;
  receivedAt?: Date | undefined;
  queuedJob?: { assistance?: import('../../../../packages/plugin-sdk/src/jobs').CrewJobAssistance | undefined; id: string; timestamp: number; bindingId: string } | undefined;
}

interface OperationalReplay {
  route: OperationalRoute;
  pluginId: string;
}

function operationalDispatchScope(route: OperationalRoute, live: boolean): DispatchScope {
  return { unitId: route.unitId, botProfileId: route.botProfileId, groupId: route.groupId, groupWid: route.groupWid,
    managementMode: route.managementMode, ...(live ? { operationalRoute: route } : {}) };
}

export interface DispatchGroupDismantledInput {
  result: DismantleManagedGroupResult;
  source?: PluginGroupDismantleSource | undefined;
  receivedAt?: Date | undefined;
}

export class PluginEventDispatcher {
  private readonly hooks = new Map<string, PluginRuntimeHooks>();
  private initialized = false;
  private acceptingDispatches = true;
  private activeDispatches = 0;
  private readonly dispatchDrainWaiters = new Set<() => void>();
  private shutdownPromise: Promise<void> | undefined;
  private readonly readyIdentityByPlugin = new Map<string, string>();

  private readonly settings: UnitKeyedPluginSettings;

  constructor(private readonly deps: PluginEventDispatcherDeps) {
    this.settings = deps.scopeSettings;
  }

  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }
    this.initialized = true;
    for (const plugin of this.deps.plugins) {
      try {
        const context = this.runtimeContext(plugin);
        this.hooks.set(plugin.manifest.pluginId, plugin.registerHooks?.(context) ?? {});
      } catch (error) {
        this.deps.logger.error({ error, pluginId: plugin.manifest.pluginId }, 'Plugin hook registration failed');
        await this.deps.audit.record({
          action: 'plugin.hook.failed',
          targetJson: {
            pluginId: plugin.manifest.pluginId,
            hook: 'registerHooks'
          },
          metadataJson: {
            reason: error instanceof Error ? error.message : String(error)
          }
        });
        if (stagingWorker) throw error;
      }
    }
  }

  /** Loaded plugins that subscribe to `group.topology`, i.e. can decide derived coverage. */
  topologyCoverageProviderIds(): string[] {
    return this.deps.plugins
      .filter((plugin) => (plugin.manifest.eventSubscriptions ?? []).includes('group.topology'))
      .map((plugin) => plugin.manifest.pluginId)
      .sort();
  }

  /** Pre-routing coverage decision from one authorized plugin. */
  async resolveTopologyCoverage(
    pluginId: string,
    envelope: Omit<PluginTopologyCoverageEnvelope, 'pluginId'>,
    timeoutMs: number
  ): Promise<PluginTopologyHookResult<unknown>> {
    return this.callBoundedHook(pluginId, 'group.topology', 'resolveTopologyCoverage', timeoutMs, (hook) =>
      hook({ ...envelope, pluginId })
    );
  }

  async readTopologyCoveragePolicy(
    pluginId: string,
    root: PluginTopologyCoveragePolicyRoot,
    timeoutMs: number
  ): Promise<PluginTopologyHookResult<PluginTopologyCoveragePolicyState | undefined>> {
    const result = await this.callBoundedHook(pluginId, 'group.topology', 'readTopologyCoveragePolicy', timeoutMs, (hook) => hook(root));
    return result.kind === 'answered' ? { kind: 'answered', value: topologyPolicyState(result.value) } : result;
  }

  async changeTopologyCoveragePolicy(
    pluginId: string,
    change: Omit<PluginTopologyCoveragePolicyChange, 'pluginId'>,
    timeoutMs: number
  ): Promise<PluginTopologyHookResult<PluginTopologyCoveragePolicyState>> {
    const result = await this.callBoundedHook(pluginId, 'group.topology', 'onTopologyCoveragePolicyChange', timeoutMs, (hook) =>
      hook({ ...change, pluginId })
    );
    if (result.kind !== 'answered') {
      return result;
    }
    const state = topologyPolicyState(result.value);
    return state ? { kind: 'answered', value: state } : { kind: 'failed', reason: 'policy change returned no state' };
  }

  /**
   * Core API 0.3.39: asks the plugin that planned a delivery whether it still stands. `unavailable`
   * means the plugin does not take this decision (it does not subscribe to `delivery.authorize`).
   */
  async authorizeDelivery(
    pluginId: string,
    input: PluginDeliveryAuthorizationInput,
    timeoutMs: number
  ): Promise<PluginTopologyHookResult<boolean>> {
    const result = await this.callBoundedHook(pluginId, 'delivery.authorize', 'authorizeDelivery', timeoutMs, (hook) => hook(input));
    return result.kind === 'answered' ? { kind: 'answered', value: result.value === true } : result;
  }

  async assertParticipantPromotion(groupWid: string, participantWid: string): Promise<void> {
    const providers = this.deps.plugins.filter(plugin => plugin.manifest.eventSubscriptions?.includes('participant.promotion.authorize'));
    if (!providers.length) return;
    const groups = await this.deps.scopeResolver.resolveGroupScopes(groupWid);
    const scopes = new Set((await Promise.all(groups.map(group => this.deps.scopeResolver.resolveEffectiveUnitIds(group.unitId)))).flat());
    for (const { manifest } of providers) {
      for (const unitId of scopes) {
        if (!await this.settings.isEnabled(manifest.pluginId, unitId)) continue;
        const decision = await this.callBoundedHook(manifest.pluginId, 'participant.promotion.authorize', 'authorizeParticipantPromotion',
          5000, hook => hook({ unitId, groupWid, participantWid }));
        if (decision.kind !== 'answered' || decision.value !== true) {
          throw new Error(`The promotion was refused by the group policy (${manifest.pluginId}).`);
        }
      }
    }
  }

  /**
   * 12-09: a hook's own writes in one group, with each action's outcome, so a plugin can record only what WhatsApp took
   * (Community Governor's main groups, Onboarding's welcome group) and try a held-back write again. Hooks never get the
   * operator (archive exports, contacts, document sends: the authenticated administration boundary's); this is only the
   * path their returned actions take, answered. It is narrower than returning actions: the plugin must be enabled in the
   * scope, the group covered by it and fully managed, and every action aimed at that group. The executor then applies the
   * manifest's dangerous actions, the bot's capabilities in the group, the pace and the audit as for returned actions.
   */
  private async executeGroupActions(plugin: BotPlugin, input: HookGroupActionsInput): Promise<PluginActionOutcome[]> {
    const pluginId = plugin.manifest.pluginId;
    const actions = Array.isArray(input?.actions) ? input.actions : [];
    const refuse = (reason: string): PluginActionOutcome[] =>
      actions.map((action) => ({ type: String((action as { type?: unknown })?.type ?? ''), status: 'rejected' as const, reason }));
    if (typeof input?.unitId !== 'string' || typeof input.groupWid !== 'string' || !input.groupWid.endsWith('@g.us')) {
      return refuse('A scope and a group are needed.');
    }
    if (!await this.settings.isEnabled(pluginId, input.unitId).catch(() => false)) return refuse('The plugin is not enabled in this scope.');
    const group = await this.coveredGroup(input.unitId, input.groupWid);
    if (!group) return refuse('The group is not covered by this scope.');
    if (group.managementMode !== 'MANAGE') return refuse('The bot doesn’t fully manage this group.');
    const elsewhere = actions.find((action) => {
      const target = action as { groupWid?: unknown; chatId?: unknown };
      const aimedAt = typeof target.groupWid === 'string' ? target.groupWid : typeof target.chatId === 'string' ? target.chatId : undefined;
      return aimedAt !== undefined && aimedAt !== group.groupWid;
    });
    if (elsewhere) return refuse('Every action must be aimed at the given group.');
    const sendOrigin = botSendOriginForPlugin(pluginId, { scheduled: true });
    return withBotSendOrigin(sendOrigin, () => withUnitClockContext({ unitId: input.unitId, groupWid: group.groupWid }, () => this.deps.actionExecutor.executeMany({
      pluginId, manifest: plugin.manifest, unitId: input.unitId, groupId: group.groupId, groupWid: group.groupWid,
      managementMode: group.managementMode, actions
    })));
  }

  /**
   * 12-09: runs a plugin action the pace refused earlier (a plugin.deferredAction job) with the plugin's current
   * manifest and the group's current coverage. A pace refusal is rethrown so the job processor delays the job again;
   * anything else is the action's outcome, audited as usual.
   */
  async replayDeferredAction(input: import('../../jobs/jobTypes').BotJobPayloads['plugin.deferredAction'], now = Date.now()): Promise<PluginActionOutcome> {
    await this.initialize();
    const type = String((input.action as { type?: unknown })?.type ?? '');
    const fail = async (reason: string): Promise<PluginActionOutcome> => {
      await this.deps.audit.record({
        ...(input.actorIdentityId ? { actorIdentityId: input.actorIdentityId } : {}),
        unitId: input.unitId,
        ...(input.groupId ? { groupId: input.groupId } : {}),
        action: 'plugin.action.failed',
        targetJson: { pluginId: input.pluginId, actionType: type },
        metadataJson: { reason, deferredAt: input.deferredAt }
      }).catch(() => undefined);
      return { type, status: 'failed', reason };
    };
    const deferredAt = Date.parse(input.deferredAt);
    if (!Number.isFinite(deferredAt)) {
      return fail('Invalid deferral timestamp.');
    }
    const plugin = this.deps.plugins.find((candidate) => candidate.manifest.pluginId === input.pluginId);
    if (!plugin) return fail('The plugin is no longer installed.');
    if (!await this.settings.isEnabled(input.pluginId, input.unitId).catch(() => false)) return fail('The plugin is not enabled in this scope.');
    const group = input.groupWid ? await this.coveredGroup(input.unitId, input.groupWid) : undefined;
    if (input.groupWid && !group) return fail('The group is not covered by this scope.');
    const sendOrigin = botSendOriginForPlugin(input.pluginId, { scheduled: true });
    const [outcome] = await withBotSendOrigin(sendOrigin, () => withUnitClockContext({ unitId: input.unitId, ...(group ? { groupWid: group.groupWid } : {}) },
      () => this.deps.actionExecutor.executeMany({
        pluginId: input.pluginId, manifest: plugin.manifest, unitId: input.unitId,
        ...(input.actorIdentityId ? { actorIdentityId: input.actorIdentityId } : {}),
        ...(group ? { groupId: group.groupId, groupWid: group.groupWid, managementMode: group.managementMode } : {}),
        ...(input.deliveryClass ? { deliveryClass: input.deliveryClass } : {}),
        actions: [input.action],
        paceRefusal: 'throw',
        ...(input.intent ? { deferredIntent: input.intent } : {})
      })));
    return outcome ?? { type, status: 'failed', reason: 'No outcome.' };
  }

  /** The group as the scope covers it, directly or through the scope's inheritance (as the operator's resolveCoveredGroup). */
  private async coveredGroup(unitId: string, groupWid: string) {
    for (const group of await this.deps.scopeResolver.resolveGroupScopes(groupWid)) {
      if (group.unitId === unitId) return group;
      if ((await this.deps.scopeResolver.resolveEffectiveUnitIds(group.unitId)).includes(unitId)) return group;
    }
    return undefined;
  }

  private async callBoundedHook<Name extends 'resolveTopologyCoverage' | 'readTopologyCoveragePolicy' | 'onTopologyCoveragePolicyChange' | 'authorizeDelivery' | 'authorizeParticipantPromotion'>(
    pluginId: string,
    subscription: 'group.topology' | 'delivery.authorize' | 'participant.promotion.authorize',
    hookName: Name,
    timeoutMs: number,
    invoke: (hook: NonNullable<PluginRuntimeHooks[Name]>) => unknown
  ): Promise<PluginTopologyHookResult<unknown>> {
    await this.initialize();
    const plugin = this.deps.plugins.find((candidate) => candidate.manifest.pluginId === pluginId);
    if (!plugin || !(plugin.manifest.eventSubscriptions ?? []).includes(subscription)) {
      return { kind: 'unavailable', reason: `${pluginId} does not subscribe to ${subscription}` };
    }
    const hook = this.hooks.get(pluginId)?.[hookName];
    if (typeof hook !== 'function') {
      return { kind: 'unavailable', reason: `${pluginId} has no ${hookName} hook` };
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      const value = await Promise.race([
        Promise.resolve().then(() => invoke(hook.bind(this.hooks.get(pluginId)) as NonNullable<PluginRuntimeHooks[Name]>)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${hookName} timed out after ${timeoutMs} ms`)), timeoutMs);
          timer.unref?.();
        })
      ]);
      return { kind: 'answered', value };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.deps.logger.error({ error: loggableError(error), pluginId, hook: hookName }, 'Plugin hook failed');
      await this.deps.audit.record({
        action: 'plugin.hook.failed',
        targetJson: { pluginId, hook: hookName, subscription },
        metadataJson: { reason }
      }).catch(() => undefined);
      return { kind: 'failed', reason };
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  async dispatchRuntimeReady(input: { botIdentityId: string; startupBeforeWorker: boolean }): Promise<void> {
    if (!this.acceptingDispatches) return;
    this.activeDispatches += 1;
    try {
      await this.initialize();
      for (const [pluginId, hooks] of this.hooks) {
        if (!this.acceptingDispatches) return;
        if (!hooks.onRuntimeReady) continue;
        try {
          await hooks.onRuntimeReady({ ...input,
            firstReadyForIdentity: this.readyIdentityByPlugin.get(pluginId) !== input.botIdentityId });
          this.readyIdentityByPlugin.set(pluginId, input.botIdentityId);
        } catch (error) {
          this.deps.logger.error({ error, pluginId }, 'Plugin readiness recovery failed');
          // Do not start workers while a plugin is reconciling interrupted work.
          throw error;
        }
      }
    } finally {
      this.activeDispatches -= 1;
      if (this.activeDispatches === 0) {
        for (const resolve of this.dispatchDrainWaiters) resolve();
        this.dispatchDrainWaiters.clear();
      }
    }
  }

  shutdown(): Promise<void> {
    this.shutdownPromise ??= this.performShutdown();
    return this.shutdownPromise;
  }

  private async performShutdown(): Promise<void> {
    this.acceptingDispatches = false;
    if (this.activeDispatches > 0) {
      await new Promise<void>((resolve) => this.dispatchDrainWaiters.add(resolve));
    }
    const results = await Promise.allSettled(
      [...this.hooks.entries()].map(async ([pluginId, hooks]) => {
        try {
          await hooks.onShutdown?.();
        } catch (error) {
          this.deps.logger.error({ error, pluginId }, 'Plugin shutdown hook failed');
          throw error;
        }
      })
    );
    const failures = results
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map((result) => result.reason);
    if (failures.length > 0) {
      throw new AggregateError(failures, 'One or more plugin shutdown hooks failed.');
    }
  }

  runtimeContextForPlugin(pluginId: string): PluginRuntimeContext {
    const plugin = this.deps.plugins.find((candidate) => candidate.manifest.pluginId === pluginId);
    if (!plugin) {
      throw new Error(`Plugin is not loaded in this runtime: ${pluginId}`);
    }
    return this.runtimeContext(plugin);
  }

  private async operationalGroupScopes(chatId: string) {
    const routes = await this.deps.assignments?.routes(chatId);
    // One order on every bot (assignment id), so crew requests pick the same route everywhere.
    return routes?.sort((left, right) => left.assignment.id.localeCompare(right.assignment.id))
      .map(route => operationalDispatchScope(route, true));
  }

  async hasOperationalHook(pluginId: string, hook: HookName): Promise<boolean> {
    await this.initialize();
    return this.acceptingDispatches && typeof this.hooks.get(pluginId)?.[hook] === 'function';
  }

  async dispatchMessage(input: DispatchPluginMessageInput, replay?: OperationalReplay): Promise<void> {
    const actor = await this.resolveMessageActor(input);
    if (input.message.context === 'private') {
      await this.dispatchPrivateMessage(input, actor);
      return;
    }
    const routed = replay ? [operationalDispatchScope(replay.route, false)] : await this.operationalGroupScopes(input.message.chatId);
    const scopes = routed ?? await this.resolveGroupScopes(input.message.chatId);
    const crewRequest = replay ? undefined : crewRequestOf(input);
    // A request to a bot is answered now or not at all: it is not replayed later by another bot.
    const reference = replay || input.mentionsBot || input.isQuoteReplyToBot || crewRequest ? undefined
      : operationalArchiveReference(input.message, input.receivedAt ?? new Date());
    const crewMentions = (plugin: BotPlugin) => plugin.manifest.crewMentions === true && Boolean(input.crewAddressing);
    await this.dispatchToPlugins({
      subscription: 'message',
      hookName: 'onMessage',
      scopes,
      skipPluginIds: routed ? new Set() : await this.pluginsLeftToCrew(input.message, crewRequest),
      ...(crewRequest ? { crewRequest } : {}),
      actorIdentityId: actor.identityAddress!.identityId!,
      sourceMessage: input.message,
      ...(replay ? { targetPluginId: replay.pluginId, throwOnHookError: true, operationalReplay: true } : {}),
      ...(reference ? { recovery: (pluginId: string): OperationalRecovery => ({ kind: 'message', ...reference, pluginId }) } : {}),
      buildEvent: (plugin, scope): PluginMessageEvent => ({
        pluginId: plugin.manifest.pluginId,
        unitId: scope.unitId,
        ...(scope.groupId ? { groupId: scope.groupId } : {}),
        ...(scope.groupWid ? { groupWid: scope.groupWid } : {}),
        ...(scope.managementMode ? { managementMode: scope.managementMode } : {}),
        receivedAt: input.receivedAt ?? new Date(),
        message: input.message,
        actor,
        actorIdentityId: actor.identityAddress!.identityId!,
        actorWid: actor.wid,
        isCommandLike: input.isCommandLike,
        mentionsBot: input.mentionsBot,
        ...(crewMentions(plugin) ? {
          mentionsCrew: input.crewAddressing!.mentionsCrew,
          crewMentionIdentityIds: [...input.crewAddressing!.crewMentionIdentityIds]
        } : {}),
        ...(input.isQuoteReplyToBot !== undefined ? { isQuoteReplyToBot: input.isQuoteReplyToBot } : {}),
        ...(input.botIdentityId ? { botIdentityId: input.botIdentityId } : {})
      })
    });
  }

  /** Plugins whose work on this group message another crew bot does (it acts here too, and its profile enables them). */
  private async pluginsLeftToCrew(message: NormalizedMessage, crewRequest?: CrewRequest): Promise<Set<string>> {
    if (!this.deps.crewWork) return new Set();
    const plugins = this.deps.plugins
      .filter((plugin) => (plugin.manifest.eventSubscriptions ?? []).includes('message')
        && typeof this.hooks.get(plugin.manifest.pluginId)?.onMessage === 'function');
    const pluginIds = plugins.map((plugin) => plugin.manifest.pluginId);
    try {
      const decisions = await this.deps.crewWork.decideMany({ chatId: message.chatId, paceClass: 'groupMessage',
        items: plugins.map((plugin) => ({ pluginId: plugin.manifest.pluginId,
          workKey: crewMessageWorkKey(`message:${plugin.manifest.pluginId}`, message),
          ...(plugin.manifest.crewMentions && crewRequest?.addressing.quotedBotBindingId
            ? { ownerBindingId: crewRequest.addressing.quotedBotBindingId } : {}) })) });
      return new Set(pluginIds.filter((_, index) => decisions[index] === 'theirs'));
    } catch (error) {
      this.deps.logger.warn({ error: loggableError(error), chatId: message.chatId }, 'Could not share a group message with the crew; handling it here');
      return new Set();
    }
  }

  private async dispatchPrivateMessage(input: DispatchPluginMessageInput, actor: MessageActor): Promise<void> {
    await this.initialize();
    const routeCandidates = this.deps.plugins.filter((plugin) => {
      const hooks = this.hooks.get(plugin.manifest.pluginId);
      return (plugin.manifest.eventSubscriptions ?? []).includes('private.message')
        && typeof hooks?.resolvePrivateMessageRoute === 'function'
        && typeof hooks.onMessage === 'function';
    });
    const routed: Array<{ pluginId: string; scope: DispatchScope }> = [];
    for (const plugin of routeCandidates) {
      const pluginId = plugin.manifest.pluginId;
      const resolveRoute = this.hooks.get(pluginId)?.resolvePrivateMessageRoute;
      if (!resolveRoute) {
        continue;
      }
      try {
        const route = await resolveRoute({
          pluginId,
          chatId: input.message.chatId,
          actorIdentityId: actor.identityAddress!.identityId!,
          receivedAt: input.receivedAt ?? new Date()
        });
        if (!route) {
          continue;
        }
        const scope = await this.resolvePrivateMessageRoute(route, input.message.chatId);
        if (!scope) {
          this.deps.logger.warn({
            pluginId,
            unitId: route.unitId,
            groupId: 'groupId' in route ? route.groupId : undefined,
            groupWid: 'groupWid' in route ? route.groupWid : undefined,
            privateChatId: 'privateChatId' in route ? route.privateChatId : undefined
          }, 'Ignoring invalid private plugin message route');
          continue;
        }
        routed.push({ pluginId, scope });
      } catch (error) {
        this.deps.logger.error({ error, pluginId, hook: 'resolvePrivateMessageRoute' }, 'Plugin hook failed');
        await this.deps.audit.record({
          action: 'plugin.hook.failed',
          targetJson: {
            pluginId,
            hook: 'resolvePrivateMessageRoute',
            subscription: 'private.message'
          },
          metadataJson: {
            reason: error instanceof Error ? error.message : String(error)
          }
        });
      }
    }

    if (routed.length === 0) {
      // No plugin claimed the conversation: Bot Profiles v2 hands it to plugins in the person's private contexts.
      await this.dispatchPrivateProfileMessage(input, actor);
      return;
    }
    if (routed.length !== 1) {
      if (routed.length > 1) {
        this.deps.logger.warn({
          chatId: input.message.chatId,
          pluginIds: routed.map((candidate) => candidate.pluginId)
        }, 'Ignoring private plugin message with ambiguous persisted routes');
      }
      return;
    }

    const owner = routed[0]!;
    await this.dispatchToPlugins({
      subscription: 'private.message',
      hookName: 'onMessage',
      scopes: [owner.scope],
      targetPluginId: owner.pluginId,
      actorIdentityId: actor.identityAddress!.identityId!,
      sourceMessage: input.message,
      buildEvent: (plugin, scope): PluginMessageEvent => ({
        pluginId: plugin.manifest.pluginId,
        unitId: scope.unitId,
        ...(scope.groupId ? { groupId: scope.groupId } : {}),
        ...(scope.groupWid ? { groupWid: scope.groupWid } : {}),
        ...(scope.managementMode ? { managementMode: scope.managementMode } : {}),
        receivedAt: input.receivedAt ?? new Date(),
        message: input.message,
        actor,
        actorIdentityId: actor.identityAddress!.identityId!,
        actorWid: actor.wid,
        isCommandLike: input.isCommandLike,
        mentionsBot: input.mentionsBot,
        ...(input.isQuoteReplyToBot !== undefined ? { isQuoteReplyToBot: input.isQuoteReplyToBot } : {}),
        ...(input.botIdentityId ? { botIdentityId: input.botIdentityId } : {})
      })
    });
  }

  private async resolveMessageActor(input: DispatchPluginMessageInput): Promise<MessageActor> {
    const identityAddress = await this.deps.resolveIdentityAddress(input.actorWid);
    return {
      wid: identityAddress.canonicalWid,
      identityAddress,
      fromMe: input.message.fromMe
    };
  }

  async dispatchParticipantChange(input: DispatchPluginParticipantChangeInput, replay?: OperationalReplay): Promise<void> {
    const identityBySourceWid = new Map<string, Promise<StableIdentityAddressResolution>>();
    const resolveIdentityOnce = (wid: string): Promise<StableIdentityAddressResolution> => {
      const sourceWid = wid.trim();
      const existing = identityBySourceWid.get(sourceWid);
      if (existing) return existing;
      const resolution = this.deps.resolveIdentityAddress(sourceWid);
      identityBySourceWid.set(sourceWid, resolution);
      return resolution;
    };
    const [actorIdentity, affectedIdentities] = await Promise.all([
      input.event.actorWid
        ? resolveIdentityOnce(input.event.actorWid).then(pluginParticipantIdentity)
        : undefined,
      resolvePluginParticipantIdentities(input.event.affectedWids, resolveIdentityOnce)
    ]);
    const receivedAt = input.receivedAt ?? new Date();
    const occurredAt = Number.isFinite(input.event.timestamp.getTime())
      ? input.event.timestamp
      : receivedAt;
    const botIdentityIds = [...new Set(input.botIdentityIds.map((identityId) => identityId.trim()).filter(Boolean))];
    const scopes = replay ? [operationalDispatchScope(replay.route, false)]
      : await this.operationalGroupScopes(input.event.chatId) ?? await this.resolveGroupScopes(input.event.chatId);
    const affectedIdentityIds = affectedIdentities.map((identity) => identity.identityId);
    if (!replay && input.event.action === 'membership_request') {
      // Attribute names only: they show what WhatsApp reports about a request without logging who.
      this.deps.logger.info({ chatId: input.event.chatId, requestMethod: input.event.requestMethod ?? null,
        requestAttributeKeys: input.event.requestAttributeKeys ?? [], hasActor: Boolean(input.event.actorWid) }, 'Group membership request received');
      await this.deps.arrivalRequests?.remember(input.event.chatId, affectedIdentityIds).catch((error: unknown) => {
        this.deps.logger.warn({ chatId: input.event.chatId, errorName: error instanceof Error ? error.name : 'Error' }, 'Join request was not remembered');
      });
    }
    // Plugins are told how each person arrived: joined, added, or let in on request (the transports don't say).
    const action = replay ? input.event.action : await arrivalAction({
      action: input.event.action,
      chatId: input.event.chatId,
      actorIdentityId: actorIdentity?.identityId,
      affectedIdentityIds,
      requests: this.deps.arrivalRequests,
      onRequestsUnavailable: (error) => this.deps.logger.warn({ chatId: input.event.chatId,
        errorName: error instanceof Error ? error.name : 'Error' }, 'Join requests were unavailable; the arrival counts as an add')
    });
    await this.dispatchToPlugins({
      subscription: 'participant.change',
      hookName: 'onParticipantChange',
      workKey: 'participant:' + input.event.id,
      scopes,
      ...(replay ? { targetPluginId: replay.pluginId, throwOnHookError: true, operationalReplay: true } : {
        recovery: (pluginId: string): OperationalRecovery => ({
          kind: 'participant', pluginId, observedAt: receivedAt.toISOString(), event: {
            id: input.event.id, chatId: input.event.chatId, affectedWids: input.event.affectedWids, action,
            timestamp: occurredAt.toISOString(),
            ...(input.event.actorWid ? { actorWid: input.event.actorWid } : {}),
            ...(input.event.requestMethod ? { requestMethod: input.event.requestMethod } : {})
          }
        })
      }),
      ...(actorIdentity ? { actorIdentityId: actorIdentity.identityId } : {}),
      buildEvent: (plugin, scope): PluginParticipantChangeEvent => ({
        pluginId: plugin.manifest.pluginId,
        unitId: scope.unitId,
        ...(scope.groupId ? { groupId: scope.groupId } : {}),
        ...(scope.groupWid ? { groupWid: scope.groupWid } : {}),
        ...(scope.groupDisplayName ? { groupDisplayName: scope.groupDisplayName } : {}),
        ...(scope.managementMode ? { managementMode: scope.managementMode } : {}),
        receivedAt,
        eventId: input.event.id,
        chatId: input.event.chatId,
        occurredAt,
        ...(actorIdentity ? { actorIdentity } : {}),
        affectedIdentities,
        botIdentityIds,
        action,
        ...(input.event.action === 'membership_request' && input.event.requestMethod ? { requestMethod: input.event.requestMethod } : {})
      })
    });
  }

  async dispatchGroupUnitCovered(input: DispatchGroupUnitCoveredInput): Promise<void> {
    const current = (await this.deps.scopeResolver.resolveGroupLifecycleScopes(input.groupWid))
      .find(row => row.unitId === input.unitId && row.groupId === input.groupId);
    if (!current?.botProfileId) return;
    const scope: DispatchScope = {
      unitId: input.unitId,
      botProfileId: current.botProfileId,
      groupId: input.groupId,
      groupWid: input.groupWid,
      ...(input.groupDisplayName ? { groupDisplayName: input.groupDisplayName } : {}),
      ...(input.managementMode ? { managementMode: input.managementMode } : {})
    };
    await this.dispatchToPlugins({
      subscription: 'group.unit.covered',
      hookName: 'onGroupUnitCovered',
      scopes: [scope],
      buildEvent: (plugin): PluginGroupUnitCoveredEvent => ({
        pluginId: plugin.manifest.pluginId,
        unitId: input.unitId,
        groupId: input.groupId,
        groupWid: input.groupWid,
        ...(input.managementMode ? { managementMode: input.managementMode } : {}),
        receivedAt: input.receivedAt ?? new Date(),
        chatId: input.groupWid,
        ...(input.groupDisplayName ? { groupDisplayName: input.groupDisplayName } : {}),
        source: input.source,
        ...(input.communityGroupWid ? { communityGroupWid: input.communityGroupWid } : {}),
        ...(input.linkedParentChatId ? { linkedParentChatId: input.linkedParentChatId } : {}),
        ...(input.previousEnrollmentStatus ? { previousEnrollmentStatus: input.previousEnrollmentStatus } : {}),
        ...(input.newEnrollmentStatus ? { newEnrollmentStatus: input.newEnrollmentStatus } : {}),
        ...(input.previousManagementMode ? { previousManagementMode: input.previousManagementMode } : {}),
        ...(input.newManagementMode ? { newManagementMode: input.newManagementMode } : {})
      })
    });
  }

  async dispatchPollVote(input: DispatchPluginPollVoteInput): Promise<void> {
    const voterIdentity = await this.deps.resolveIdentityAddress(input.vote.voterWid);
    const pollChatId = input.vote.pollChatId?.trim();
    if (!pollChatId) {
      return;
    }
    if (!pollChatId.toLowerCase().endsWith('@g.us')) {
      const pollChatIdentity = await this.deps.resolveIdentityAddress(pollChatId);
      if (pollChatIdentity.identityId !== voterIdentity.identityId) {
        this.deps.logger.warn({
          pollWaMsgId: input.vote.pollWaMsgId,
          voterIdentityId: voterIdentity.identityId,
          pollChatIdentityId: pollChatIdentity.identityId
        }, 'Ignoring private poll vote whose chat does not belong to the voter');
        return;
      }
      await this.dispatchPrivatePollVote(input, voterIdentity);
      return;
    }
    const scopes = await this.resolveGroupScopes(pollChatId);
    if (scopes.length === 0) {
      return;
    }
    await this.dispatchToPlugins({
      subscription: 'poll.vote',
      hookName: 'onPollVote',
      scopes,
      actorIdentityId: voterIdentity.identityId,
      buildEvent: (plugin, scope): PluginPollVotePluginEvent => ({
        pluginId: plugin.manifest.pluginId,
        unitId: scope.unitId,
        ...(scope.groupId ? { groupId: scope.groupId } : {}),
        ...(scope.groupWid ? { groupWid: scope.groupWid } : {}),
        ...(scope.managementMode ? { managementMode: scope.managementMode } : {}),
        receivedAt: input.receivedAt ?? new Date(),
        vote: projectPluginPollVote(input.vote, voterIdentity)
      })
    });
  }

  private async dispatchPrivatePollVote(
    input: DispatchPluginPollVoteInput,
    voterIdentity: StableIdentityAddressResolution
  ): Promise<void> {
    await this.initialize();
    const routeCandidates = this.deps.plugins.filter((plugin) => {
      const hooks = this.hooks.get(plugin.manifest.pluginId);
      return (plugin.manifest.eventSubscriptions ?? []).includes('poll.vote')
        && typeof hooks?.resolvePrivatePollVoteRoute === 'function'
        && typeof hooks.onPollVote === 'function';
    });
    if (routeCandidates.length === 0) {
      return;
    }

    const routed: Array<{ pluginId: string; scope: DispatchScope }> = [];
    for (const plugin of routeCandidates) {
      const pluginId = plugin.manifest.pluginId;
      const resolveRoute = this.hooks.get(pluginId)?.resolvePrivatePollVoteRoute;
      if (!resolveRoute) {
        continue;
      }
      try {
        const route = await resolveRoute({
          pluginId,
          pollWaMsgId: input.vote.pollWaMsgId,
          voterIdentityId: voterIdentity.identityId,
          receivedAt: input.receivedAt ?? new Date()
        });
        if (!route) {
          continue;
        }
        const scope = await this.resolveOwnedGroupRoute(route);
        if (!scope) {
          this.deps.logger.warn({
            pluginId,
            unitId: route.unitId,
            groupId: route.groupId,
            groupWid: route.groupWid
          }, 'Ignoring invalid private plugin poll-vote route');
          continue;
        }
        routed.push({ pluginId, scope });
      } catch (error) {
        this.deps.logger.error({ error, pluginId, hook: 'resolvePrivatePollVoteRoute' }, 'Plugin hook failed');
        await this.deps.audit.record({
          actorIdentityId: voterIdentity.identityId,
          action: 'plugin.hook.failed',
          targetJson: {
            pluginId,
            hook: 'resolvePrivatePollVoteRoute',
            subscription: 'poll.vote'
          },
          metadataJson: {
            reason: error instanceof Error ? error.message : String(error)
          }
        });
      }
    }

    if (routed.length !== 1) {
      if (routed.length > 1) {
        this.deps.logger.warn({
          pollWaMsgId: input.vote.pollWaMsgId,
          pluginIds: routed.map((candidate) => candidate.pluginId)
        }, 'Ignoring private poll vote with ambiguous persisted routes');
      }
      return;
    }

    const owner = routed[0]!;
    await this.dispatchToPlugins({
      subscription: 'poll.vote',
      hookName: 'onPollVote',
      scopes: [owner.scope],
      targetPluginId: owner.pluginId,
      actorIdentityId: voterIdentity.identityId,
      buildEvent: (plugin, scope): PluginPollVotePluginEvent => ({
        pluginId: plugin.manifest.pluginId,
        unitId: scope.unitId,
        ...(scope.groupId ? { groupId: scope.groupId } : {}),
        ...(scope.groupWid ? { groupWid: scope.groupWid } : {}),
        ...(scope.managementMode ? { managementMode: scope.managementMode } : {}),
        receivedAt: input.receivedAt ?? new Date(),
        vote: projectPluginPollVote(input.vote, voterIdentity)
      })
    });
  }

  async dispatchPluginJob(input: DispatchPluginJobInput, replay?: OperationalReplay): Promise<void> {
    // BullMQ keeps the original job ID, payload, dedupe key and retry count across the rename.
    const pluginId = dispatchedJobPluginId(input.pluginId, input.jobName,
      (candidate) => this.deps.plugins.some(plugin => plugin.manifest.pluginId === candidate));
    if (pluginId !== input.pluginId) input = { ...input, pluginId };
    const groupJob = input.groupWid && input.queuedJob ? input.queuedJob : undefined;
    const operational = replay ? [operationalDispatchScope(replay.route, false)]
      : groupJob ? await this.operationalGroupScopes(input.groupWid!) : undefined;
    let scopes = operational?.filter(scope => !input.unitId || scope.unitId === input.unitId)
      ?? await this.resolveJobScopes(input);
    if (operational && input.unitId && scopes.length > 1) {
      const profile = (await this.deps.scopeResolver.resolveScope(input.unitId))?.botProfileId;
      scopes = scopes.filter(scope => profile && scope.botProfileId === profile);
    }
    if (input.unitId && !scopes.length) {
      // Bot Profiles v2: this bot acts in no chat of the unit. Its plugin databases may hold a stale copy of another
      // bot's unit data; running the job would show the plugin a disabled or unknown unit and let it clean up real data.
      this.deps.logger.info({ pluginId: input.pluginId, jobName: input.jobName, unitId: input.unitId },
        'Plugin job skipped: this bot acts in no chat of the unit');
      return;
    }
    await this.dispatchToPlugins({
      subscription: 'plugin.job',
      hookName: 'onPluginJob',
      scopes,
      targetPluginId: input.pluginId,
      targetJobName: input.jobName,
      ...(groupJob && !replay && operational ? {
        workKey: 'job:' + groupJob.bindingId + ':' + groupJob.id + ':' + groupJob.timestamp,
        recovery: (pluginId: string): OperationalRecovery => ({ kind: 'job', ...(groupJob.assistance ? { assistance: groupJob.assistance } : {}), jobId: groupJob.id, queuedAt: groupJob.timestamp, pluginId })
      } : {}),
      throwOnHookError: true,
      ...(replay ? { operationalReplay: true } : {}),
      buildEvent: (plugin, scope): PluginJobEvent => ({
        pluginId: plugin.manifest.pluginId,
        unitId: scope.unitId,
        ...(scope.groupId ? { groupId: scope.groupId } : {}),
        ...(scope.groupWid ? { groupWid: scope.groupWid } : {}),
        ...(scope.managementMode ? { managementMode: scope.managementMode } : {}),
        receivedAt: input.receivedAt ?? new Date(),
        jobName: input.jobName,
        payload: input.payload,
        runAt: input.runAt ?? new Date(),
        // Core API 0.3.96: the job's DBOS workflow id, stable across recovery, as a claim's owner (durable.runOpen).
        ...(DBOS.workflowID ? { runId: DBOS.workflowID } : {})
      })
    });
  }

  /** Core API 0.3.45: a scope moved to this account (scopeTransferNotices.ts delivers it, at least once). */
  async dispatchUnitTransfer(input: {
    unitId: string; transferId: string; fromRuntimeBindingId: string; toRuntimeBindingId: string;
    fromBotIdentityId?: string | undefined; toBotIdentityId?: string | undefined; transferredAt: Date; receivedAt?: Date | undefined;
  }): Promise<void> {
    const receivedAt = input.receivedAt ?? new Date();
    const current = await this.deps.scopeResolver.resolveScope(input.unitId);
    if (!current?.botProfileId) return;
    await this.dispatchToPlugins({
      subscription: 'unit.transferred',
      hookName: 'onUnitTransfer',
      scopes: [{ unitId: input.unitId, botProfileId: current.botProfileId }],
      buildEvent: (plugin): PluginUnitTransferredEvent => ({
        pluginId: plugin.manifest.pluginId,
        unitId: input.unitId,
        receivedAt,
        transferId: input.transferId,
        fromRuntimeBindingId: input.fromRuntimeBindingId,
        toRuntimeBindingId: input.toRuntimeBindingId,
        ...(input.fromBotIdentityId ? { fromBotIdentityId: input.fromBotIdentityId } : {}),
        ...(input.toBotIdentityId ? { toBotIdentityId: input.toBotIdentityId } : {}),
        transferredAt: input.transferredAt
      })
    });
  }

  async dispatchGroupDismantled(input: DispatchGroupDismantledInput): Promise<void> {
    const receivedAt = input.receivedAt ?? new Date();
    for (const result of flattenDismantleResults(input.result)) {
      const scopes = await this.resolveGroupLifecycleScopes(result.chatId);
      await this.dispatchToPlugins({
        subscription: 'group.dismantled',
        hookName: 'onGroupDismantled',
        scopes,
        buildEvent: (plugin, scope): PluginGroupDismantledEvent => ({
          pluginId: plugin.manifest.pluginId,
          unitId: scope.unitId,
          ...(scope.groupId ? { groupId: scope.groupId } : {}),
          ...(scope.groupWid ? { groupWid: scope.groupWid } : {}),
          ...(scope.managementMode ? { managementMode: scope.managementMode } : {}),
          receivedAt,
          chatId: result.chatId,
          result,
          ...(input.source ? { source: input.source } : {})
        })
      });
    }
  }

  private async dispatchToPlugins<Event>(input: {
    subscription: PluginEventSubscription;
    hookName: HookName;
    scopes: DispatchScope[];
    actorIdentityId?: string | undefined;
    targetPluginId?: string | undefined;
    targetJobName?: string | undefined;
    throwOnHookError?: boolean | undefined;
    sourceMessage?: NormalizedMessage | undefined;
    workKey?: string | undefined;
    recovery?: (pluginId: string) => OperationalRecovery;
    operationalReplay?: boolean;
    /** Plugins another crew bot handles this for. */
    skipPluginIds?: ReadonlySet<string> | undefined;
    /** A group message addressed to the crew: plugins that declare `crewMentions` handle it once, by its owner if quoted. */
    crewRequest?: CrewRequest | undefined;
    buildEvent(plugin: BotPlugin, scope: DispatchScope): Event;
  }): Promise<void> {
    if (!this.acceptingDispatches) {
      return;
    }
    this.activeDispatches += 1;
    try {
      await this.initialize();
    const candidatePlugins = this.deps.plugins.filter((plugin) => {
      const pluginId = plugin.manifest.pluginId;
      if (input.targetPluginId && pluginId !== input.targetPluginId) {
        return false;
      }
      if (input.skipPluginIds?.has(pluginId)) {
        return false;
      }
      if (!(plugin.manifest.eventSubscriptions ?? []).includes(input.subscription)) {
        return false;
      }
      if (
        input.subscription === 'plugin.job'
        && (
          typeof input.targetJobName !== 'string'
          || !plugin.manifest.backgroundJobs.includes(input.targetJobName)
        )
      ) {
        return false;
      }
      const hook = this.hooks.get(pluginId)?.[input.hookName];
      return typeof hook === 'function';
    });
    if (candidatePlugins.length === 0 || input.scopes.length === 0) {
      return;
    }
    // Settings come from the profile each scope (unit) resolved to.
    const profileOf = (scope: DispatchScope) => scope.botProfileId;
    // Crew requests: a plugin answers one request once even when several profiles (routes) of the chat enable it.
    const crewRequestScoped = new Set<string>();
    const dispatchConfigs = await this.deps.pluginManager.resolveDispatchConfigs({
      pluginIds: candidatePlugins.map((plugin) => plugin.manifest.pluginId),
      profileIds: input.scopes.flatMap(scope => scope.botProfileId ? [scope.botProfileId] : []),
      clockContexts: new Map(input.scopes.flatMap(scope => scope.botProfileId
        ? [[scope.botProfileId, { unitId: scope.botProfileId, groupWid: scope.groupWid }] as const] : []))
    });
      for (const scope of input.scopes) {
      for (const plugin of candidatePlugins) {
        const pluginId = plugin.manifest.pluginId;
        const profileId = profileOf(scope);
        const configResolution = profileId ? dispatchConfigs.get(profileId)?.get(pluginId) : undefined;
        const installedJobDispatch = input.subscription === 'plugin.job'
          && input.targetPluginId === pluginId
          && plugin.manifest.backgroundJobAvailability === 'installed'
          && typeof input.targetJobName === 'string'
          && plugin.manifest.backgroundJobs.includes(input.targetJobName);
        const handlerAuthorizedDirectPrivateDispatch = input.subscription === 'private.message'
          && input.targetPluginId === pluginId
          && Boolean(scope.directPrivateChatId);
        if (!configResolution && !installedJobDispatch && !handlerAuthorizedDirectPrivateDispatch) {
          continue;
        }
        const hooks = this.hooks.get(pluginId);
        const hook = hooks?.[input.hookName];
        if (typeof hook !== 'function') {
          continue;
        }
        const route = scope.operationalRoute;
        const assignments = this.deps.assignments;
        const workKey = input.sourceMessage ? crewMessageWorkKey(`message:${pluginId}`, input.sourceMessage) : input.workKey && `${input.workKey}:${pluginId}`;
        const crewRequest = plugin.manifest.crewMentions && input.crewRequest ? input.crewRequest : undefined;
        if (crewRequest) {
          if (crewRequestScoped.has(pluginId)) continue;
          crewRequestScoped.add(pluginId);
        }
        const claim = assignments && route && workKey ? await assignments.claim(route, workKey, { input: input.recovery?.(pluginId),
          ...(crewRequest?.addressing.quotedBotBindingId ? { owner: crewRequest.addressing.quotedBotBindingId } : {}) }) : null;
        const lease = claim?.lease ?? null;
        const begun = Boolean(route && lease && assignments && await assignments.begin(route, lease));
        if (crewRequest?.addressing.mentionsCrew && input.sourceMessage) {
          await this.recordCrewRequest(crewRequest, input.sourceMessage, scope, pluginId, workKey,
            !route ? 'solo' : !lease ? claim?.reason ?? 'no_route' : begun ? 'acquired' : 'revalidation_failed', claim?.candidates);
        }
        if (route && !begun) continue;
        try {
          if (configResolution?.kind === 'invalid-config') {
            throw configResolution.error;
          }
          const clockContext = { unitId: scope.unitId, groupWid: scope.groupWid, ...(scope.botProfileId ? { botProfileId: scope.botProfileId } : {}) };
          const sendOrigin = botSendOriginForPlugin(pluginId, {
            triggerMessageId: input.sourceMessage?.id,
            scheduled: input.subscription === 'plugin.job'
          });
          const invokeHook = async () => withBotSendOrigin(sendOrigin, () => withUnitClockContext(clockContext, () => hook({ ...input.buildEvent(plugin, scope), unitId: scope.unitId, profileId } as never)));
          const hookResult = installedJobDispatch
            && input.targetJobName
            && this.deps.services?.runWithInstalledJob
            ? await this.deps.services.runWithInstalledJob(pluginId, input.targetJobName, invokeHook)
            : await invokeHook();
          const actions = normalizeActions(hookResult);
          if (crewRequest?.addressing.mentionsCrew && input.sourceMessage && actions.length === 0) {
            // It was given a request to the crew and did nothing with it: the dropped mention this routing exists to stop.
            await this.recordCrewRequest(crewRequest, input.sourceMessage, scope, pluginId, workKey, 'unhandled');
          }
          if (route && assignments && actions.some(action => action.type === 'group.approveMembershipRequest')
              && !await assignments.stillAuthorized({ ...route, admission: true })) {
            throw new Error('Membership assignment or approval permission changed before dispatch.');
          }
          const outcomes = await withBotSendOrigin(sendOrigin, () => withUnitClockContext(clockContext, () => this.deps.actionExecutor.executeMany({
            pluginId,
            manifest: plugin.manifest,
            unitId: scope.unitId,
            ...(input.actorIdentityId ? { actorIdentityId: input.actorIdentityId } : {}),
            ...(scope.groupId ? { groupId: scope.groupId } : {}),
            ...(scope.groupWid ? { groupWid: scope.groupWid } : {}),
            ...(scope.managementMode ? { managementMode: scope.managementMode } : {}),
            ...(input.sourceMessage ? { sourceMessage: input.sourceMessage } : {}),
            actions
          })));
          if ((lease || input.operationalReplay) && outcomes?.some(outcome => outcome.status === 'failed')) {
            throw new Error('Some group duty effects could not be confirmed.');
          }
          if (lease) await assignments!.finish(lease, 'DONE');
        } catch (error) {
          if (lease) await assignments!.finish(lease, 'UNCERTAIN');
          if (crewRequest?.addressing.mentionsCrew && input.sourceMessage) {
            await this.recordCrewRequest(crewRequest, input.sourceMessage, scope, pluginId, workKey, 'failed');
          }
          this.deps.logger.error({ error: loggableError(error), pluginId, hook: input.hookName }, 'Plugin hook failed');
          await this.deps.audit.record({
            ...(input.actorIdentityId ? { actorIdentityId: input.actorIdentityId } : {}),
            unitId: scope.unitId,
            ...(scope.groupId ? { groupId: scope.groupId } : {}),
            action: 'plugin.hook.failed',
            targetJson: {
              pluginId,
              hook: input.hookName,
              subscription: input.subscription
            },
            metadataJson: {
              reason: error instanceof Error ? error.message : String(error)
            }
          });
          if (input.throwOnHookError) {
            throw error;
          }
        }
      }
      }
    } finally {
      this.activeDispatches -= 1;
      if (this.activeDispatches === 0) {
        for (const resolve of this.dispatchDrainWaiters) {
          resolve();
        }
        this.dispatchDrainWaiters.clear();
      }
    }
  }

  /**
   * Crew assistant routing diagnostics (no message text), for messages that mention the crew (a quote alone is routed to
   * its owner, unrecorded): whether a message addressed the crew, how, which bot took it
   * and why the others did not, and an `unhandled` routing failure when the plugin that took it did nothing.
   */
  private async recordCrewRequest(request: CrewRequest, message: NormalizedMessage, scope: DispatchScope, pluginId: string,
    workKey: string | undefined, decision: string, candidates?: number): Promise<void> {
    const details = {
      pluginId, chatId: message.chatId, messageId: message.id, workKey, decision,
      addressed: request.addressing.quotedBotBindingId ? 'mention+quote' : 'mention',
      direct: request.mentionsBot,
      mentionedBindingIds: request.addressing.mentionedBindingIds,
      ...(request.addressing.quotedBotBindingId ? { quotedBotBindingId: request.addressing.quotedBotBindingId } : {}),
      ...(candidates !== undefined ? { candidates } : {}),
      ...(scope.operationalRoute ? { assignmentId: scope.operationalRoute.assignment.id } : {})
    };
    if (decision === 'unhandled' || decision === 'no_eligible_responder') {
      this.deps.logger.warn(details, decision === 'unhandled' ? 'Crew request routing failure: the plugin that took it did nothing'
        : 'Crew request has no eligible responder');
    } else {
      this.deps.logger.info(details, 'Crew request routed');
    }
    await this.deps.audit.record({
      unitId: scope.unitId,
      ...(scope.groupId ? { groupId: scope.groupId } : {}),
      action: decision === 'unhandled' ? 'plugin.crew_request.unhandled' : 'plugin.crew_request.routed',
      targetJson: { pluginId, chatId: message.chatId, messageId: message.id },
      metadataJson: details
    }).catch((error: unknown) => this.deps.logger.warn({ error: loggableError(error), pluginId }, 'Could not record crew request routing'));
  }

  private async resolveGroupScopes(groupWid: string): Promise<DispatchScope[]> {
    const scopes = await this.deps.scopeResolver.resolveGroupScopes(groupWid);
    if (scopes.length === 0) {
      this.deps.logger.debug({ groupWid }, 'Skipping plugin event for unmanaged group');
    }
    return scopes.map(toDispatchScope);
  }

  private async resolveGroupLifecycleScopes(groupWid: string): Promise<DispatchScope[]> {
    const scopes = await this.deps.scopeResolver.resolveGroupLifecycleScopes(groupWid);
    if (scopes.length === 0) {
      this.deps.logger.debug({ groupWid }, 'Skipping plugin group lifecycle event for unmanaged group');
    }
    return scopes.map(toDispatchScope);
  }

  /**
   * `private.profile.message`: for each subscribing plugin, the person's contexts whose profile enables it decide
   * where the message goes: one → that context; several → the person's remembered answer, else one question for all
   * waiting plugins.
   */
  private async dispatchPrivateProfileMessage(input: DispatchPluginMessageInput, actor: MessageActor): Promise<void> {
    const resolver = this.deps.privateContexts;
    const identityId = actor.identityAddress?.identityId;
    if (!resolver || !identityId) return;
    const contexts = await resolver.contextsFor(identityId);
    if (!contexts.length) return;
    const asking: Array<{ pluginId: string; contexts: PrivateContext[] }> = [];
    for (const plugin of this.deps.plugins) {
      const pluginId = plugin.manifest.pluginId;
      if (!(plugin.manifest.eventSubscriptions ?? []).includes('private.profile.message')) continue;
      if (typeof this.hooks.get(pluginId)?.onMessage !== 'function') continue;
      const enabling: PrivateContext[] = [];
      for (const context of contexts) {
        if (await this.deps.pluginManager.isEnabled(pluginId, context.botProfileId).catch(() => false)) enabling.push(context);
      }
      const decision = await decidePrivateContext({ resolver, identityId, pluginId, enabling });
      if (decision.kind === 'one') await this.dispatchInPrivateContext(input, actor, pluginId, decision.context);
      else if (decision.kind === 'ask') asking.push({ pluginId, contexts: decision.contexts });
    }
    if (asking.length && this.deps.askPrivateContext) {
      const choices = [...new Map(asking.flatMap((entry) => entry.contexts).map((context) => [context.key, context])).values()];
      await this.deps.askPrivateContext({ message: input.message, actor, pluginIds: asking.map((entry) => entry.pluginId), contexts: choices });
    }
  }

  /** The person answered "which one?": the waiting message goes to each waiting plugin the chosen profile enables. */
  async dispatchPrivateContextAnswer(input: { message: NormalizedMessage; actor: MessageActor; pluginIds: readonly string[]; context: PrivateContext }): Promise<void> {
    await this.initialize();
    for (const pluginId of input.pluginIds) {
      if (!await this.deps.pluginManager.isEnabled(pluginId, input.context.botProfileId).catch(() => false)) continue;
      await this.dispatchInPrivateContext({
        message: input.message,
        isCommandLike: input.message.body.trim().startsWith('/'),
        mentionsBot: false
      }, input.actor, pluginId, input.context);
    }
  }

  private async dispatchInPrivateContext(
    input: Pick<DispatchPluginMessageInput, 'message' | 'isCommandLike' | 'mentionsBot'> & Partial<Pick<DispatchPluginMessageInput, 'receivedAt' | 'botIdentityId'>>,
    actor: MessageActor,
    pluginId: string,
    context: PrivateContext
  ): Promise<void> {
    const privateContext = { source: context.source, unitId: context.unitId, profileId: context.botProfileId, botProfileId: context.botProfileId, label: context.label };
    await this.dispatchToPlugins({
      subscription: 'private.profile.message',
      hookName: 'onMessage',
      scopes: [{ unitId: context.unitId, botProfileId: context.botProfileId, directPrivateChatId: input.message.chatId }],
      targetPluginId: pluginId,
      actorIdentityId: actor.identityAddress!.identityId!,
      sourceMessage: input.message,
      buildEvent: (plugin, scope): PluginMessageEvent => ({
        pluginId: plugin.manifest.pluginId,
        unitId: scope.unitId,
        receivedAt: input.receivedAt ?? new Date(),
        message: input.message,
        actor,
        actorIdentityId: actor.identityAddress!.identityId!,
        actorWid: actor.wid,
        isCommandLike: input.isCommandLike,
        mentionsBot: input.mentionsBot,
        ...(input.botIdentityId ? { botIdentityId: input.botIdentityId } : {}),
        privateContext
      })
    });
  }

  private async resolvePrivateMessageRoute(
    route: PluginPrivateMessageRoute,
    observedChatId: string
  ): Promise<DispatchScope | undefined> {
    if ('privateChatId' in route) {
      const unitId = route.unitId.trim();
      const privateChatId = route.privateChatId.trim().toLowerCase();
      if (
        !unitId.startsWith('direct:')
        || unitId.length <= 'direct:'.length
        || !privateChatId
        || privateChatId.endsWith('@g.us')
        || privateChatId !== observedChatId.trim().toLowerCase()
      ) {
        return undefined;
      }
      return { unitId, directPrivateChatId: privateChatId };
    }
    return this.resolveOwnedGroupRoute(route);
  }

  private async resolveOwnedGroupRoute(
    route: Extract<PluginPrivateMessageRoute, { groupWid: string }> | PluginPrivatePollVoteRoute
  ): Promise<DispatchScope | undefined> {
    const unitId = route.unitId.trim();
    const groupWid = route.groupWid.trim().toLowerCase();
    const groupId = route.groupId?.trim();
    if (!unitId || !groupWid.endsWith('@g.us') || (route.groupId !== undefined && !groupId)) {
      return undefined;
    }
    const scopes = await this.deps.scopeResolver.resolveGroupScopes(groupWid).catch(() => []);
    const resolved = scopes.find((scope) =>
      scope.unitId === unitId && (!groupId || scope.groupId === groupId)
    );
    return resolved ? toDispatchScope(resolved) : undefined;
  }

  private async resolveJobScopes(input: DispatchPluginJobInput): Promise<DispatchScope[]> {
    if (input.unitId) {
      const resolved = await this.deps.scopeResolver.resolveScope(input.unitId);
      // Bot Profiles v2: a job of a unit runs only on a bot that acts in one of its chats (where it uses a profile, the
      // same answer as UnitResolver.profileForUnit); resolveScope finds that chat. Ids that name no unit (a private
      // context's `direct:` ids) and every job until v2 run as before.
      if (!resolved && await this.deps.scopeResolver.isUnit(input.unitId)) return [];
      return [{
        unitId: input.unitId,
        ...(resolved?.botProfileId ? { botProfileId: resolved.botProfileId } : {}),
        groupId: input.groupId ?? resolved?.groupId,
        groupWid: input.groupWid ?? resolved?.groupWid,
        managementMode: resolved?.managementMode
      }];
    }
    if (input.groupWid) {
      return this.resolveGroupScopes(input.groupWid);
    }
    return [];
  }

  private accountStickersFor(
    pluginId: string,
    setFavoriteStickers: (files: TransportFile[], favorite: boolean) => Promise<{ count: number }>,
    listFavoriteStickerIds?: () => Promise<string[]>
  ): PluginAccountStickers {
    return {
      ...(listFavoriteStickerIds ? {
        // Read-only, so not audited: the ids are hashes of files the account already holds.
        listFavorites: async (input: { unitId: string }) => {
          if (!(await this.settings.isEnabled(pluginId, input.unitId))) {
            throw new Error(`Plugin ${pluginId} is not enabled in scope ${input.unitId}`);
          }
          return { ids: await listFavoriteStickerIds() };
        }
      } : {}),
      setFavorite: async (input) => {
        if (!(await this.settings.isEnabled(pluginId, input.unitId))) {
          throw new Error(`Plugin ${pluginId} is not enabled in scope ${input.unitId}`);
        }
        const result = await setFavoriteStickers(input.files, input.favorite);
        await this.deps.audit.record({
          unitId: input.unitId,
          action: input.favorite ? 'plugin.account.stickers.favorited' : 'plugin.account.stickers.unfavorited',
          targetJson: { pluginId },
          metadataJson: { count: result.count }
        });
        return result;
      }
    };
  }

  private archivedStickersFor(pluginId: string, source: ArchivedStickerSource): PluginArchivedStickers {
    const assertScope = async (unitId: string, chatId: string) => {
      const scopes = await this.deps.scopeResolver.resolveGroupScopes(chatId);
      if (!scopes.some((scope) => scope.unitId === unitId)) {
        throw new Error(`Archived chat ${chatId} is not in plugin scope ${unitId}`);
      }
    };
    return {
      list: async (input) => {
        await assertScope(input.unitId, input.chatId);
        const limit = Math.min(200, Math.max(1, Math.trunc(input.limit ?? 100)));
        const items = await source.list({ chatId: input.chatId, afterMediaId: input.afterMediaId, limit });
        if (items.length) {
          await this.deps.audit.record({
            unitId: input.unitId,
            action: 'plugin.archive.stickers.listed',
            targetJson: { pluginId, chatId: input.chatId },
            metadataJson: { count: items.length }
          });
        }
        return items;
      },
      stage: async (input) => {
        await assertScope(input.unitId, input.chatId);
        const store = this.deps.mediaStoreFactory?.(pluginId);
        if (!store?.stageBuffer) throw new Error('Plugin media staging is unavailable.');
        const download = await source.download(input.chatId, input.mediaId, input.unitId);
        if (!download) return { ok: false, reason: 'not-found', message: 'Archived sticker is no longer available.' };
        return store.stageBuffer(download, {
          fallbackFilename: 'sticker.webp',
          ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {})
        });
      }
    };
  }

  private runtimeContext(plugin: BotPlugin) {
    const pluginId = plugin.manifest.pluginId;
    const databases = this.deps.databaseRegistryFactory?.(plugin);
    const messageAttachmentStore = this.deps.messageAttachmentStore;
    const exportChatArchive = this.deps.exportChatArchive;
    const exportChatArchiveSet = this.deps.exportChatArchiveSet;
    const countNativeHistory = this.deps.countNativeHistory;
    return {
      get unitId() { return currentInvocationUnitId(); },
      get profileId() { const id = currentInvocationUnitId(); return id ? currentUnitClockContext(id).botProfileId : undefined; },
      pluginId,
      manifest: plugin.manifest,
      config: pluginDeploymentConfig(this.deps.config, pluginId, plugin.manifest),
      logger: this.deps.logger.child({ pluginId }),
      audit: this.deps.audit,
      dataStore: this.deps.dataStoreFactory?.(pluginId) ?? new PrismaPluginDataStore(pluginId),
      ...(plugin.manifest.crewCollection && this.deps.crewCollectionFor ? { crewCollection: this.deps.crewCollectionFor(plugin) } : {}),
      ...(this.deps.contactCapabilitiesFor ? { contacts: this.deps.contactCapabilitiesFor(plugin) } : {}),
      ephemeralStore: this.deps.ephemeralStoreFactory?.(pluginId) ?? new MemoryPluginEphemeralStore(pluginId),
      ...(this.deps.mediaStoreFactory ? { mediaStore: this.deps.mediaStoreFactory(pluginId) } : {}),
      ...(databases ? { databases } : {}),
      ...(this.deps.services ? { services: this.deps.services.forPlugin(pluginId) } : {}),
      ...(this.deps.hostPollsFor ? this.deps.hostPollsFor(plugin) : {}),
      queue: this.deps.queue,
      enqueuePluginJob: (input: PluginJobInput) => enqueuePluginJob(this.deps.queue, { ...input, pluginId }),
      ...((this.deps.admissionAuthority ?? this.deps.assignments) ? {
        canApproveMembership: (unitId: string, groupWid: string) =>
          (this.deps.admissionAuthority ?? this.deps.assignments)!.canApprove(unitId, groupWid)
      } : {}),
      ...(this.deps.privateDeliveryStatusFor ? { privateDeliveryStatus: this.deps.privateDeliveryStatusFor(pluginId) } : {}),
      ...(this.deps.privateDeliveryEstimateFor ? { privateDeliveryEstimate: this.deps.privateDeliveryEstimateFor(pluginId) } : {}),
      ...(this.deps.identityAccessFactory ? { identityAccess: this.deps.identityAccessFactory(pluginId) } : {}),
      ai: pluginAi(plugin.manifest, this.deps.i18n, this.deps.config, this.deps.pluginManager),
      i18n: pluginLanguageService(this.deps.i18n, pluginId, this.deps.config, this.deps.pluginManager),
      ...(messageAttachmentStore ? {
        messageSlotsWithAttachments: async (unitId: string) => {
          if (!(await this.settings.isEnabled(pluginId, unitId))) return new Set<string>();
          const profileId = currentUnitClockContext(unitId).botProfileId ?? (await this.deps.scopeResolver.resolveScope(unitId))?.botProfileId;
          const attachmentsBySlot = await messageAttachmentStore.effective(profileId);
          const namespacePrefix = `${plugin.manifest.messageNamespace}.`;
          return new Set(Object.keys(plugin.manifest.defaultMessages).filter(key =>
            key.startsWith(namespacePrefix) && attachmentsBySlot[key]?.length
          ));
        }
      } : {}),
      ...(this.deps.flowEngine ? { flowEngine: scopedFlowEngine(this.deps.flowEngine, pluginId) } : {}),
      ...(plugin === this.deps.conversationPlugin && this.deps.executeCommand ? { executeCommand: this.deps.executeCommand } : {}),
      ...(plugin === this.deps.conversationPlugin && this.deps.preflightCommand ? { preflightCommand: this.deps.preflightCommand } : {}),
      ...(this.deps.commandInventory ? { commandInventory: this.deps.commandInventory } : {}),
      ...(plugin === this.deps.conversationPlugin && this.deps.assistantHelpSnapshotFor ? { assistantHelpSnapshotFor: this.deps.assistantHelpSnapshotFor } : {}),
      ...(plugin === this.deps.conversationPlugin && this.deps.assistantPlatformContext ? { assistantPlatformContext: this.deps.assistantPlatformContext } : {}),
      ...(plugin === this.deps.conversationPlugin && this.deps.assistantTools ? { assistantTools: this.deps.assistantTools } : {}),
      ...(plugin === this.deps.conversationPlugin && this.deps.assistantRunRegistry ? { assistantRunRegistry: this.deps.assistantRunRegistry } : {}),
      ...(plugin === this.deps.conversationPlugin && this.deps.assistantPersonality ? { assistantPersonality: this.deps.assistantPersonality } : {}),
      ...(plugin === this.deps.conversationPlugin && this.deps.resolveAssistantQuoteThread ? { resolveAssistantQuoteThread: this.deps.resolveAssistantQuoteThread } : {}),
      ...(plugin === this.deps.conversationPlugin && this.deps.resolveAssistantAmbientConversation ? { resolveAssistantAmbientConversation: this.deps.resolveAssistantAmbientConversation } : {}),
      ...(plugin === this.deps.conversationPlugin && this.deps.assistantSelfActivity ? { assistantSelfActivity: this.deps.assistantSelfActivity } : {}),
      ...(plugin === this.deps.conversationPlugin && this.deps.assistantReplyMedia ? { assistantReplyMedia: this.deps.assistantReplyMedia } : {}),
      ...(plugin === this.deps.conversationPlugin && this.deps.rememberAssistantQuoteThreadMessage ? { rememberAssistantQuoteThreadMessage: this.deps.rememberAssistantQuoteThreadMessage } : {}),
      ...(plugin === this.deps.conversationPlugin && this.deps.sendAssistantStatusText ? { sendAssistantStatusText: this.deps.sendAssistantStatusText } : {}),
      ...(this.deps.sendText ? { sendText: this.deps.sendText } : {}),
      ...(this.deps.sendMedia ? { sendMedia: this.deps.sendMedia } : {}),
      ...(this.deps.pinMessage ? { pinMessage: this.deps.pinMessage } : {}),
      ...(this.deps.unpinMessage ? { unpinMessage: this.deps.unpinMessage } : {}),
      ...(this.deps.editMessage ? { editMessage: this.deps.editMessage } : {}),
      ...(this.deps.deleteMessage ? { deleteMessage: this.deps.deleteMessage } : {}),
      ...(this.deps.setGroupSubject ? { setGroupSubject: this.deps.setGroupSubject } : {}),
      // 12-09: what a hook would return for one group, run now, with each action's outcome (executeGroupActions below).
      executeGroupActions: (input: HookGroupActionsInput) => this.executeGroupActions(plugin, input),
      clockFor: (unitId: string, context?: UnitClockContext) => this.settings.clockFor(unitId, context),
      configFor: async (unitId: string, actorIdentityId?: string | undefined) =>
        (await this.settings.resolveConfig(pluginId, unitId, actorIdentityId)).config,
      enabledFor: (unitId: string) => this.settings.isEnabled(pluginId, unitId),
      setConfig: async (unitId: string, patch: Record<string, unknown>) => {
        await this.settings.setConfig(pluginId, unitId, patch);
      },
      catalog: {
        commandDiscovery: this.deps.commandDiscovery,
        listManifests: () => this.deps.plugins.map((candidate) => candidate.manifest),
        enabledFor: (candidatePluginId: string, unitId: string) =>
          this.settings.isEnabled(candidatePluginId, unitId),
        configFor: async (candidatePluginId: string, unitId: string, actorIdentityId?: string | undefined) =>
          (await this.settings.resolveConfig(candidatePluginId, unitId, actorIdentityId)).config
      },
      ...(this.deps.botCapabilitiesFor ? { botCapabilitiesFor: this.deps.botCapabilitiesFor } : {}),
      ...(plugin.manifest.kind === 'managed_group' && this.deps.getGroupMetadataSnapshot
        ? { getGroupMetadataSnapshot: this.deps.getGroupMetadataSnapshot }
        : {}),
      ...(this.deps.getGroupParticipants ? { getGroupParticipants: this.deps.getGroupParticipants } : {}),
      ...(this.deps.getGroupMembershipRequests ? { getGroupMembershipRequests: this.deps.getGroupMembershipRequests } : {}),
      ...(this.deps.getUserProfileNames ? { getUserProfileNames: this.deps.getUserProfileNames } : {}),
      ...(this.deps.getIdentityProfilePicture ? { getIdentityProfilePicture: this.deps.getIdentityProfilePicture } : {}),
      ...(this.deps.getAuthoritativeGroupParticipantSnapshot
        ? { getAuthoritativeGroupParticipantSnapshot: this.deps.getAuthoritativeGroupParticipantSnapshot }
        : {}),
      ...(this.deps.getCurrentBotWid ? { getCurrentBotWid: this.deps.getCurrentBotWid } : {}),
      ...(this.deps.getOperatorBots ? { getOperatorBots: this.deps.getOperatorBots } : {}),
      ...(this.deps.transportProviderReady
        ? { transportProviderReady: this.deps.transportProviderReady }
        : {}),
      ...(this.deps.isKnownContact ? { isKnownContact: this.deps.isKnownContact } : {}),
      ...(this.deps.pollVoteReadbackFor ? { pollVoteReadbackFor: this.deps.pollVoteReadbackFor } : {}),
      ...(this.deps.releasePollSendReceipt
        ? {
            releasePollSendReceipt: (chatId: string, idempotencyKey: string) =>
              this.deps.releasePollSendReceipt!(chatId, idempotencyKey, pluginId)
          }
        : {}),
      resolveIdentityAddress: this.deps.resolveIdentityAddress,
      ...(this.deps.resolveStableIdentityById
        ? { resolveStableIdentityById: this.deps.resolveStableIdentityById }
        : {}),
      ...(this.deps.communityGroupWidForUnit ? { communityGroupWidForUnit: this.deps.communityGroupWidForUnit } : {}),
      ...(this.deps.communityAnnouncementGroupWidForUnit ? { communityAnnouncementGroupWidForUnit: this.deps.communityAnnouncementGroupWidForUnit } : {}),
      ...(this.deps.resolveCommunitySuggestionTarget
        ? { resolveCommunitySuggestionTarget: this.deps.resolveCommunitySuggestionTarget }
        : {}),
      ...(this.deps.listCommunityGroupSuggestions
        ? { listCommunityGroupSuggestions: this.deps.listCommunityGroupSuggestions }
        : {}),
      ...(this.deps.rejectCommunityGroupSuggestion
        ? { rejectCommunityGroupSuggestion: this.deps.rejectCommunityGroupSuggestion }
        : {}),
      ...(this.deps.communityParentGroupWidForGroup ? { communityParentGroupWidForGroup: this.deps.communityParentGroupWidForGroup } : {}),
      ...(this.deps.isCommunityChildGroup ? { isCommunityChildGroup: this.deps.isCommunityChildGroup } : {}),
      memberUnitFor: (unitId: string) => this.deps.scopeResolver.memberUnitFor(unitId, id => this.settings.isEnabled(pluginId, id)),
      listEnabledUnits: () => this.settings.listEnabledUnits(pluginId),
      ...(this.deps.coveredGroupsForUnit ? { coveredGroupsForUnit: this.deps.coveredGroupsForUnit } : {}),
      ...(this.deps.currentMemberIdentityIdsForUnit
        ? { currentMemberIdentityIdsForUnit: this.deps.currentMemberIdentityIdsForUnit }
        : {}),
      ...(this.deps.archivedCoveredGroup ? { archivedCoveredGroup: this.deps.archivedCoveredGroup } : {}),
      ...(this.deps.recordedUnitMember ? { recordedUnitMember: this.deps.recordedUnitMember } : {}),
      ...(this.deps.accessRestrictions
        ? { accessRestrictionsForUnit: pluginAccessRestrictionsReader({
          pluginId,
          restrictions: this.deps.accessRestrictions,
          enabledFor: unitId => this.settings.isEnabled(pluginId, unitId)
        }) }
        : {}),
      ...(this.deps.privateTextReceipt ? { privateTextReceipt: this.deps.privateTextReceipt(pluginId) } : {}),
      ...(this.deps.newcomerGuideFor ? { newcomerGuideFor: this.deps.newcomerGuideFor(pluginId) } : {}),
      ...(this.deps.getGroupInviteCode ? { getGroupInviteCode: this.deps.getGroupInviteCode } : {}),
      ...(exportChatArchive ? {
        exportChatArchive: async (input: PluginChatArchiveExportInput) => {
          const scopes = await this.deps.scopeResolver.resolveGroupScopes(input.chatId);
          if (!scopes.some((scope) => scope.unitId === input.unitId)) {
            throw new Error(`Archived chat ${input.chatId} is not in plugin scope ${input.unitId}`);
          }
          // Runtime plugins may choose the recipient, but the archive service remains
          // authoritative for that recipient's access. Operator exports use a separate capability.
          return exportChatArchive({ ...input, skipAuthorization: false });
        }
      } : {}),
      ...(exportChatArchiveSet ? {
        exportChatArchiveSet: async (input: PluginChatArchiveExportInput) => {
          const scopes = await this.deps.scopeResolver.resolveGroupScopes(input.chatId);
          if (!scopes.some((scope) => scope.unitId === input.unitId)) {
            throw new Error(`Archived chat ${input.chatId} is not in plugin scope ${input.unitId}`);
          }
          return exportChatArchiveSet({ ...input, skipAuthorization: false });
        }
      } : {}),
      ...(countNativeHistory ? {
        countNativeHistory: async (input: PluginNativeHistoryCountInput) => {
          const scopes = await this.deps.scopeResolver.resolveGroupScopes(input.chatId);
          if (!scopes.some((scope) => scope.unitId === input.unitId)) {
            throw new Error(`Archived chat ${input.chatId} is not in plugin scope ${input.unitId}`);
          }
          return countNativeHistory(input.chatId, input.until ?? new Date());
        }
      } : {}),
      ...(this.deps.archivedStickers ? { archivedStickers: this.archivedStickersFor(pluginId, this.deps.archivedStickers) } : {}),
      ...(this.deps.setFavoriteStickers ? { accountStickers: this.accountStickersFor(pluginId, this.deps.setFavoriteStickers, this.deps.listFavoriteStickerIds) } : {}),
      ...(this.deps.createGroup ? { createGroup: this.deps.createGroup } : {}),
      ...(this.deps.registerManagedGroup ? { registerManagedGroup: this.deps.registerManagedGroup } : {}),
      ...(this.deps.detachManagedGroup ? { detachManagedGroup: this.deps.detachManagedGroup } : {}),
      ...(this.deps.removeParticipant ? { removeParticipant: this.deps.removeParticipant } : {}),
      ...(this.deps.leaveGroup ? { leaveGroup: this.deps.leaveGroup } : {}),
      ...(this.deps.dismantleManagedGroup ? { dismantleManagedGroup: this.deps.dismantleManagedGroup } : {}),
      ...(this.deps.explainPermission ? { explainPermission: this.deps.explainPermission } : {})
    };
  }
}

function normalizeActions(actions: PluginAction[] | void): PluginAction[] {
  return Array.isArray(actions) ? actions : [];
}

function flattenDismantleResults(result: DismantleManagedGroupResult): DismantleManagedGroupResult[] {
  return [
    ...(result.childResults ?? []).flatMap((child) => flattenDismantleResults(child)),
    result
  ];
}

function toDispatchScope(scope: ResolvedPluginScope): DispatchScope {
  return {
    botProfileId: scope.botProfileId,
    unitId: scope.unitId,
    groupId: scope.groupId,
    groupWid: scope.groupWid,
    ...(scope.groupDisplayName ? { groupDisplayName: scope.groupDisplayName } : {}),
    managementMode: scope.managementMode
  };
}

function topologyPolicyState(value: unknown): PluginTopologyCoveragePolicyState | undefined {
  if (!value || typeof value !== 'object' || typeof (value as { enabled?: unknown }).enabled !== 'boolean') {
    return undefined;
  }
  const record = value as { enabled: boolean; updatedAt?: unknown };
  return {
    enabled: record.enabled,
    ...(typeof record.updatedAt === 'string' ? { updatedAt: record.updatedAt } : {})
  };
}
