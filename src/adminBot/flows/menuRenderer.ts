import type { FlowStep } from './flowTypes';
import type { TranslateFn } from '../../platform/i18n';
import type { FlowState } from './flowTypes';

export function renderStepPrompt(step: FlowStep, _t: TranslateFn, _canGoBack = false, _state: FlowState = { currentStepId: step.id, history: [], data: {} }): string {
  if (step.kind === 'choice') {
    throw new Error('Choice steps must be delivered through FlowPrompt.');
  }
  return step.prompt;
}
