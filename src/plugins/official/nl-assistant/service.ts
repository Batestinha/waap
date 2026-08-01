import type { FlowEngine } from '../../../adminBot/flows/flowEngine';
import type { CommandRouter } from '../../../adminBot/router/commandRouter';
import type { MessageActor } from '../../../platform/identity/messageActor';
import {
  assistantFailureAuditRecord,
  assistantInteractionAuditRecord,
  buildAssistantContext,
  checkAssistantQuota,
  commandInventoryForAssistant,
  createCoreAssistantTools,
  createAssistantModelFromSettings,
  resolveAssistantModelProviderFromSettings,
  runAssistant,
  StaticAssistantToolRegistry,
  isAssistantCancellation,
  throwIfAborted,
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
  type AssistantTool,
  type AssistantToolContext,
  type AssistantThreadRole
} from '../../../platform/nlAssistant';
import type { AppConfig } from '../../../platform/config/runtimeConfig';
import { logger } from '../../../platform/logging/logger';
import type { PluginAction } from '../../../platform/pluginRuntime/runtime/pluginActionTypes';
import type { PluginCommandExecutionInput, PluginCommandExecutionResult } from '../../../platform/pluginRuntime/runtime/pluginCommandExecution';
import type { PluginEphemeralStore } from '../../../platform/pluginRuntime/runtime/pluginEphemeralStore';
import type { PluginMediaStore } from '../../../platform/pluginRuntime/runtime/pluginMediaStore';
import type { PluginRuntimeCatalog, PluginPermissionExplanation } from '../../../platform/pluginRuntime/runtime/pluginRuntimeContext';
import {
  requiredQuotePolicy,
  type GroupCapabilities,
  type NormalizedMessage,
  type QuotePolicy
} from '../../../platform/transport/transportTypes';
import type { LocaleResolutionContext, ResolvedLocale, TranslateFn } from '../../../platform/i18n';
import { assistantAuditRecordToPluginAction, assistantAuditRecordsToPluginActions } from './auditAdapter';
import { summarizeOfficialPluginConfig } from './contextSummaries';
import { executeAssistantToolCall } from './execution';

const pluginId = 'official.nl-assistant';

