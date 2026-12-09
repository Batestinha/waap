import { discoverAssistantCommands } from '../../../platform/nlAssistant/discoveryCache';
import { markPrivateMessageRequester } from '../../../platform/transport/privateMessageSafety';
import { runWithPaceTier } from '../../../platform/transport/paceGate';
import { discoverAssistantTools } from '../../../platform/nlAssistant/tools';
import type { FlowEngine } from '../../../adminBot/flows/flowEngine';
import type { CommandRouter } from '../../../adminBot/router/commandRouter';
import { isDelegatedCommandRunning } from '../../../adminBot/router/commandDelegation';
import { requireStableIdentityAddress, type MessageActor } from '../../../platform/identity/messageActor';
import {
  assistantFailureAuditRecord,
  assistantInteractionAuditRecord,
  buildAssistantContext,
  checkAssistantQuota,
  createAssistantHelpModelContext,
  createAssistantHelpTools,
  createCoreAssistantTools,
  coreAssistantWebSearchOptions,
  createAssistantModel,
  assistantErrorModelUsage,
  createAssistantModelFromSettings,
  resolveAssistantModelProviderFromSettings,
  runAssistant,
  StaticAssistantToolRegistry,
  isAssistantCancellation,
  throwIfAborted,
  exactAssistantHelpMatch,
  assistantHelpGetOutput,
  isAssistantHelpQuery,
  rankAssistantHelpMatches,
  resolveAssistantHelpSelection,
  sanitizeAssistantHelpExplanation,
  assistantHelpReferenceSchema,

  ASSISTANT_HELP_GET_TOOL,
  ASSISTANT_HELP_SEARCH_TOOL,
  type AssistantRunRegistry,
  type AssistantRunResult,
  type AssistantConfig,
  type AssistantChatSurface,
  type AssistantModel,
  type AssistantPlane,
  type AssistantPlatformContext,
  type AssistantConversationContext,
  type AssistantAmbientConversationContext,
  type AssistantInvocationKind,
  type AssistantQuotaStore,
  type ResolveAssistantAmbientConversationInput,
  type AssistantQuotedMessageContext,
  type AssistantSelfActivityReader,
  type AssistantTool,
  type AssistantToolContext,
  type AssistantThreadRole,
  type AssistantHelpSnapshot,
  type AssistantHelpReference,
  type AssistantHelpMatch,
  type ResolvedAssistantHelpSelection
} from '../../../platform/nlAssistant';
import { renderValueTemplate, combineResolvedTemplate, resolvePluginTemplateMentions, type TemplateMessageMentions, type PluginTemplateMentionContext } from '../../../platform/templates/conditionalTemplate';
import { ASSISTANT_MESSAGE_TEMPLATE_DEFINITION } from '../../../platform/nlAssistant/config';
import { selectAcknowledgementText } from './acknowledgementSelection';
import type { AppConfig } from '../../../platform/config/runtimeConfig';
import { logger } from '../../../platform/logging/logger';
import { assistantErrorDetails } from '../../../platform/nlAssistant/diagnostics';
import type { PluginAction } from '../../../platform/pluginRuntime/runtime/pluginActionTypes';
import type { PluginCommandExecutionInput, PluginCommandExecutionResult, PluginCommandPreflight } from '../../../platform/pluginRuntime/runtime/pluginCommandExecution';
import type { PluginEphemeralStore } from '../../../platform/pluginRuntime/runtime/pluginEphemeralStore';
import type { PluginMediaStore } from '../../../platform/pluginRuntime/runtime/pluginMediaStore';
import type { PluginRuntimeCatalog, PluginPermissionExplanation } from '../../../platform/pluginRuntime/runtime/pluginRuntimeContext';
import {
  requiredQuotePolicy,
  type GroupCapabilities,
  type NormalizedMessage,
  type QuotePolicy
} from '../../../platform/transport/transportTypes';
import {
  CORE_EN_MESSAGES,
  type LocaleResolutionContext,
  type MessageParams,
  type ResolvedLocale,
  type TranslateFn
} from '../../../platform/i18n';
import { assistantAuditRecordToPluginAction, assistantAuditRecordsToPluginActions } from './auditAdapter';
import { explainManagedAssistantAccess } from './accessPolicy';
import { summarizeOfficialPluginConfig } from './contextSummaries';
import { executeAssistantToolCall } from './execution';
import { assistantReplyDeliveryActions, type AssistantReplyMediaSource } from '../../../platform/nlAssistant/replyMedia';
import type { AssistantReplyDelivery } from '../../../platform/nlAssistant/replyDelivery';
import { assistantClarifyReplyText } from '../../../platform/nlAssistant/clarifyOptions';
import { isOpenAssistantTask, matchAssistantTask, privateFollowUpTask, runConfirmedAssistant, taskContinuation } from './taskWorkflow';
import { renderAssistantReplyChart } from '../../../platform/nlAssistant/replyChart';
import type { TransportFile } from '../../../platform/transport/transportTypes';
import { assistantReplyAudience, personalizeReply } from './personality';
import { assistantMessages } from './messages';

const pluginId = 'official.nl-assistant';

