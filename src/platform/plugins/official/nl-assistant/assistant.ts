import type { AssistantConfig } from './config';
import type { AssistantContext } from './context';
import { knownCommandUsages, normalizeCommandUsage } from './context';
import type { AssistantDecision } from './decision';
import { parseAssistantDecision } from './decision';
import { DeterministicAssistantModel, type AssistantModel } from './model';

export interface AssistantRunInput {
  question: string;
  context: AssistantContext;
  config: AssistantConfig;
  model?: AssistantModel | undefined;
}

export interface AssistantRunResult {
  decision: AssistantDecision;
  text: string;
}

export async function runAssistant(input: AssistantRunInput): Promise<AssistantRunResult> {
  const model = input.model ?? new DeterministicAssistantModel();
  const parsed = parseAssistantDecision(await model.decide({
    question: input.question,
    context: input.context
  }));
  const decision = applyGuardrails(parsed, input.context, input.config);
  return {
    decision,
    text: renderAssistantDecision(decision)
  };
}

export function renderAssistantDecision(decision: AssistantDecision): string {
  switch (decision.kind) {
    case 'answer':
      return decision.text;
    case 'clarify':
      return decision.question;
    case 'refusal':
      return decision.reason;
    case 'proposal':
      return [
        decision.summary,
        decision.proposedCommands.length > 0
          ? `Proposed commands:\n${decision.proposedCommands.map((command) => `- ${command}`).join('\n')}`
          : 'No concrete commands are available from the current command inventory.',
        decision.requiresConfirmation
          ? 'Requires explicit confirmation. No changes have been applied.'
          : 'No changes have been applied.'
      ].join('\n\n');
  }
}

function applyGuardrails(
  decision: AssistantDecision,
  context: AssistantContext,
  config: AssistantConfig
): AssistantDecision {
  if (decision.kind !== 'proposal') {
    return decision;
  }

  const knownCommands = knownCommandUsages(context);
  const proposedCommands = decision.proposedCommands
    .filter((command) => knownCommands.has(normalizeCommandUsage(command)))
    .slice(0, 10);

  return {
    ...decision,
    proposedCommands,
    requiresConfirmation: decision.requiresConfirmation || config.requireConfirmation || config.advisoryOnly || !config.allowCommandExecution
  };
}
