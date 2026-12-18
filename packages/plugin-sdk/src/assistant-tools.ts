import { z } from 'zod';
import type { MessageActor } from './message-actor';
import type { NormalizedMessage } from './transport';
import type { TranslateFn } from './i18n';
import type { PluginAction } from './actions';

export type AssistantToolMutation = 'none' | 'cache' | 'durable';
export type AssistantToolApprovalPolicy = 'never' | 'on-mutation' | 'always';
export const ASSISTANT_RESPONSE_DISPATCHED_FIELD = 'assistantResponseDispatched';

export interface AssistantToolDescriptor {
  name: string;
  description: string;
  descriptionKey?: string | undefined;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  permission?: string | undefined;
  /**
   * Core API 0.3.77: as CommandMetadata.permissionDefault. 'allow' offers the tool to everyone, except those an
   * operator denied `permission` to or a plugin revoked it from. Give a tool the permission of the command it
   * mirrors, so denying the command also withholds the tool.
   */
  permissionDefault?: 'allow' | undefined;
  pluginId?: string | undefined;
  mutation: AssistantToolMutation;
  dangerous: boolean;
  approval: AssistantToolApprovalPolicy;
}

/** Common tool capabilities. Host-only administrative context is not part of the plugin API. */
export interface AssistantToolContext {
  signal?: AbortSignal | undefined;
  message: NormalizedMessage;
  actor: MessageActor;
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId: string;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
  context: { responseLocale?: { locale: string } | undefined };
  translate?: TranslateFn | undefined;
}

export interface AssistantToolRunResult {
  content: unknown;
  pluginActions?: PluginAction[] | undefined;
}

export interface AssistantTool<I = unknown, O = unknown, C extends AssistantToolContext = AssistantToolContext> {
  descriptor: AssistantToolDescriptor;
  inputSchema: z.ZodType<I>;
  outputSchema: z.ZodType<O>;
  requiresApproval?(ctx: C, input: I): Promise<boolean> | boolean;
  run(ctx: C, input: I): Promise<AssistantToolRunResult> | AssistantToolRunResult;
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

export { AssistantCancelledError, throwIfAborted, isAssistantCancellation } from './cancellation';