export interface AssistantConversationRuntime {
  assistantPersonality?: import('../../../platform/nlAssistant/personalityStore').AssistantPersonalityStore | undefined;
  templateMentions?: PluginTemplateMentionContext | undefined;
  executeAssistantToolPluginActions?: import('../../../platform/pluginRuntime/types').PluginCommandContext['executeAssistantToolPluginActions'];
  config: AppConfig;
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

type AssistantStatusTemplateInput = Pick<AssistantConversationInput,
  'message' | 'actor' | 'scopeId' | 'chatSurface' | 'invocation'> & {
    runtime: Pick<AssistantConversationRuntime, 'templateMentions'>;
  };

export interface AssistantConversationResult {
  visual?: TransportFile | undefined;
  /** The reply's native message (poll, sticker, media, file), sent after its text. */
  deliveryActions?: PluginAction[] | undefined;
  personalityTicket?: import('../../../platform/nlAssistant/personality').PersonalityTicket | undefined;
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

/**
 * Selects help semantically while keeping deterministic catalog rendering
 * authoritative. The model receives no command inventory, config, archive,
 * ambient messages, caller IDs, or scope IDs; it can only search/get the
 * supplied already-filtered snapshot through the two read-only help tools.
 */
export async function askAssistantHelp(
  input: AssistantHelpConversationInput
): Promise<AssistantHelpConversationResult> {
  const exact = exactAssistantHelpMatch(input.snapshot, input.query);
  if (exact) {
    return {
      kind: 'selection',
      selection: exact.selection,
      explanation: selectionSummary(exact),
      usedAi: false,
      source: 'exact',
      pluginActions: []
    };
  }

  if (input.query.trim().length > input.config.maxQuestionLength) {
    return deterministicHelpFallback(input, 'question-too-long');
  }

  if (!input.config.enabled) {
    return deterministicHelpFallback(input, 'assistant-disabled');
  }

  const permission = input.plane === 'managed_group'
    ? await explainManagedAssistantAccess({
        actorIdentityId: requireStableIdentityAddress(input.actor).identityId,
        scopeId: input.scopeId,
        ...(input.groupId ? { groupId: input.groupId } : {}),
        ...(input.groupWid ? { groupWid: input.groupWid } : {}),
        config: input.config,
        ...(input.runtime.explainPermission
          ? { explainPermission: input.runtime.explainPermission }
          : {})
      })
    : await input.runtime.explainPermission?.({
        actorIdentityId: requireStableIdentityAddress(input.actor).identityId,
        action: 'ops.read',
        scopeId: input.scopeId,
        ...(input.groupId ? { groupId: input.groupId } : {}),
        ...(input.groupWid ? { groupWid: input.groupWid } : {})
      });
  if (!permission?.allowed) {
    return deterministicHelpFallback(input, 'unauthorized', [helpFallbackAuditAction('unauthorized')]);
  }

  const responseLocale = await resolveAssistantResponseLocale({ ...input, question: input.query });
  const translate = responseLocale && input.runtime.translateResolvedLocale
    ? input.runtime.translateResolvedLocale(responseLocale)
    : undefined;

  let effectiveProvider: AssistantConfig['model']['provider'];
  try {
    effectiveProvider = input.model
      ? input.config.model.provider
      : await resolveAssistantModelProviderFromSettings(input.config);
  } catch (error) {
    return deterministicHelpFallback(input, 'provider-failure', [
      helpFallbackAuditAction('provider-failure'),
      assistantAuditRecordToPluginAction(assistantFailureAuditRecord({
        invocation: input.invocation,
        chatSurface: input.chatSurface,
        threadRole: assistantThreadRole(input.invocation),
        question: input.query,
        config: input.config,
        error
      }))
    ]);
  }
  if (effectiveProvider === 'deterministic' && !input.model) {
    return deterministicHelpFallback(input, 'provider-unavailable', [helpFallbackAuditAction('provider-unavailable')]);
  }

  const assistantConfig: AssistantConfig = {
    ...input.config,
    allowCommandExecution: false,
    ambientContext: {
      ...input.config.ambientContext,
      enabled: false
    },
    model: {
      ...input.config.model,
      provider: effectiveProvider
    }
  };
  const quota = await checkAssistantQuota({
    quotaKey: pluginId,
    config: assistantConfig,
    actorIdentityId: requireAssistantActorIdentityId(input.actor),
    scopeId: input.scopeId,
    invocation: input.invocation,
    chatSurface: input.chatSurface,
    threadRole: assistantThreadRole(input.invocation),
    plane: input.plane,
    ...(translate ? { translate } : {}),
    ...(input.quotaStore ? { store: input.quotaStore } : {}),
    now: input.now ?? input.message.timestamp
  });
  if (quota.kind === 'blocked') {
    return deterministicHelpFallback(input, 'quota-blocked', [
      ...assistantAuditRecordsToPluginActions(quota.auditRecords),
      helpFallbackAuditAction('quota-blocked')
    ]);
  }

  const runHandle = input.runtime.runRegistry?.start({
    runtimeBindingId: input.runtime.config.RUNTIME_BINDING_ID,
    chatId: input.message.chatId,
    actorIdentityId: requireAssistantActorIdentityId(input.actor),
    scopeId: input.scopeId,
    ...(input.groupId ? { groupId: input.groupId } : {}),
    ...(input.groupWid ? { groupWid: input.groupWid } : {}),
    source: 'help:' + assistantRequestSource({ ...input, question: input.query }),
    question: input.query,
    startedAt: input.now ?? input.message.timestamp
  });
  const signal = input.signal ?? runHandle?.signal;
  const toolPluginActions: PluginAction[] = [];
  try {
    throwIfAborted(signal);
    const toolRegistry = new StaticAssistantToolRegistry(createAssistantHelpTools(input.snapshot));
    const tools = toolRegistry.list().map((tool) => tool.descriptor);
    const modelContext = createAssistantHelpModelContext(responseLocale?.locale);
    const toolAssistantContext = await buildAssistantContext({
      plane: input.plane,
      scopeId: input.scopeId,
      ...(input.groupId ? { groupId: input.groupId } : {}),
      ...(input.groupWid ? { groupWid: input.groupWid } : {}),
      ...(input.managementMode ? { managementMode: input.managementMode } : {}),
      actorWid: input.actor.wid,
      assistantConfig,
      permission,
      commandInventory: [],
      tools
    });
    const toolContext: AssistantToolContext = {
      appConfig: input.runtime.config,
      assistantConfig,
      plane: input.plane,
      invocation: input.invocation,
      chatSurface: input.chatSurface,
      threadRole: assistantThreadRole(input.invocation),
      ...(signal ? { signal } : {}),
      message: input.message,
      actor: input.actor,
      scopeId: input.scopeId,
      ...(input.groupId ? { groupId: input.groupId } : {}),
      ...(input.groupWid ? { groupWid: input.groupWid } : {}),
      ...(input.managementMode ? { managementMode: input.managementMode } : {}),
      context: toolAssistantContext,
      ...(translate ? { translate } : {}),
      ephemeralStore: input.runtime.ephemeralStore
    };
    const model = input.model ?? await createAssistantModelFromSettings(assistantConfig, input.runtime.config, { scopeId: input.scopeId });
    const run = await runAssistant({
      question: input.query,
      context: modelContext,
      config: assistantConfig,
      tools,
      model,
      maxSteps: 4,
      ...(signal ? { signal } : {}),
      cancelledText: localizedHelpText(translate, 'official.nl-assistant.cancelled'),
      executeTool: async (call) => {
        const executed = await executeAssistantToolCall({
          call,
          config: assistantConfig,
          plane: input.plane,
          invocation: input.invocation,
          chatSurface: input.chatSurface,
          threadRole: assistantThreadRole(input.invocation),
          message: input.message,
          actor: input.actor,
          scopeId: input.scopeId,
          ...(input.groupId ? { groupId: input.groupId } : {}),
          ...(input.groupWid ? { groupWid: input.groupWid } : {}),
          ...(input.managementMode ? { managementMode: input.managementMode } : {}),
          toolContext,
          runtime: {
            ephemeralStore: input.runtime.ephemeralStore,
            toolRegistry
          },
          ...(signal ? { signal } : {})
        });
        toolPluginActions.push(...executed.pluginActions);
        return executed.result;
      }
    });
    const selection = helpSelectionFromRun(input.snapshot, run);
    const auditActions = [
      ...(quota.kind === 'allowed' ? assistantAuditRecordsToPluginActions(quota.auditRecords) : []),
      assistantAuditRecordToPluginAction(assistantInteractionAuditRecord({
        invocation: input.invocation,
        chatSurface: input.chatSurface,
        threadRole: assistantThreadRole(input.invocation),
        decisionKind: selection ? 'help-selection' : 'help-unresolved',
        question: input.query,
        config: assistantConfig,
        proposedCommandCount: 0,
        modelUsage: model.usageSummary?.()
      })),
      ...toolPluginActions
    ];
    if (!selection) {
      return deterministicHelpFallback(input, 'ai-unresolved', auditActions);
    }
    return {
      kind: 'selection',
      selection: selection.selection,
      explanation: selectionSummary(selection),
      usedAi: true,
      source: 'ai',
      pluginActions: auditActions
    };
  } catch (error) {
    if (isAssistantCancellation(error)) {
      return deterministicHelpFallback(input, 'ai-unresolved', [helpFallbackAuditAction('cancelled')]);
    }
    logger.warn({
      error,
      pluginId,
      scopeId: input.scopeId,
      messageId: input.message.id
    }, 'Assistant help selection failed; using deterministic matches');
    return deterministicHelpFallback(input, 'provider-failure', [
      helpFallbackAuditAction('provider-failure'),
      assistantAuditRecordToPluginAction(assistantFailureAuditRecord({
        invocation: input.invocation,
        chatSurface: input.chatSurface,
        threadRole: assistantThreadRole(input.invocation),
        question: input.query,
        config: assistantConfig,
        error,
        modelUsage: assistantErrorModelUsage(error)
      }))
    ]);
  } finally {
    if (runHandle) {
      input.runtime.runRegistry?.finish(runHandle.id);
    }
  }
}

export async function askAssistant(input: AssistantConversationInput): Promise<AssistantConversationResult> {
  // Someone asked: what the assistant asks of WhatsApp is interactive (pace gate tiers).
  return runWithPaceTier('interactive', () => askAssistantNow(input));
}

async function askAssistantNow(input: AssistantConversationInput): Promise<AssistantConversationResult> {
  if (isDelegatedCommandRunning()) return { text: '', reply: false, pluginActions: [] };
  // Whoever asks the assistant may be answered privately without counting as a first contact.
  await markPrivateMessageRequester(input.actor.identityAddress?.deliveryChatId);
  if (input.helpSnapshot && isAssistantHelpQuery(input.question)) {
    return askAssistantFromHelpCatalog(input);
  }
  const runHandle = input.runtime.runRegistry?.start({
    runtimeBindingId: input.runtime.config.RUNTIME_BINDING_ID,
    chatId: input.message.chatId,
    actorIdentityId: requireAssistantActorIdentityId(input.actor),
    scopeId: input.scopeId,
    ...(input.groupId ? { groupId: input.groupId } : {}),
    ...(input.groupWid ? { groupWid: input.groupWid } : {}),
    source: assistantRequestSource(input),
    question: input.question,
    startedAt: input.now ?? input.message.timestamp
  });
  const signal = input.signal ?? runHandle?.signal;
  try {
    return await askAssistantWithSignal(input, signal);
  } catch (error) {
    if (isAssistantCancellation(error)) {
      return assistantCancellationResult(input);
    }
    return assistantFailureResult(input, error);
  } finally {
    if (runHandle) {
      input.runtime.runRegistry?.finish(runHandle.id);
    }
  }
}

async function askAssistantFromHelpCatalog(
  input: AssistantConversationInput
): Promise<AssistantConversationResult> {
  const translate = await resolveAssistantTranslate(input);
  if (!input.helpSnapshot) {
    return {
      text: localizedHelpNoMatch(translate),
      reply: true,
      pluginActions: []
    };
  }

  const { question, helpSnapshot, ...conversation } = input;
  const result = await askAssistantHelp({
    ...conversation,
    query: question,
    snapshot: helpSnapshot,
    ...(conversation.model || conversation.config.model.provider !== 'deterministic'
      ? {}
      : { model: createAssistantModel(conversation.config) })
  });
  if (result.kind !== 'selection' && result.reason === 'unauthorized') {
    const denied = await assistantAuthorizationDeniedResult(
      input,
      input.plane === 'platform_admin' ? 'ops.read' : 'assistant.allowed'
    );
    return {
      ...denied,
      pluginActions: [...denied.pluginActions, ...result.pluginActions]
    };
  }
  return {
    text: renderAssistantHelpResult(helpSnapshot, result, question, translate),
    reply: true,
    pluginActions: result.pluginActions
  };
}

async function askAssistantWithSignal(
  input: AssistantConversationInput,
  signal?: AbortSignal | undefined
): Promise<AssistantConversationResult> {
  throwIfAborted(signal);
  const effectiveProvider = input.model
    ? input.config.model.provider
    : await resolveAssistantModelProviderFromSettings(input.config);
  throwIfAborted(signal);
  const assistantConfig: AssistantConfig = {
    ...input.config,
    model: {
      ...input.config.model,
      provider: effectiveProvider
    }
  };
  const permissionAction = input.plane === 'platform_admin' ? 'ops.read' : 'assistant.allowed';
  const permission = input.plane === 'managed_group'
    ? await explainManagedAssistantAccess({
        actorIdentityId: requireStableIdentityAddress(input.actor).identityId,
        scopeId: input.scopeId,
        ...(input.groupId ? { groupId: input.groupId } : {}),
        ...(input.groupWid ? { groupWid: input.groupWid } : {}),
        config: input.config,
        ...(input.runtime.explainPermission
          ? { explainPermission: input.runtime.explainPermission }
          : {})
      })
    : await input.runtime.explainPermission?.({
        actorIdentityId: requireStableIdentityAddress(input.actor).identityId,
        action: permissionAction,
        scopeId: input.scopeId,
        ...(input.groupId ? { groupId: input.groupId } : {}),
        ...(input.groupWid ? { groupWid: input.groupWid } : {})
      }) ?? {
        allowed: false,
        reasons: [`Permission explanation is unavailable for ${permissionAction}.`]
      };
  throwIfAborted(signal);
  if (!permission.allowed) {
    return assistantAuthorizationDeniedResult(input, permissionAction);
  }
  const groupWid = input.groupWid ?? (input.plane === 'managed_group' ? input.message.chatId : undefined);
  const botCapabilities = input.plane === 'managed_group' && groupWid && input.runtime.botCapabilitiesFor
    ? await input.runtime.botCapabilitiesFor(groupWid).catch(() => undefined)
    : undefined;
  throwIfAborted(signal);
  const responseLocale = await resolveAssistantResponseLocale(input);
  throwIfAborted(signal);
  const translate = responseLocale && input.runtime.translateResolvedLocale
    ? input.runtime.translateResolvedLocale(responseLocale)
    : undefined;
  const quoteThread = input.invocation === 'quote' && input.message.replyTo && input.runtime.resolveQuoteThread
    ? await input.runtime.resolveQuoteThread({
        scopeId: input.scopeId,
        message: input.message,
        actor: input.actor,
        question: input.question
      })
    : undefined;
  throwIfAborted(signal);
  const quotedMessage = quoteThread ? undefined : await resolveQuotedMessage(input, assistantConfig);
  throwIfAborted(signal);
  const ambientConversation = await resolveAmbientConversation(input, assistantConfig);
  throwIfAborted(signal);
  const commandInventory = await discoverAssistantCommands({
    message: input.message,
    loadCommands: () => input.runtime.commandInventory?.() ?? [],
    plane: input.plane,
    actorIdentityId: requireStableIdentityAddress(input.actor).identityId,
    scopeId: input.scopeId,
    ...(input.groupId ? { groupId: input.groupId } : {}),
    ...(input.plane === 'managed_group' && groupWid ? { groupWid } : {}),
    ...(input.runtime.catalog ? { catalog: input.runtime.catalog } : {}),
    botCapabilities,
    ...(input.runtime.preflightCommand ? { preflight: (body: string) => input.runtime.preflightCommand!({
      body, message: input.message, actor: input.actor, scopeId: input.scopeId, signal
    }, { includePreview: false }) } : {}),
    ...(input.runtime.explainPermission ? { explainPermission: input.runtime.explainPermission } : {})
  });
  throwIfAborted(signal);
  const helpTools = input.helpSnapshot ? createAssistantHelpTools(input.helpSnapshot) : [];
  const toolRegistry = await discoverAssistantTools({
    principal: {
      actor: input.actor, scopeId: input.scopeId, groupId: input.groupId, groupWid,
      catalog: input.runtime.catalog, explainPermission: input.runtime.explainPermission
    },
    plugins: input.runtime.assistantTools ?? [],
    core: createCoreAssistantTools({
      helpTools,
      ...coreAssistantWebSearchOptions(assistantConfig),
      ...(input.runtime.selfActivity ? { selfActivity: input.runtime.selfActivity } : {}),
      ...(input.runtime.replyMedia ? { replyMedia: input.runtime.replyMedia } : {})
    }),
    allowCommandExecution: assistantConfig.allowCommandExecution,
    translate
  });
  throwIfAborted(signal);
  const tools = toolRegistry.list().map((tool) => tool.descriptor);
  const audience = assistantReplyAudience({
    chatId: input.message.chatId, context: input.message.context, plane: input.plane, chatSurface: input.chatSurface,
    groupWid: input.groupWid, actorIdentityId: requireAssistantActorIdentityId(input.actor)
  });
  const presentation = audience && await input.runtime.assistantPersonality?.replyPresentation(input.scopeId, input.botIdentityId, audience, input.question, quoteThread);
  const replyStyle = presentation?.replyStyle;
  const assistantContext = await buildAssistantContext({
    ...presentation,
    plane: input.plane,
    scopeId: input.scopeId,
    ...(input.groupId ? { groupId: input.groupId } : {}),
    ...(input.plane === 'managed_group' && groupWid ? { groupWid } : {}),
    ...(input.managementMode ? { managementMode: input.managementMode } : {}),
    actorWid: input.actor.wid,
    assistantConfig,
    permission,
    ...(input.runtime.catalog ? { catalog: input.runtime.catalog } : {}),
    botCapabilities,
    commandInventory,
    message: input.message,
    ...(quoteThread ? { conversation: quoteThread } : {}),
    ...(ambientConversation ? { ambientConversation } : {}),
    ...(quotedMessage ? { quotedMessage } : {}),
    ...(input.botIdentityId ? { botIdentityId: input.botIdentityId } : {}),
    mentionsBot: Boolean(input.mentionsBot),
    ...(input.isQuoteReplyToBot !== undefined ? { isQuoteReplyToBot: input.isQuoteReplyToBot } : {}),
    ...(responseLocale ? { responseLocale } : {}),
    tools,
    ...(input.plane === 'platform_admin' && input.runtime.assistantPlatformContext
      ? { platform: await input.runtime.assistantPlatformContext() }
      : {}),
    ...(translate ? { translatePluginMessage: (key) => translate(key) } : {}),
    summarizePluginConfig: summarizeOfficialPluginConfig
  });
  throwIfAborted(signal);
  const model = input.model ?? await createAssistantModelFromSettings(assistantConfig, input.runtime.config, { scopeId: input.scopeId });
  throwIfAborted(signal);
  const existingTasks = await input.runtime.flowEngine?.workflowRuns?.list({
    actorIdentityId: requireAssistantActorIdentityId(input.actor), chatId: input.message.chatId
  }) ?? [];
  const ownTasks = existingTasks.filter((run) => isOpenAssistantTask(run) && run.state.principal.scopeId === input.scopeId);
  const existingTask = (input.quotedAssistantTaskRunId
    ? ownTasks.find((run) => run.id === input.quotedAssistantTaskRunId) : undefined)
    ?? matchAssistantTask(ownTasks, input.message, quoteThread?.messages.map((message) => message.waMsgId))
    ?? (input.chatSurface === 'private' && !input.message.replyTo ? privateFollowUpTask(ownTasks) : undefined);
  const quota = existingTask && taskContinuation(existingTask).quotaReserved ? { kind: 'allowed' as const, auditRecords: [] } : await checkAssistantQuota({
    quotaKey: pluginId,
    config: assistantConfig,
    actorIdentityId: requireAssistantActorIdentityId(input.actor),
    scopeId: input.scopeId,
    invocation: input.invocation,
    chatSurface: input.chatSurface,
    threadRole: assistantThreadRole(input.invocation),
    plane: input.plane,
    ...(translate ? { translate } : {}),
    ...(input.quotaStore ? { store: input.quotaStore } : {}),
    now: input.now ?? input.message.timestamp
  });
  throwIfAborted(signal);
  if (quota.kind === 'blocked') {
    return {
      text: quota.text,
      reply: true,
      pluginActions: assistantAuditRecordsToPluginActions(quota.auditRecords)
    };
  }

  await input.runtime.rememberQuoteThreadMessage?.({
    scopeId: input.scopeId,
    message: input.message,
    role: 'user',
    actor: input.actor,
    text: input.question,
    source: assistantRequestSource(input),
    invocation: input.invocation,
    chatSurface: input.chatSurface,
    storeText: true
  });
  throwIfAborted(signal);

  const toolContext: AssistantToolContext = {
    appConfig: input.runtime.config,
    assistantConfig,
    plane: input.plane,
    invocation: input.invocation,
    chatSurface: input.chatSurface,
    threadRole: assistantThreadRole(input.invocation),
    ...(signal ? { signal } : {}),
    message: input.message,
    actor: input.actor,
    scopeId: input.scopeId,
    ...(input.groupId ? { groupId: input.groupId } : {}),
    ...(groupWid ? { groupWid } : {}),
    ...(input.managementMode ? { managementMode: input.managementMode } : {}),
    context: assistantContext,
    ...(translate ? { translate } : {}),
    ...(input.runtime.catalog ? { catalog: input.runtime.catalog } : {}),
    commandInventory: input.runtime.commandInventory,
    ...(botCapabilities ? { botCapabilities } : {}),
    ...(input.runtime.mediaStore ? { mediaStore: input.runtime.mediaStore } : {}),
    ...(input.runtime.flowEngine ? { flowEngine: input.runtime.flowEngine } : {}),
    ephemeralStore: input.runtime.ephemeralStore,
    ...(input.runtime.executeCommand ? { executeCommand: input.runtime.executeCommand } : {}),
    ...(input.runtime.preflightCommand ? { preflightCommand: input.runtime.preflightCommand } : {}),
    ...(input.runtime.explainPermission ? { explainPermission: input.runtime.explainPermission } : {}),
    ...(input.runtime.assistantPlatformContext ? { assistantPlatformContext: input.runtime.assistantPlatformContext } : {})
  };
  const toolPluginActions: PluginAction[] = [];
  const executeTaskTool = async (call: import('../../../platform/nlAssistant').AssistantToolCall, executionContext = toolContext, approvedWorkflow = false) => {
    const executed = await executeAssistantToolCall({
      call, approvedWorkflow, config: assistantConfig, plane: input.plane, invocation: input.invocation,
      chatSurface: input.chatSurface, threadRole: assistantThreadRole(input.invocation), message: input.message,
      actor: input.actor, scopeId: input.scopeId, groupId: input.groupId, groupWid, managementMode: input.managementMode,
      toolContext: executionContext,
      runtime: { ephemeralStore: input.runtime.ephemeralStore, toolRegistry, flowEngine: input.runtime.flowEngine }, signal
    });
    if (approvedWorkflow && executed.pluginActions.length) {
      const tool = toolRegistry.get(call.name)!;
      if (!input.runtime.executeAssistantToolPluginActions) throw new Error('Task plugin action executor is unavailable');
      await input.runtime.executeAssistantToolPluginActions({ tool, actorIdentityId: requireAssistantActorIdentityId(input.actor),
        scopeId: input.scopeId, groupId: input.groupId, groupWid, managementMode: input.managementMode,
        sourceMessage: input.message, actions: executed.pluginActions, signal });
    } else toolPluginActions.push(...executed.pluginActions);
    return executed.result;
  };
  const deferPreparation = (!existingTask || existingTask.status === 'awaiting_input'
    || (!existingTask.state.approvedDigest && ['preparing', 'awaiting_approval'].includes(existingTask.status)))
    && Boolean(input.runtime.flowEngine?.assistantContinuationQueue);
  let stopAcknowledgement: (() => Promise<void>) | undefined;
  const result = await runConfirmedAssistant({
    toolContext, registry: toolRegistry, run: existingTask,
    deferPreparation,
    executeApproved: (call, executionContext) => executeTaskTool(call, executionContext, true),
    question: input.question,
    context: assistantContext,
    config: assistantConfig,
    tools,
    model,
    ...(signal ? { signal } : {}),
    cancelledText: localizedHelpText(translate, 'official.nl-assistant.cancelled'),
    beforeFirstModelTurn: deferPreparation ? undefined : async () => {
      stopAcknowledgement = scheduleAcknowledgement(input, assistantConfig, translate, signal);
    },
    executeTool: async (call) => {
      const executed = await executeAssistantToolCall({
        call,
        config: assistantConfig,
        plane: input.plane,
        invocation: input.invocation,
        chatSurface: input.chatSurface,
        threadRole: assistantThreadRole(input.invocation),
        message: input.message,
        actor: input.actor,
        scopeId: input.scopeId,
        ...(input.groupId ? { groupId: input.groupId } : {}),
        ...(groupWid ? { groupWid } : {}),
        ...(input.managementMode ? { managementMode: input.managementMode } : {}),
        toolContext,
        runtime: {
          ephemeralStore: input.runtime.ephemeralStore,
          toolRegistry,
          ...(input.runtime.flowEngine ? { flowEngine: input.runtime.flowEngine } : {})
        },
        ...(signal ? { signal } : {})
      });
      toolPluginActions.push(...executed.pluginActions);
      return executed.result;
    }
  }).finally(async () => { await stopAcknowledgement?.(); });
  const responseText = assistantRunResponseText(result, translate);
  const reply = audience && assistantConfig.enabled && responseText === result.text
    ? await personalizeReply({ store: input.runtime.assistantPersonality, botIdentityId: input.botIdentityId,
      scopeId: input.scopeId, audience, question: input.question, locale: responseLocale?.locale,
      humour: presentation?.learnedPersonality?.humour, signal, result, config: assistantConfig, model })
    : { text: responseText };
  const visual = result.kind === 'final' && reply.text.trim() && responseText === result.text
    ? await renderAssistantReplyChart(result.chart, replyStyle, input.question, responseLocale?.locale) : undefined;
  throwIfAborted(signal);
  const delivery = result.kind === 'final' && result.delivery && reply.text.trim()
    ? await replyDeliveryActions(input, result.delivery) : undefined;
  throwIfAborted(signal);
  const failedDelivery = delivery && !delivery.length ? localizedHelpText(translate, 'official.nl-assistant.delivery.failed') : '';
  return {
    text: assistantClarifyReplyText(failedDelivery ? `${reply.text}\n\n${failedDelivery}` : reply.text, result),
    ...(visual ? { visual } : {}),
    ...(delivery?.length ? { deliveryActions: delivery } : {}),
    ...('ticket' in reply ? { personalityTicket: reply.ticket } : {}),
    reply: assistantResultShouldReply(result),
    pluginActions: [
      ...(quota.kind === 'allowed' ? assistantAuditRecordsToPluginActions(quota.auditRecords) : []),
      assistantAuditRecordToPluginAction(assistantInteractionAuditRecord({
        invocation: input.invocation,
        chatSurface: input.chatSurface,
        threadRole: assistantThreadRole(input.invocation),
        decisionKind: result.kind,
        question: input.question,
        config: assistantConfig,
        proposedCommandCount: result.history.reduce((count, entry) =>
          count + (entry.turn.kind === 'tool_calls' ? entry.turn.calls.length : 0), 0),
        modelUsage: model.usageSummary?.()
      })),
      ...toolPluginActions
    ]
  };
}

/** The actions of the reply's native message; none when it cannot be built here (the reply then says so). */
async function replyDeliveryActions(input: AssistantConversationInput, delivery: AssistantReplyDelivery): Promise<PluginAction[]> {
  try {
    return await assistantReplyDeliveryActions({
      delivery, chatId: input.message.chatId, answeredMessageId: input.message.id,
      quotedMessageId: input.message.replyTo?.messageId, source: input.runtime.replyMedia,
      idempotencyKey: `assistant:delivery:${input.message.id}`
    });
  } catch {
    return [];
  }
}


function assistantRunResponseText(result: AssistantRunResult, translate: TranslateFn | undefined): string {
  if (helpRunHasNoVisibleMatch(result)) {
    return localizedHelpNoMatch(translate);
  }
  return result.text;
}

function renderAssistantHelpResult(
  snapshot: AssistantHelpSnapshot,
  result: AssistantHelpConversationResult,
  query: string,
  translate: TranslateFn | undefined
): string {
  if (result.kind === 'root') {
    return localizedHelpNoMatch(translate);
  }
  if (result.kind === 'matches') {
    if (result.matches.length === 0) {
      return localizedHelpNoMatch(translate);
    }
    return [
      localizedHelpText(translate, 'core.help.matchesTitle', { query }),
      ...result.matches.map((match, index) =>
        `${index + 1}. ${match.title} — ${match.summary}${match.usage ? `\n   ${match.usage}` : ''}`
      )
    ].join('\n');
  }

  const resolved = resolveAssistantHelpSelection(snapshot, result.selection);
  const details = resolved ? assistantHelpGetOutput(snapshot, result.selection) : { found: false as const };
  if (!resolved || !details.found) {
    return localizedHelpNoMatch(translate);
  }
  const labels = [
    details.dangerous ? localizedHelpText(translate, 'core.help.dangerousLabel') : undefined,
    details.requiresConfirmation ? localizedHelpText(translate, 'core.help.confirmationLabel') : undefined
  ].filter((value): value is string => Boolean(value));
  const lines = [
    `${details.title}${labels.length > 0 ? ` [${labels.join(' · ')}]` : ''} — ${details.summary}`
  ];
  const explanation = sanitizeAssistantHelpExplanation(snapshot, result.selection, result.explanation);
  if (explanation && explanation !== details.summary && !lines[0]!.includes(explanation)) {
    lines.unshift(explanation);
  }
  if (details.usage) {
    lines.push(`${localizedHelpText(translate, 'core.help.usageLabel')}: ${details.usage}`);
  }
  lines.push(...(details.guide ?? []).map((entry) => `• ${entry}`));
  appendLocalizedHelpSection(lines, localizedHelpText(translate, 'core.help.instructionsLabel'), details.instructions);
  appendLocalizedHelpSection(lines, localizedHelpText(translate, 'core.help.examplesLabel'), details.examples);
  if (details.children.length > 0) {
    lines.push(localizedHelpText(translate, 'core.help.indexIntro'));
    lines.push(...details.children.map((child, index) =>
      `${index + 1}. ${child.title} — ${child.summary}${child.usage ? `\n   ${child.usage}` : ''}`
    ));
  }
  return lines.join('\n');
}

function appendLocalizedHelpSection(
  lines: string[],
  title: string | undefined,
  entries: readonly string[]
): void {
  const uniqueEntries = [...new Set(entries.map((entry) => entry.trim()).filter(Boolean))];
  if (uniqueEntries.length === 0) {
    return;
  }
  if (title) {
    lines.push(`${title}:`);
  }
  lines.push(...uniqueEntries.map((entry) => `• ${entry}`));
}

function localizedHelpNoMatch(translate: TranslateFn | undefined): string {
  return localizedHelpText(translate, 'official.nl-assistant.help.noMatch');
}

function localizedHelpText(
  translate: TranslateFn | undefined,
  key: string,
  params: MessageParams = {}
): string {
  const translated = translate?.(key, params)?.trim();
  if (translated && translated !== key) {
    return translated;
  }
  const catalogKey = key.startsWith('core.') ? key.slice('core.'.length) : key;
  const template = assistantMessages[key] ?? CORE_EN_MESSAGES[catalogKey];
  if (!template) {
    throw new Error(`Missing localized assistant help message: ${key}`);
  }
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name: string) => {
    if (!(name in params)) {
      return match;
    }
    const value = params[name];
    return value instanceof Date ? value.toISOString() : value === null || value === undefined ? '' : String(value);
  });
}

