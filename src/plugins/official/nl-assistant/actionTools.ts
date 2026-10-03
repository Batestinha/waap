import { z } from 'zod';
import type { AssistantToolDescriptor } from '../../../platform/nlAssistant/tools';
import type { WorkflowNode } from '../../../platform/workflows/contracts';

export const assistantActionInputSchema = z.object({ actionId: z.string().min(1), version: z.number().int().positive(), input: z.record(z.unknown()) }).strict();
const inputSchema = { type: 'object', additionalProperties: false, required: ['actionId', 'version', 'input'], properties: {
  actionId: { type: 'string' }, version: { type: 'integer' }, input: { type: 'object', additionalProperties: true }
} };
export const assistantActionDescriptors: AssistantToolDescriptor[] = [
  { name: 'assistant.actions.list', description: 'Discover explicitly declared actions available to this requester and scope. Prefer these complete business operations when they match the request.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }, outputSchema: { type: 'object' }, mutation: 'none', dangerous: false, approval: 'never' },
  ...(['describe', 'prepare', 'execute'] as const).map((method) => ({
    name: `assistant.actions.${method}`,
    description: method === 'describe' ? 'Read the provider input schema, authorized targets and dynamic fields. Use empty input to discover targets.'
      : method === 'prepare' ? 'Validate a complete action without changing anything and read the exact consequences for the proposal. Missing inputs must be clarified.'
        : 'Execute a declared action ONLY as an exact step of the requester-confirmed task. Repeating the same call inspects its existing operation. Preparation and permissions are checked by the server.',
    inputSchema, outputSchema: { type: 'object' }, mutation: method === 'execute' ? 'durable' as const : 'none' as const,
    dangerous: method === 'execute', approval: 'never' as const
  }))
];
export function assistantActionNode(id: string, raw: unknown): WorkflowNode {
  return { id, ...assistantActionInputSchema.parse(raw), bindings: [], conditions: [], dependsOn: [] };
}
