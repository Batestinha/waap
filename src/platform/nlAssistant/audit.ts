import type { AssistantConfig } from './config';

export interface AssistantAuditRecord {
  action: string;
  targetJson?: Record<string, unknown> | undefined;
  metadataJson?: Record<string, unknown> | undefined;
}

export type AssistantInteractionSource = 'command' | 'mention' | 'private';

export function assistantInteractionAuditRecord(input: {
  source: AssistantInteractionSource;
  decisionKind: string;
  question: string;
  config: AssistantConfig;
  proposedCommandCount: number;
}): AssistantAuditRecord {
  return {
    action: 'assistant.interaction',
    metadataJson: {
      source: input.source,
      decisionKind: input.decisionKind,
      questionLength: input.question.length,
      questionStored: input.config.audit.storeQuestionText,
      ...(input.config.audit.storeQuestionText ? { question: input.question } : {}),
      proposedCommandCount: input.proposedCommandCount
    }
  };
}