function helpRunHasNoVisibleMatch(result: AssistantRunResult): boolean {
  for (const entry of result.history) {
    for (const toolResult of entry.results) {
      if (
        (toolResult.name === ASSISTANT_HELP_SEARCH_TOOL || toolResult.name === ASSISTANT_HELP_GET_TOOL) &&
        toolResult.status !== 'ok'
      ) {
        return true;
      }
      if (toolResult.name === ASSISTANT_HELP_SEARCH_TOOL && toolResult.status === 'ok' && isRecord(toolResult.content)) {
        if (Array.isArray(toolResult.content.matches) && toolResult.content.matches.length === 0) {
          return true;
        }
      }
      if (toolResult.name === ASSISTANT_HELP_GET_TOOL && toolResult.status === 'ok' && isRecord(toolResult.content)) {
        if (toolResult.content.found === false) {
          return true;
        }
      }
    }
  }
  return false;
}

function deterministicHelpFallback(
  input: AssistantHelpConversationInput,
  reason: AssistantHelpFallbackReason,
  pluginActions: PluginAction[] = []
): AssistantHelpConversationResult {
  const matches = rankAssistantHelpMatches(input.snapshot, input.query, 5);
  return matches.length > 0
    ? { kind: 'matches', matches, usedAi: false, reason, pluginActions }
    : { kind: 'root', usedAi: false, reason: reason === 'no-match' ? reason : 'no-match', pluginActions };
}

