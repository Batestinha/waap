import type { FlowEngine } from '../../../adminBot/flows/flowEngine';
import type { CommandRouter } from '../../../adminBot/router/commandRouter';
import type { MessageActor } from '../../../platform/identity/messageActor';
import {
  assistantInteractionAuditRecord,
  buildAssistantContext,
  checkAssistantQuota,
  commandInventoryForAssistant,
  createAssistantModelFromSettings,
  runAssistant,
  type AssistantConfig,
  type AssistantInteractionSource,
  type AssistantModel,
  type AssistantPlane,
  type AssistantPlatformContext,
  type AssistantQuotaStore
} from '../../../platform/nlAssistant';
import type { AppConfig } from '../../../platform/config/runtimeConfig';
import type { PluginAction } from '../../../platform/pluginRuntime/runtime/pluginActionTypes';
import type { PluginCommandExecutionInput, PluginCommandExecutionResult } from '../../../platform/pluginRuntime/runtime/pluginCommandExecution';
import type { PluginEphemeralStore } from '../../../platform/pluginRuntime/runtime/pluginEphemeralStore';
import type { PluginRuntimeCatalog, PluginPermissionExplanation } from '../../../platform/pluginRuntime/runtime/pluginRuntimeContext';
import type { GroupCapabilities, NormalizedMessage } from '../../../platform/transport/transportTypes';
import { assistantAuditRecordToPluginAction, assistantAuditRecordsToPluginActions } from './auditAdapter';
import { summarizeOfficialPluginConfig } from './contextSummaries';
import { resolveAssistantExecution } from './execution';

const pluginId = 'official.nl-assistant';

export interface AssistantConversationRuntime {
  config: AppConfig;
  ephemeralStore: PluginEphemeralStore;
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
}

export interface AssistantConversationResult {
  text: string;
  pluginActions: PluginAction[];
}

export async function askAssistant(input: AssistantConversationInput): Promise<AssistantConversationResult> {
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
  const assistantContext = await buildAssistantContext({
    plane: input.plane,
    scopeId: input.scopeId,
    ...(input.groupId ? { groupId: input.groupId } : {}),
    ...(input.plane === 'managed_group' && groupWid ? { groupWid } : {}),
    ...(input.managementMode ? { managementMode: input.managementMode } : {}),
    actorWid: input.actor.wid,
    assistantConfig: input.config,
    permission,
    ...(input.runtime.catalog ? { catalog: input.runtime.catalog } : {}),
    botCapabilities,
    commandInventory,
    ...(input.plane === 'platform_admin' && input.runtime.assistantPlatformContext
      ? { platform: await input.runtime.assistantPlatformContext() }
      : {}),
    summarizePluginConfig: summarizeOfficialPluginConfig
  });
  const model = input.model ?? await createAssistantModelFromSettings(input.config, input.runtime.config);
  const quota = await checkAssistantQuota({
    quotaKey: pluginId,
    config: input.config,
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

  const result = await runAssistant({
    question: input.question,
    context: assistantContext,
    config: input.config,
    model
  });
  const execution = await resolveAssistantExecution({
    decision: result.decision,
    renderedText: result.text,
    config: input.config,
    plane: input.plane,
    source: input.source,
    message: input.message,
    actor: input.actor,
    scopeId: input.scopeId,
    ...(input.groupId ? { groupId: input.groupId } : {}),
    ...(input.groupWid ? { groupWid: input.groupWid } : {}),
    ...(input.managementMode ? { managementMode: input.managementMode } : {}),
    runtime: {
      ephemeralStore: input.runtime.ephemeralStore,
      ...(input.runtime.flowEngine ? { flowEngine: input.runtime.flowEngine } : {}),
      ...(input.runtime.executeCommand ? { executeCommand: input.runtime.executeCommand } : {})
    }
  });
  return {
    text: execution.text,
    pluginActions: [
      ...(quota.kind === 'allowed' ? assistantAuditRecordsToPluginActions(quota.auditRecords) : []),
      assistantAuditRecordToPluginAction(assistantInteractionAuditRecord({
        source: input.source,
        decisionKind: result.decision.kind,
        question: input.question,
        config: input.config,
        proposedCommandCount: result.decision.kind === 'proposal' ? result.decision.proposedCommands.length : 0
      })),
      ...execution.pluginActions
    ]
  };
}
