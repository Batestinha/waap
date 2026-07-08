import type { FlowEngine } from '../../../adminBot/flows/flowEngine';
import type { CommandRouter } from '../../../adminBot/router/commandRouter';
import type { MessageActor } from '../../../platform/identity/messageActor';
import {
  assistantInteractionAuditRecord,
  buildAssistantContext,
  checkAssistantQuota,
  commandInventoryForAssistant,
  createCoreAssistantTools,
  createAssistantModelFromSettings,
  resolveAssistantModelProviderFromSettings,
  runAssistant,
  StaticAssistantToolRegistry,
  type AssistantConfig,
  type AssistantInteractionSource,
  type AssistantModel,
  type AssistantPlane,
  type AssistantPlatformContext,
  type AssistantConversationContext,
  type AssistantQuotaStore,
  type AssistantTool,
  type AssistantToolContext
} from '../../../platform/nlAssistant';
import type { AppConfig } from '../../../platform/config/runtimeConfig';
import type { PluginAction } from '../../../platform/pluginRuntime/runtime/pluginActionTypes';
import type { PluginCommandExecutionInput, PluginCommandExecutionResult } from '../../../platform/pluginRuntime/runtime/pluginCommandExecution';
import type { PluginEphemeralStore } from '../../../platform/pluginRuntime/runtime/pluginEphemeralStore';
import type { PluginMediaStore } from '../../../platform/pluginRuntime/runtime/pluginMediaStore';
import type { PluginRuntimeCatalog, PluginPermissionExplanation } from '../../../platform/pluginRuntime/runtime/pluginRuntimeContext';
import type { GroupCapabilities, NormalizedMessage } from '../../../platform/transport/transportTypes';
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
  resolveQuoteThread?: ((input: {
    scopeId: string;
    message: NormalizedMessage;
    actor: MessageActor;
    question: string;
  }) => Promise<AssistantConversationContext | undefined>) | undefined;
  rememberQuoteThreadMessage?: ((input: {
    scopeId: string;
    message: NormalizedMessage;
    role: 'user' | 'assistant';
    actor?: MessageActor | undefined;
    text?: string | undefined;
    source: string;
    storeText?: boolean | undefined;
  }) => Promise<void>) | undefined;
  resolveLocale?: ((input: LocaleResolutionContext) => Promise<ResolvedLocale>) | undefined;
  translateResolvedLocale?: ((locale: ResolvedLocale) => TranslateFn) | undefined;
}

export interface AssistantConversationInput {
  message: NormalizedMessage;
  actor: MessageActor;
  scopeId: string;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
  plane: AssistantPlane;
  source: AssistantInteractionSource;
  question: string;
  config: AssistantConfig;
  runtime: AssistantConversationRuntime;
  model?: AssistantModel | undefined;
  quotaStore?: AssistantQuotaStore | undefined;
  now?: Date | undefined;
  botWid?: string | undefined;
  botWids?: string[] | undefined;
  isQuoteReplyToBot?: boolean | undefined;
}

export interface AssistantConversationResult {
  text: string;
  pluginActions: PluginAction[];
}

export async function askAssistant(input: AssistantConversationInput): Promise<AssistantConversationResult> {
  const effectiveProvider = input.model
    ? input.config.model.provider
    : await resolveAssistantModelProviderFromSettings(input.config, input.runtime.config);
  const assistantConfig: AssistantConfig = {
    ...input.config,
    model: {
      ...input.config.model,
      provider: effectiveProvider
    }
  };
  const permissionAction = input.plane === 'platform_admin' ? 'ops.read' : 'plugin.configure';
  const permission = await input.runtime.explainPermission?.({
    actorWid: input.actor.wid,
    action: permissionAction,
    scopeId: input.scopeId,
    ...(input.plane === 'managed_group' ? { pluginId } : {}),
    ...(input.groupId ? { groupId: input.groupId } : {})
  }) ?? {
    allowed: true,
    reasons: [`Command authorization succeeded for ${permissionAction}.`]
  };
  const groupWid = input.groupWid ?? (input.plane === 'managed_group' ? input.message.chatId : undefined);
  const botCapabilities = input.plane === 'managed_group' && groupWid && input.runtime.botCapabilitiesFor
    ? await input.runtime.botCapabilitiesFor(groupWid).catch(() => undefined)
    : undefined;
  const responseLocale = await resolveAssistantResponseLocale(input);
  const translate = responseLocale && input.runtime.translateResolvedLocale
    ? input.runtime.translateResolvedLocale(responseLocale)
    : undefined;
  const quoteThread = input.isQuoteReplyToBot && input.message.quotedMsgId && input.runtime.resolveQuoteThread
    ? await input.runtime.resolveQuoteThread({
        scopeId: input.scopeId,
        message: input.message,
        actor: input.actor,
        question: input.question
      })
    : undefined;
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
  const toolRegistry = new StaticAssistantToolRegistry([
    ...createCoreAssistantTools().filter((tool) =>
      assistantConfig.allowCommandExecution || tool.descriptor.name !== 'command.execute'
    ),
    ...(input.runtime.assistantTools ?? [])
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
  const model = input.model ?? await createAssistantModelFromSettings(assistantConfig, input.runtime.config);
  const quota = await checkAssistantQuota({
    quotaKey: pluginId,
    config: assistantConfig,
    actorWid: input.actor.wid,
    scopeId: input.scopeId,
    source: input.source,
    ...(input.quotaStore ? { store: input.quotaStore } : {}),
    now: input.now ?? input.message.timestamp
  });
  if (quota.kind === 'blocked') {
    return {
      text: quota.text,
      pluginActions: assistantAuditRecordsToPluginActions(quota.auditRecords)
    };
  }

  await input.runtime.rememberQuoteThreadMessage?.({
    scopeId: input.scopeId,
    message: input.message,
    role: 'user',
    actor: input.actor,
    text: input.question,
    source: input.source,
    storeText: assistantConfig.audit.storeQuestionText
  });

  const toolContext: AssistantToolContext = {
    appConfig: input.runtime.config,
    assistantConfig,
    plane: input.plane,
    source: input.source,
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
    executeTool: async (call) => {
      const executed = await executeAssistantToolCall({
        call,
        config: assistantConfig,
        plane: input.plane,
        source: input.source,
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
        }
      });
      toolPluginActions.push(...executed.pluginActions);
      return executed.result;
    }
  });
  return {
    text: result.text,
    pluginActions: [
      ...(quota.kind === 'allowed' ? assistantAuditRecordsToPluginActions(quota.auditRecords) : []),
      assistantAuditRecordToPluginAction(assistantInteractionAuditRecord({
        source: input.source,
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