function helpSelectionFromRun(
  snapshot: AssistantHelpSnapshot,
  run: AssistantRunResult
): ResolvedAssistantHelpSelection | undefined {
  for (const entry of [...run.history].reverse()) {
    for (const result of [...entry.results].reverse()) {
      if (result.name !== ASSISTANT_HELP_GET_TOOL || result.status !== 'ok' || !isRecord(result.content)) {
        continue;
      }
      if (result.content.found !== true || !isRecord(result.content.selection)) {
        continue;
      }
      const parsed = assistantHelpReferenceSchema.safeParse(result.content.selection);
      if (!parsed.success) {
        continue;
      }
      const selection = resolveAssistantHelpSelection(snapshot, parsed.data);
      if (selection) {
        return selection;
      }
    }
  }
  return undefined;
}

function selectionSummary(selection: ResolvedAssistantHelpSelection): string {
  return selection.leaf?.description ?? selection.topic?.summary ?? selection.feature.summary;
}

function helpFallbackAuditAction(reason: string): PluginAction {
  return {
    type: 'audit.record',
    action: 'assistant.help.fallback',
    metadataJson: { reason }
  };
}

function assistantResultShouldReply(result: AssistantRunResult): boolean {
  return result.text.trim().length > 0
    && result.kind !== 'continuing'
    && result.kind !== 'pending_approval'
    && result.kind !== 'tool_response_dispatched';
}

