import { z } from 'zod';
import { workflowDigest } from './workflows';

export const ASSISTANT_FLOW_OWNER = '__assistantWorkflow';
export const assistantFlowOwnerSchema = z.object({
  runId: z.string().min(1),
  operationId: z.string().min(1),
  runtimeBindingId: z.string().min(1),
  scopeId: z.string().min(1),
  actorIdentityId: z.string().min(1)
}).strict();
export type AssistantFlowOwner = z.infer<typeof assistantFlowOwnerSchema>;

export function assistantFlowOwner(value: unknown): AssistantFlowOwner | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const parsed = assistantFlowOwnerSchema.safeParse((value as Record<string, unknown>)[ASSISTANT_FLOW_OWNER]);
  return parsed.success ? parsed.data : undefined;
}

export function sameAssistantFlowOwner(left: AssistantFlowOwner | undefined, right: AssistantFlowOwner): boolean {
  return Boolean(left && workflowDigest(left) === workflowDigest(right));
}

/** Only rendered input metadata is exposed; plugin recipes and private state stay in the engine. */
export interface AssistantFlowInput {
  id: string;
  type: 'prompt' | 'session';
  purpose: string;
  stepId?: string | undefined;
  kind: string;
  fields?: import('./flow-form').FlowFormField[] | undefined;
  question: string;
  options: { id: string; label: string; freeText?: boolean | undefined }[];
  minSelections: number;
  maxSelections: number;
  revision: string;
}
