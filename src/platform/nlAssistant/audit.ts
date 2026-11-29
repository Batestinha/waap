import type { AssistantConfig } from './config';
import type { AssistantModelUsageSummary } from './aiRouting';

export interface AssistantAuditRecord {
  action: string;
  targetJson?: Record<string, unknown> | undefined;
  metadataJson?: Record<string, unknown> | undefined;
}

export type AssistantInvocationKind = 'mention' | 'direct' | 'quote';
export type AssistantChatSurface = 'group' | 'private';
export type AssistantThreadRole = 'starter' | 'continuation';

export function assistantInteractionAuditRecord(input: {
  invocation: AssistantInvocationKind;
  chatSurface: AssistantChatSurface;
  threadRole: AssistantThreadRole;
  decisionKind: string;
  question: string;
  config: AssistantConfig;
  proposedCommandCount: number;
  /** Which accounts and models served the request, with token counts. */
  modelUsage?: AssistantModelUsageSummary | undefined;
}): AssistantAuditRecord {
  return {
    action: 'assistant.interaction',
    metadataJson: {
      invocation: input.invocation,
      chatSurface: input.chatSurface,
      threadRole: input.threadRole,
      decisionKind: input.decisionKind,
      questionLength: input.question.length,
      questionStored: input.config.audit.storeQuestionText,
      ...(input.config.audit.storeQuestionText ? { question: input.question } : {}),
      proposedCommandCount: input.proposedCommandCount,
      ...(input.modelUsage ? { model: input.modelUsage } : {})
    }
  };
}

export function assistantFailureAuditRecord(input: {
  invocation: AssistantInvocationKind;
  chatSurface: AssistantChatSurface;
  threadRole: AssistantThreadRole;
  question: string;
  config: AssistantConfig;
  error: unknown;
  modelUsage?: AssistantModelUsageSummary | undefined;
}): AssistantAuditRecord {
  return {
    action: 'assistant.failed',
    metadataJson: {
      invocation: input.invocation,
      chatSurface: input.chatSurface,
      threadRole: input.threadRole,
      questionLength: input.question.length,
      questionStored: input.config.audit.storeQuestionText,
      ...(input.config.audit.storeQuestionText ? { question: input.question } : {}),
      error: errorMessage(input.error),
      ...(input.modelUsage ? { model: input.modelUsage } : {})
    }
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