/**
 * The message the requester replied to. The bot's own messages are always
 * included; another member's message only where the scope already shares
 * recent group messages with the assistant, or in the requester's private chat.
 */
async function resolveQuotedMessage(
  input: AssistantConversationInput,
  config: AssistantConfig
): Promise<AssistantQuotedMessageContext | undefined> {
  if (!input.message.replyTo || !input.runtime.selfActivity) {
    return undefined;
  }
  const memberMessageAllowed = input.chatSurface === 'private' || config.ambientContext.enabled;
  try {
    const quoted = await input.runtime.selfActivity.quotedMessage({
      message: input.message,
      quotesBot: Boolean(input.isQuoteReplyToBot),
      now: input.now ?? input.message.timestamp,
      includeMemberText: memberMessageAllowed
    });
    if (!quoted) {
      return undefined;
    }
    return quoted.fromMe || memberMessageAllowed ? quoted : undefined;
  } catch (error) {
    logger.warn({
      error,
      pluginId,
      scopeId: input.scopeId,
      messageId: input.message.id
    }, 'Assistant quoted message resolution failed');
    return undefined;
  }
}

/** Whether a run reads its chat's latest messages without the group setting: the requester's private chat with the bot. */
export function assistantPrivateChatContext(chatSurface: string | undefined): boolean {
  return chatSurface === 'private';
}

