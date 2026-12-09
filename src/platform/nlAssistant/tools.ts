import type { AssistantTool as PortableAssistantTool } from '../../../packages/plugin-sdk/src/assistant-tools';
export type { AssistantToolMutation, AssistantToolApprovalPolicy, AssistantToolDescriptor, AssistantToolRunResult, AssistantToolCall, AssistantToolResult } from '../../../packages/plugin-sdk/src/assistant-tools';
export { ASSISTANT_RESPONSE_DISPATCHED_FIELD, jsonSchemaForZodObject, emptyObjectSchema, emptyJsonSchema } from '../../../packages/plugin-sdk/src/assistant-tools';
import type { FlowEngine } from '../../adminBot/flows/flowEngine';
import type { CommandRouter } from '../../adminBot/router/commandRouter';
import { requireStableIdentityAddress, type MessageActor } from '../identity/messageActor';
import type { AppConfig } from '../config/runtimeConfig';
import type { TranslateFn } from '../i18n';
import type { PluginCommandExecutionInput, PluginCommandExecutionResult, PluginCommandPreflight } from '../pluginRuntime/runtime/pluginCommandExecution';
import type { PluginEphemeralStore } from '../pluginRuntime/runtime/pluginEphemeralStore';
import type { PluginMediaStore } from '../pluginRuntime/runtime/pluginMediaStore';
import type { PluginPermissionExplanation, PluginRuntimeCatalog } from '../pluginRuntime/runtime/pluginRuntimeContext';
import type { GroupCapabilities, NormalizedMessage } from '../transport/transportTypes';
import type { AssistantChatSurface, AssistantInvocationKind, AssistantThreadRole } from './audit';
import type { AssistantConfig } from './config';
import type { AssistantContext, AssistantPlane } from './context';
import { withUpcomingPostsTool } from './upcomingPosts';

export interface AssistantToolContext {
  appConfig: AppConfig;
  assistantConfig: AssistantConfig;
  plane: AssistantPlane;
  invocation: AssistantInvocationKind;
  chatSurface: AssistantChatSurface;
  threadRole: AssistantThreadRole;
  signal?: AbortSignal | undefined;
  message: NormalizedMessage;
  actor: MessageActor;
  scopeId: string;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
  context: AssistantContext;
  translate?: TranslateFn | undefined;
  catalog?: PluginRuntimeCatalog | undefined;
  commandInventory?: (() => ReturnType<CommandRouter['listCommands']>) | undefined;
  botCapabilities?: GroupCapabilities | undefined;
  mediaStore?: PluginMediaStore | undefined;
  flowEngine?: FlowEngine | undefined;
  workflowOperationId?: string | undefined;
  approvedCommandBinding?: string | undefined;
  ephemeralStore: PluginEphemeralStore;
  executeCommand?: ((input: PluginCommandExecutionInput) => Promise<PluginCommandExecutionResult>) | undefined;
  preflightCommand?: PluginCommandPreflight | undefined;
  explainPermission?: ((input: {
    actorIdentityId: string;
    action: string;
    scopeId: string;
    pluginId?: string | undefined;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    permissionAllowedByDefault?: boolean | undefined;
  }) => Promise<PluginPermissionExplanation>) | undefined;
  assistantPlatformContext?: (() => Promise<{ summaries: string[] }>) | undefined;
}

export type AssistantToolPrincipal = Pick<AssistantToolContext,
  'actor' | 'scopeId' | 'groupId' | 'groupWid' | 'catalog' | 'explainPermission'>;

export async function permissionForTool(
  context: AssistantToolPrincipal,
  tool: AssistantTool
): Promise<PluginPermissionExplanation> {
  const { pluginId, permission, permissionDefault } = tool.descriptor;
  try {
    if (pluginId && context.catalog && !await context.catalog.enabledFor(pluginId, context.scopeId)) {
      return { allowed: false, reasons: ['The plugin is disabled for this scope.'] };
    }
    if (pluginId && context.catalog?.assistantIntegrationEnabled
        && !await context.catalog.assistantIntegrationEnabled(pluginId, context.scopeId)) {
      return { allowed: false, reasons: ['The plugin’s Assistant integration is disabled for this scope.'] };
    }
    if (tool.authorize) {
      if (!context.catalog) return { allowed: false, reasons: ['Plugin enablement is unavailable.'] };
      return await tool.authorize(context);
    }
    if (!permission) return { allowed: true, reasons: [] };
    if (context.explainPermission) return await context.explainPermission({
      actorIdentityId: requireStableIdentityAddress(context.actor).identityId, action: permission,
      pluginId, scopeId: context.scopeId, groupId: context.groupId, groupWid: context.groupWid,
      ...(permissionDefault === 'allow' ? { permissionAllowedByDefault: true } : {})
    });
  } catch {
    return { allowed: false, reasons: ['Tool authorization could not be verified.'] };
  }
  return { allowed: false, reasons: ['Permission explanation is unavailable.'] };
}

export async function discoverAssistantTools(input: {
  principal: AssistantToolPrincipal;
  plugins: AssistantTool[];
  core: AssistantTool[];
  allowCommandExecution: boolean;
  translate?: TranslateFn | undefined;
}): Promise<AssistantToolRegistry> {
  const checks = await Promise.all(input.plugins.map(tool => permissionForTool(input.principal, tool)));
  const eligible = input.plugins.filter((_tool, index) => checks[index]?.allowed).map(tool => {
    const key = tool.descriptor.descriptionKey;
    const translated = key && input.translate?.(key);
    return translated && translated !== key
      ? { ...tool, descriptor: { ...tool.descriptor, description: translated } }
      : tool;
  });
  // Plugins' upcoming-posts reads are answered through one aggregate tool, not offered one by one.
  return withUpcomingPostsTool(new StaticAssistantToolRegistry([
    ...input.core.filter(tool => input.allowCommandExecution || tool.descriptor.name !== 'command.execute'),
    ...eligible
  ]));
}

export interface AssistantTool<I = unknown, O = unknown> extends PortableAssistantTool<I, O, AssistantToolContext> {
  authorize?(context: AssistantToolPrincipal): Promise<PluginPermissionExplanation>;
}

export interface AssistantToolRegistry {
  list(): AssistantTool[];
  get(name: string): AssistantTool | undefined;
}

export class StaticAssistantToolRegistry implements AssistantToolRegistry {
  private readonly tools = new Map<string, AssistantTool>();

  constructor(tools: AssistantTool[] = []) {
    for (const tool of tools) {
      this.add(tool);
    }
  }

  add(tool: AssistantTool): void {
    if (this.tools.has(tool.descriptor.name)) {
      throw new Error(`Duplicate assistant tool: ${tool.descriptor.name}`);
    }
    this.tools.set(tool.descriptor.name, tool);
  }

  list(): AssistantTool[] {
    return [...this.tools.values()].sort((left, right) =>
      left.descriptor.name.localeCompare(right.descriptor.name)
    );
  }

  get(name: string): AssistantTool | undefined {
    return this.tools.get(name);
  }
}