export interface AssistantConversationRuntime {
  config: AppConfig;
  ephemeralStore: PluginEphemeralStore;
  mediaStore?: PluginMediaStore | undefined;
  flowEngine?: FlowEngine | undefined;
  executeCommand?: ((input: PluginCommandExecutionInput) => Promise<PluginCommandExecutionResult>) | undefined;
  commandInventory?: (() => ReturnType<CommandRouter['listCommands']>) | undefined;
  catalog?: PluginRuntimeCatalog | undefined;
  botCapabilitiesFor?: ((groupWid: string) => Promise<GroupCapabilities | undefined>) | undefined;
  explainPermission?: ((input: {
    actorWid: string;
    action: string;
    scopeId: string;
    pluginId?: string | undefined;
    groupId?: string | undefined;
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
  translateResolvedLocale?: ((locale: ResolvedLocale) => TranslateFn) | undefined;
  sendStatusText?: ((input: {
    chatId: string;
    text: string;
    quotePolicy?: QuotePolicy | undefined;
    quotedMessageId?: string | undefined;
  }) => Promise<void>) | undefined;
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
  botWid?: string | undefined;
  botWids?: string[] | undefined;
  isQuoteReplyToBot?: boolean | undefined;
  signal?: AbortSignal | undefined;
}

export interface AssistantConversationResult {
  text: string;
  reply: boolean;
  pluginActions: PluginAction[];
}

export async function askAssistant(input: AssistantConversationInput): Promise<AssistantConversationResult> {
  const runHandle = input.runtime.runRegistry?.start({
    runtimeBindingId: input.runtime.config.RUNTIME_BINDING_ID,
    chatId: input.message.chatId,
    actorWids: actorWids(input.actor),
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

async function askAssistantWithSignal(
  input: AssistantConversationInput,
  signal?: AbortSignal | undefined
): Promise<AssistantConversationResult> {
  throwIfAborted(signal);
  const effectiveProvider = input.model
    ? input.config.model.provider
    : await resolveAssistantModelProviderFromSettings(input.config, input.runtime.config);
  throwIfAborted(signal);
  const assistantConfig: AssistantConfig = {
    ...input.config,
    model: {
      ...input.config.model,
      provider: effectiveProvider
    }
  };
  const permissionAction = input.plane === 'platform_admin' ? 'ops.read' : 'assistant.allowed';
  const permission = await input.runtime.explainPermission?.({
    actorWid: input.actor.wid,
    action: permissionAction,
    scopeId: input.scopeId,
    ...(input.plane === 'managed_group' ? { pluginId } : {}),
    ...(input.groupId ? { groupId: input.groupId } : {}),
    ...(input.groupWid ? { groupWid: input.groupWid } : {}),
    ...(input.plane === 'managed_group' ? { requiresCurrentManagedGroupMembership: true } : {}),
    ...(input.plane === 'managed_group' && input.config.access.allowScopeMemberMentions ? { allowCurrentManagedGroupMember: true } : {})
  }) ?? {
    allowed: true,
    reasons: [`Command authorization succeeded for ${permissionAction}.`]
  };
  throwIfAborted(signal);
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
  const ambientConversation = await resolveAmbientConversation(input, assistantConfig);
  throwIfAborted(signal);
  const commandInventory = await commandInventoryForAssistant({
    commands: input.runtime.commandInventory?.() ?? [],
    plane: input.plane,
    actorWid: input.actor.wid,
    scopeId: input.scopeId,
    ...(input.groupId ? { groupId: input.groupId } : {}),
    ...(input.plane === 'managed_group' && groupWid ? { groupWid } : {}),
    ...(input.runtime.catalog ? { catalog: input.runtime.catalog } : {}),
    botCapabilities,
    ...(input.runtime.explainPermission ? { explainPermission: input.runtime.explainPermission } : {})
  });
  throwIfAborted(signal);
  const pluginAssistantTools = await enabledAssistantTools(
    input.runtime.assistantTools ?? [],
    input.runtime.catalog,
    input.scopeId
  );
  throwIfAborted(signal);
  const toolRegistry = new StaticAssistantToolRegistry([
    ...createCoreAssistantTools().filter((tool) =>
      assistantConfig.allowCommandExecution || tool.descriptor.name !== 'command.execute'
    ),
    ...pluginAssistantTools
  ]);
  const tools = toolRegistry.list().map((tool) => tool.descriptor);
  const assistantContext = await buildAssistantContext({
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
    ...(input.botWid ? { botWid: input.botWid } : {}),
    ...(input.botWids ? { botWids: input.botWids } : {}),
    ...(input.isQuoteReplyToBot !== undefined ? { isQuoteReplyToBot: input.isQuoteReplyToBot } : {}),
    ...(responseLocale ? { responseLocale } : {}),
    tools,
    ...(input.plane === 'platform_admin' && input.runtime.assistantPlatformContext
      ? { platform: await input.runtime.assistantPlatformContext() }
      : {}),
    summarizePluginConfig: summarizeOfficialPluginConfig
  });
  throwIfAborted(signal);
  const model = input.model ?? await createAssistantModelFromSettings(assistantConfig, input.runtime.config);
  throwIfAborted(signal);
  const quota = await checkAssistantQuota({
    quotaKey: pluginId,
    config: assistantConfig,
    actorWid: input.actor.wid,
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
    ...(input.runtime.explainPermission ? { explainPermission: input.runtime.explainPermission } : {}),
    ...(input.runtime.assistantPlatformContext ? { assistantPlatformContext: input.runtime.assistantPlatformContext } : {})
  };
  const toolPluginActions: PluginAction[] = [];
  const result = await runAssistant({
    question: input.question,
    context: assistantContext,
    config: assistantConfig,
    tools,
    model,
    ...(signal ? { signal } : {}),
    cancelledText: translate?.('official.nl-assistant.cancelled', {}) ?? 'Assistant request cancelled.',
    beforeFirstModelTurn: () => sendAcknowledgement(input, assistantConfig, translate, signal),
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
  });
  return {
    text: result.text,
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
          count + (entry.turn.kind === 'tool_calls' ? entry.turn.calls.length : 0), 0)
      })),
      ...toolPluginActions
    ]
  };
}

async function enabledAssistantTools(
  tools: AssistantTool[],
  catalog: PluginRuntimeCatalog | undefined,
  scopeId: string
): Promise<AssistantTool[]> {
  const visibility = await Promise.all(tools.map(async (tool) => {
    if (!tool.descriptor.pluginId || !catalog) {
      return true;
    }
    try {
      return await catalog.enabledFor(tool.descriptor.pluginId, scopeId);
    } catch {
      return false;
    }
  }));
  return tools.filter((_tool, index) => visibility[index]);
}

function assistantResultShouldReply(result: AssistantRunResult): boolean {
  return result.kind !== 'pending_approval' && result.kind !== 'tool_response_dispatched';
}

async function resolveAmbientConversation(
  input: AssistantConversationInput,
  config: AssistantConfig
): Promise<AssistantAmbientConversationContext | undefined> {
  if (
    input.plane !== 'managed_group' ||
    input.chatSurface !== 'group' ||
    !config.ambientContext.enabled ||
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
      lookbackMinutes: config.ambientContext.lookbackMinutes,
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

function actorWids(actor: MessageActor): string[] {
  return [...new Set([actor.wid, ...actor.aliases].filter(Boolean))];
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
  if (!input.runtime.resolveLocale) {
    return undefined;
  }
  return input.runtime.resolveLocale({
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
  const text = configuredOrLocalizedText(
    config.acknowledgement.text,
    translate,
    'official.nl-assistant.acknowledged',
    'I received your request and started thinking.'
  );
  if (!text) {
    return;
  }
  try {
    throwIfAborted(signal);
    await input.runtime.sendStatusText({
      chatId: input.message.chatId,
      text,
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

async function assistantCancellationResult(input: AssistantConversationInput): Promise<AssistantConversationResult> {
  const translate = await resolveAssistantTranslate(input);
  return {
    text: configuredOrLocalizedText(
      '',
      translate,
      'official.nl-assistant.cancelled',
      'Assistant request cancelled.'
    ) || 'Assistant request cancelled.',
    reply: true,
    pluginActions: []
  };
}

async function assistantFailureResult(
  input: AssistantConversationInput,
  error: unknown
): Promise<AssistantConversationResult> {
  logger.error({
    error,
    pluginId,
    scopeId: input.scopeId,
    invocation: input.invocation,
    chatSurface: input.chatSurface,
    messageId: input.message.id
  }, 'Assistant request failed');
  const translate = await resolveAssistantTranslate(input);
  return {
    text: configuredOrLocalizedText(
      input.config.failure.text,
      translate,
      'official.nl-assistant.failed',
      'I could not complete that assistant request. Please try again later.'
    ) || 'I could not complete that assistant request. Please try again later.',
    reply: true,
    pluginActions: [
      assistantAuditRecordToPluginAction(assistantFailureAuditRecord({
        invocation: input.invocation,
        chatSurface: input.chatSurface,
        threadRole: assistantThreadRole(input.invocation),
        question: input.question,
        config: input.config,
        error
      }))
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