async function resolveAmbientConversation(
  input: AssistantConversationInput,
  config: AssistantConfig
): Promise<AssistantAmbientConversationContext | undefined> {
  // A group shares its latest messages where the scope turned that on. A private chat is the requester's own chat with
  // the bot, so its latest messages (photos included) are always offered, as a quoted member message already is there.
  const sharedGroup = input.plane === 'managed_group' && input.chatSurface === 'group' && config.ambientContext.enabled;
  if (
    !(sharedGroup || assistantPrivateChatContext(input.chatSurface)) ||
    config.ambientContext.maxMessages <= 0 ||
    !input.runtime.resolveAmbientConversation
  ) {
    return undefined;
  }
  try {
    return await input.runtime.resolveAmbientConversation({
      scopeId: input.scopeId,
      message: input.message,
      maxMessages: config.ambientContext.maxMessages,
      maxMessageCharacters: config.ambientContext.maxMessageCharacters,
      now: input.now ?? input.message.timestamp
    });
  } catch (error) {
    logger.warn({
      error,
      pluginId,
      scopeId: input.scopeId,
      messageId: input.message.id
    }, 'Assistant ambient context resolution failed');
    return undefined;
  }
}

function requireAssistantActorIdentityId(actor: MessageActor): string {
  const identityId = actor.identityAddress?.identityId?.trim();
  if (!identityId) {
    throw new Error(`Authoritative identity is unavailable for assistant actor ${actor.wid}.`);
  }
  return identityId;
}

