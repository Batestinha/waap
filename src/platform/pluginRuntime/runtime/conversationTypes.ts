import type { FlowEngine } from '../../../adminBot/flows/flowEngine';
import type { CommandRouter } from '../../../adminBot/router/commandRouter';
import type { MessageActor } from '../../identity/messageActor';
import type { AssistantRunRegistry, AssistantConfig, AssistantChatSurface, AssistantModel, AssistantPlane, AssistantPlatformContext, AssistantConversationContext, AssistantAmbientConversationContext, AssistantInvocationKind, AssistantQuotaStore, ResolveAssistantAmbientConversationInput, AssistantSelfActivityReader, AssistantTool, AssistantHelpSnapshot, AssistantHelpReference, AssistantHelpMatch } from '../../nlAssistant';
import type { TemplateMessageMentions, PluginTemplateMentionContext } from '../../templates/conditionalTemplate';
import type { AppConfig } from '../../config/runtimeConfig';
import type { PluginAction } from '../../pluginRuntime/runtime/pluginActionTypes';
import type { PluginCommandExecutionInput, PluginCommandExecutionResult, PluginCommandPreflight } from '../../pluginRuntime/runtime/pluginCommandExecution';
import type { PluginEphemeralStore } from '../../pluginRuntime/runtime/pluginEphemeralStore';
import type { PluginMediaStore } from '../../pluginRuntime/runtime/pluginMediaStore';
import type { PluginRuntimeCatalog, PluginPermissionExplanation } from '../../pluginRuntime/runtime/pluginRuntimeContext';
import type { GroupCapabilities, NormalizedMessage, QuotePolicy } from '../../transport/transportTypes';
import type { LocaleResolutionContext, ResolvedLocale, TranslateFn } from '../../i18n';
import type { AssistantReplyMediaSource } from '../../nlAssistant/replyMedia';
import type { TransportFile } from '../../transport/transportTypes';
import type { FlowChoiceHelpInput, FlowChoiceHelp } from '../../../adminBot/flows/flowChoiceHelp';
import type { WorkflowRunRecord } from '../../workflows/store';
import type { BotPlugin } from '../types';

export interface AssistantConversationRuntime {
  assistantPersonality?: import('../../nlAssistant/personalityStore').AssistantPersonalityStore | undefined;
  templateMentions?: PluginTemplateMentionContext | undefined;
  executeAssistantToolPluginActions?: import('../../pluginRuntime/types').PluginCommandContext['executeAssistantToolPluginActions'];
  config: Pick<AppConfig, 'RUNTIME_BINDING_ID'>;
  ephemeralStore: PluginEphemeralStore;
  mediaStore?: PluginMediaStore | undefined;
  flowEngine?: FlowEngine | undefined;
  executeCommand?: ((input: PluginCommandExecutionInput) => Promise<PluginCommandExecutionResult>) | undefined;
  preflightCommand?: PluginCommandPreflight | undefined;
  commandInventory?: (() => ReturnType<CommandRouter['listCommands']>) | undefined;
  catalog?: PluginRuntimeCatalog | undefined;
  botCapabilitiesFor?: ((groupWid: string) => Promise<GroupCapabilities | undefined>) | undefined;
  explainPermission?: ((input: {
    actorIdentityId: string;
    action: string;
    scopeId: string;
    pluginId?: string | undefined;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    requiresCurrentManagedGroupMembership?: boolean | undefined;
    currentManagedGroupMembershipMode?: 'current_group' | 'effective_scope' | undefined;
    allowCurrentManagedGroupMember?: boolean | undefined;
  }) => Promise<PluginPermissionExplanation>) | undefined;
  assistantPlatformContext?: (() => Promise<AssistantPlatformContext>) | undefined;
  assistantTools?: AssistantTool[] | undefined;
  runRegistry?: AssistantRunRegistry | undefined;
  resolveQuoteThread?: ((input: {
    scopeId: string;
    message: NormalizedMessage;
    actor: MessageActor;
    question: string;
  }) => Promise<AssistantConversationContext | undefined>) | undefined;
  resolveAmbientConversation?: ((
    input: ResolveAssistantAmbientConversationInput
  ) => Promise<AssistantAmbientConversationContext | undefined>) | undefined;
  /** What this bot account itself sent; available to the assistant only. */
  selfActivity?: AssistantSelfActivityReader | undefined;
  /** Favourite stickers and conversation media, for native replies. */
  replyMedia?: AssistantReplyMediaSource | undefined;
  rememberQuoteThreadMessage?: ((input: {
    scopeId: string;
    message: NormalizedMessage;
    role: 'user' | 'assistant';
    actor?: MessageActor | undefined;
    text?: string | undefined;
    source: string;
    invocation?: AssistantInvocationKind | undefined;
    chatSurface?: AssistantChatSurface | undefined;
    storeText?: boolean | undefined;
  }) => Promise<void>) | undefined;
  resolveLocale?: ((input: LocaleResolutionContext) => Promise<ResolvedLocale>) | undefined;
  resolveScopeLocale?: ((scopeId: string) => Promise<ResolvedLocale>) | undefined;
  translateResolvedLocale?: ((locale: ResolvedLocale) => TranslateFn) | undefined;
  sendStatusText?: ((input: {
    chatId: string;
    text: string;
    idempotencyKey?: string | undefined;
    quotePolicy?: QuotePolicy | undefined;
    quotedMessageId?: string | undefined;
  } & TemplateMessageMentions) => Promise<void>) | undefined;
}

