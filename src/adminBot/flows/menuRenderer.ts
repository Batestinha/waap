import type { FlowStep } from './flowTypes';
import type { TranslateFn } from '../../platform/i18n';

export function renderStepPrompt(step: FlowStep, t: TranslateFn, canGoBack = false): string {
  if (step.kind === 'choice') {
    throw new Error('Choice steps must be delivered through FlowPrompt.');
  }
  if (step.kind === 'confirmation') {
    return `${step.prompt}\n\n${t(canGoBack ? 'core.flow.confirmHelpWithBack' : 'core.flow.confirmHelp')}`;
  }
  return `${step.prompt}\n\n${t(canGoBack ? 'core.flow.textHelpWithBack' : 'core.flow.textHelp')}`;
}