function assistantThreadRole(invocation: AssistantInvocationKind): AssistantThreadRole {
  return invocation === 'quote' ? 'continuation' : 'starter';
}

function assistantRequestSource(input: AssistantConversationInput): string {
  return input.chatSurface + ':' + input.invocation;
}

async function resolveAssistantResponseLocale(
  input: AssistantConversationInput
): Promise<ResolvedLocale | undefined> {
  const scoped = await input.runtime.resolveScopeLocale?.(input.scopeId).catch(() => undefined);
  if (scoped) return scoped;
  return input.runtime.resolveLocale?.({
    message: input.message,
    actor: input.actor,
    scopeId: input.scopeId
  }).catch(() => undefined);
}

async function sendAcknowledgement(
  input: AssistantConversationInput,
  config: AssistantConfig,
  translate: TranslateFn | undefined,
  signal?: AbortSignal | undefined
): Promise<void> {
  if (!config.acknowledgement.enabled || !input.runtime.sendStatusText) {
    return;
  }
  if (signal?.aborted) return;
  const rendered = await renderAssistantAcknowledgement(config, translate, input);
  const text = rendered.text;
  if (!text) {
    if (rendered.invalidReason === 'invalid-template') {
      logger.warn({
        pluginId,
        scopeId: input.scopeId,
        field: 'acknowledgement.text',
        reason: rendered.invalidReason
      }, 'Assistant acknowledgement template produced no message');
    }
    return;
  }
  try {
    throwIfAborted(signal);
    await input.runtime.sendStatusText({
      chatId: input.message.chatId,
      text,
      idempotencyKey: `assistant:ack:${input.scopeId}:${input.message.id}`,
      ...rendered.mentions,
      ...(input.message.context === 'group' ? {
        quotePolicy: requiredQuotePolicy(input.message.id, input.message.chatId, 'assistant-acknowledgement')
      } : {}),
      quotedMessageId: input.message.id
    });
  } catch (error) {
    if (isAssistantCancellation(error)) {
      throw error;
    }
    logger.warn({
      error,
      pluginId,
      scopeId: input.scopeId,
      messageId: input.message.id
    }, 'Assistant acknowledgement send failed');
  }
}