export interface AssistantConversationInput {
  message: NormalizedMessage;
  actor: MessageActor;
  scopeId: string;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
  plane: AssistantPlane;
  invocation: AssistantInvocationKind;
  chatSurface: AssistantChatSurface;
  question: string;
  config: AssistantConfig;
  runtime: AssistantConversationRuntime;
  model?: AssistantModel | undefined;
  quotaStore?: AssistantQuotaStore | undefined;
  now?: Date | undefined;
  botIdentityId?: string | undefined;
  mentionsBot?: boolean | undefined;
  isQuoteReplyToBot?: boolean | undefined;
  quotedAssistantTaskRunId?: string | undefined;
  signal?: AbortSignal | undefined;
  helpSnapshot?: AssistantHelpSnapshot | undefined;
}
export interface AssistantConversationResult {
  visual?: TransportFile | undefined;
  /** The reply's native message (poll, sticker, media, file), sent after its text. */
  deliveryActions?: PluginAction[] | undefined;
  personalityTicket?: import('../../nlAssistant/personality').PersonalityTicket | undefined;
  messageMentions?: TemplateMessageMentions | undefined;
  text: string;
  reply: boolean;
  pluginActions: PluginAction[];
}

export type AssistantHelpFallbackReason =
  | 'assistant-disabled'
  | 'question-too-long'
  | 'unauthorized'
  | 'provider-unavailable'
  | 'quota-blocked'
  | 'provider-failure'
  | 'ai-unresolved'
  | 'no-match';

export type AssistantHelpConversationResult =
  | {
      kind: 'selection';
      selection: AssistantHelpReference;
      explanation: string;
      usedAi: boolean;
      source: 'exact' | 'ai';
      pluginActions: PluginAction[];
    }
  | {
      kind: 'matches';
      matches: AssistantHelpMatch[];
      usedAi: false;
      reason: AssistantHelpFallbackReason;
      pluginActions: PluginAction[];
    }
  | {
      kind: 'root';
      usedAi: false;
      reason: AssistantHelpFallbackReason;
      pluginActions: PluginAction[];
    };

export interface AssistantHelpConversationInput extends Omit<AssistantConversationInput, 'question' | 'helpSnapshot'> {
  query: string;
  snapshot: AssistantHelpSnapshot;
}
export interface ManagedAssistantPermissionInput {
  actorIdentityId: string;
  action: 'assistant.allowed';
  scopeId: string;
  pluginId: string;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  requiresCurrentManagedGroupMembership: true;
  currentManagedGroupMembershipMode: 'effective_scope';
  allowCurrentManagedGroupMember?: true | undefined;
}

export interface ManagedAssistantPermissionDecision {
  allowed: boolean;
  reasons: string[];
}

export type ExplainManagedAssistantPermission = (
  input: ManagedAssistantPermissionInput
) => Promise<ManagedAssistantPermissionDecision>;

interface FlowHelpScope {
  scopeId: string;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  config: AssistantConfig;
  locale: string;
}

export interface ConversationProvider {
  default: BotPlugin;
  personalAssistant(): BotPlugin;
  askAssistant(input: AssistantConversationInput): Promise<AssistantConversationResult>;
  askAssistantHelp(input: AssistantHelpConversationInput): Promise<AssistantHelpConversationResult>;
  privateFollowUpTask(runs: WorkflowRunRecord[]): WorkflowRunRecord | undefined;
  explainManagedAssistantAccess(input: {
    actorIdentityId: string;
    scopeId: string;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    config: Pick<AssistantConfig, 'access'>;
    explainPermission?: ExplainManagedAssistantPermission | undefined;
  }): Promise<ManagedAssistantPermissionDecision>;
  cancelPendingAssistantToolApprovals(input: {
    ephemeralStore: PluginEphemeralStore;
    flowEngine?: FlowEngine | undefined;
    chatId: string;
    actorIdentityId: string;
  }): Promise<number>;
  createAssistantFlowChoiceHelp(deps: {
    appConfig: Pick<AppConfig, 'RUNTIME_BINDING_ID'>;
    store: PluginEphemeralStore;
    mentionsBot(message: FlowChoiceHelpInput['message']): Promise<boolean>;
    authorize(input: FlowChoiceHelpInput): Promise<FlowHelpScope | undefined>;
    deliver(input: FlowChoiceHelpInput, scope: FlowHelpScope, text: string, audit: PluginAction[]): Promise<void>;
  }): FlowChoiceHelp;
}
