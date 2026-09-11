import { z } from 'zod';
import type { FlowEngine } from '../../adminBot/flows/flowEngine';
import type { CommandRouter } from '../../adminBot/router/commandRouter';
import type { MessageActor } from '../identity/messageActor';
import type { AppConfig } from '../config/runtimeConfig';
import type { TranslateFn } from '../i18n';
import type { PluginAction } from '../pluginRuntime/runtime/pluginActionTypes';
import type { PluginCommandExecutionInput, PluginCommandExecutionResult } from '../pluginRuntime/runtime/pluginCommandExecution';
import type { PluginEphemeralStore } from '../pluginRuntime/runtime/pluginEphemeralStore';
import type { PluginMediaStore } from '../pluginRuntime/runtime/pluginMediaStore';
import type { PluginPermissionExplanation, PluginRuntimeCatalog } from '../pluginRuntime/runtime/pluginRuntimeContext';
import type { GroupCapabilities, NormalizedMessage } from '../transport/transportTypes';
import type { AssistantChatSurface, AssistantInvocationKind, AssistantThreadRole } from './audit';
import type { AssistantConfig } from './config';
import type { AssistantContext, AssistantPlane } from './context';

export type AssistantToolMutation = 'none' | 'cache' | 'durable';
export type AssistantToolApprovalPolicy = 'never' | 'on-mutation' | 'always';
export const ASSISTANT_RESPONSE_DISPATCHED_FIELD = 'assistantResponseDispatched';

export interface AssistantToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  permission?: string | undefined;
  pluginId?: string | undefined;
  mutation: AssistantToolMutation;
  dangerous: boolean;
  approval: AssistantToolApprovalPolicy;
}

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
  ephemeralStore: PluginEphemeralStore;
  executeCommand?: ((input: PluginCommandExecutionInput) => Promise<PluginCommandExecutionResult>) | undefined;
  explainPermission?: ((input: {
    actorIdentityId: string;
    action: string;
    scopeId: string;
    pluginId?: string | undefined;
    groupId?: string | undefined;
  }) => Promise<PluginPermissionExplanation>) | undefined;
  assistantPlatformContext?: (() => Promise<{ summaries: string[] }>) | undefined;
}

export interface AssistantToolRunResult {
  content: unknown;
  pluginActions?: PluginAction[] | undefined;
}

export interface AssistantTool<I = unknown, O = unknown> {
  descriptor: AssistantToolDescriptor;
  inputSchema: z.ZodType<I>;
  outputSchema: z.ZodType<O>;
  requiresApproval?(ctx: AssistantToolContext, input: I): Promise<boolean> | boolean;
  run(ctx: AssistantToolContext, input: I): Promise<AssistantToolRunResult> | AssistantToolRunResult;
}

export interface AssistantToolCall {
  id: string;
  name: string;
  input: unknown;
}

export interface AssistantToolResult {
  id: string;
  name: string;
  status: 'ok' | 'denied' | 'needs_approval' | 'error';
  content: unknown;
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

export function jsonSchemaForZodObject(
  properties: Record<string, Record<string, unknown>>,
  required: string[] = []
): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    properties,
    required
  };
}

export const emptyObjectSchema = z.object({}).strict();
export const emptyJsonSchema = jsonSchemaForZodObject({});