export function renderAssistantAcknowledgement(
  config: AssistantConfig,
  translate: TranslateFn | undefined,
  input: AssistantStatusTemplateInput
): Promise<{ text: string; mentions?: TemplateMessageMentions | undefined; invalidReason?: 'invalid-template' | 'rendered-empty' | undefined }> {
  return configuredOrLocalizedTemplateText(
    selectAcknowledgementText(config, input.scopeId, input.message.id),
    translate,
    'official.nl-assistant.acknowledged',
    localizedHelpText(undefined, 'official.nl-assistant.acknowledged'),
    input
  );
}

function scheduleAcknowledgement(
  input: AssistantConversationInput,
  config: AssistantConfig,
  translate: TranslateFn | undefined,
  signal?: AbortSignal
): () => Promise<void> {
  if (!config.acknowledgement.enabled) return async () => undefined;
  let pending: Promise<void> | undefined;
  const timer = setTimeout(() => {
    pending = sendAcknowledgement(input, config, translate, signal);
  }, config.acknowledgement.delaySeconds * 1000);
  return async () => { clearTimeout(timer); await pending; };
}

async function assistantCancellationResult(input: AssistantConversationInput): Promise<AssistantConversationResult> {
  const translate = await resolveAssistantTranslate(input);
  return {
    text: configuredOrLocalizedText(
      '',
      translate,
      'official.nl-assistant.cancelled',
      localizedHelpText(undefined, 'official.nl-assistant.cancelled')
    ),
    reply: true,
    pluginActions: []
  };
}

async function assistantAuthorizationDeniedResult(
  input: AssistantConversationInput,
  permissionAction: string
): Promise<AssistantConversationResult> {
  const translate = await resolveAssistantTranslate(input);
  return {
    text: localizedHelpText(translate, 'official.nl-assistant.permissionDenied'),
    reply: true,
    pluginActions: [{
      type: 'audit.record',
      action: 'assistant.authorization.denied',
      metadataJson: { permissionAction }
    }]
  };
}

async function assistantFailureResult(
  input: AssistantConversationInput,
  error: unknown
): Promise<AssistantConversationResult> {
  logger.error({
    error: assistantErrorDetails(error),
    pluginId,
    scopeId: input.scopeId,
    invocation: input.invocation,
    chatSurface: input.chatSurface,
    messageId: input.message.id
  }, 'Assistant request failed');
  const translate = await resolveAssistantTranslate(input);
  const rendered = await configuredOrLocalizedTemplateText(
    input.config.failure.text,
    translate,
    'official.nl-assistant.failed',
    localizedHelpText(undefined, 'official.nl-assistant.failed'),
    input
  );
  const text = rendered.text || configuredOrLocalizedText(
    '',
    translate,
    'official.nl-assistant.templateConfigurationError',
    localizedHelpText(undefined, 'official.nl-assistant.templateConfigurationError')
  );
  return {
    text,
    messageMentions: rendered.mentions,
    reply: true,
    pluginActions: [
      assistantAuditRecordToPluginAction(assistantFailureAuditRecord({
        invocation: input.invocation,
        chatSurface: input.chatSurface,
        threadRole: assistantThreadRole(input.invocation),
        question: input.question,
        config: input.config,
        error,
        modelUsage: assistantErrorModelUsage(error)
      })),
      ...(rendered.invalidReason ? [{
        type: 'audit.record' as const,
        action: 'assistant.message-template.invalid',
        metadataJson: {
          field: 'failure.text',
          reason: rendered.invalidReason
        }
      }] : [])
    ]
  };
}

async function resolveAssistantTranslate(input: AssistantConversationInput): Promise<TranslateFn | undefined> {
  const locale = await resolveAssistantResponseLocale(input);
  return locale && input.runtime.translateResolvedLocale
    ? input.runtime.translateResolvedLocale(locale)
    : undefined;
}

function configuredOrLocalizedText(
  configured: string,
  translate: TranslateFn | undefined,
  key: string,
  fallback: string
): string {
  const custom = configured.trim();
  return custom || translate?.(key, {})?.trim() || fallback;
}

async function configuredOrLocalizedTemplateText(
  configured: string,
  translate: TranslateFn | undefined,
  key: string,
  fallback: string,
  input: AssistantStatusTemplateInput
): Promise<{ text: string; mentions?: TemplateMessageMentions | undefined; invalidReason?: 'invalid-template' | 'rendered-empty' | undefined }> {
  const source = configured.trim() || translate?.(key, {})?.trim() || fallback;
  try {
    const fragment = renderValueTemplate(source, ASSISTANT_MESSAGE_TEMPLATE_DEFINITION, { displayValues: {
      senderDisplayName: input.message.senderDisplayName?.trim()
        || input.actor.identityAddress.displayName?.trim()
        || undefined,
      isGroup: input.chatSurface === 'group' ? 'true' : undefined,
      isPrivate: input.chatSurface === 'private' ? 'true' : undefined,
      isMention: input.invocation === 'mention' ? 'true' : undefined,
      isDirect: input.invocation === 'direct' ? 'true' : undefined,
      isQuote: input.invocation === 'quote' ? 'true' : undefined
    }, conditionValues: {
      isGroup: input.chatSurface === 'group', isPrivate: input.chatSurface === 'private',
      isMention: input.invocation === 'mention', isDirect: input.invocation === 'direct', isQuote: input.invocation === 'quote'
    } });
    const sender = input.actor.identityAddress;
    const resolved = combineResolvedTemplate(await resolvePluginTemplateMentions(fragment, {
      scopeId: input.scopeId, chatId: input.message.chatId,
      context: { ...input.runtime.templateMentions,
        resolveStableIdentityById: async id => {
          if (id === sender.identityId) return sender;
          const resolve = input.runtime.templateMentions?.resolveStableIdentityById;
          if (!resolve) throw new Error('Mention identity is unavailable');
          return resolve(id);
        }
      }, targets: { sender: [{ identityId: sender.identityId }] }
    }));
    const { text: body, ...mentions } = resolved;
    const text = body.trim();
    return text ? { text, mentions } : { text: '', invalidReason: 'rendered-empty' };
  } catch {
    return { text: '', invalidReason: 'invalid-template' };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}
