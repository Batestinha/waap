import type { FlowStep } from './flowTypes';
import type { TranslateFn } from '../../platform/i18n';

export function renderStepPrompt(step: FlowStep, t: TranslateFn): string {
  if (step.kind === 'choice') {
    throw new Error('Choice steps must be delivered through FlowPrompt.');
  }
  if (step.kind === 'confirmation') {
    return `${step.prompt}\n\n${t('core.flow.confirmHelp')}`;
  }
  return `${step.prompt}\n\n${t('core.flow.textHelp')}`;
}
