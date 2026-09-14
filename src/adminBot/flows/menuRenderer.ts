import type { FlowStep } from './flowTypes';
import type { TranslateFn } from '../../platform/i18n';
import { flowNavigationHelp } from '../../../packages/plugin-sdk/src/flow-input';
import type { FlowState } from './flowTypes';

export function renderStepPrompt(step: FlowStep, t: TranslateFn, canGoBack = false, state: FlowState = { currentStepId: step.id, history: [], data: {} }): string {
  if (step.kind === 'choice') {
    throw new Error('Choice steps must be delivered through FlowPrompt.');
  }
  if (step.kind === 'confirmation') {
    return `${step.prompt}\n\n${t(canGoBack ? 'core.flow.confirmHelpWithBack' : 'core.flow.confirmHelp')}`;
  }
  return [step.prompt, flowNavigationHelp(step, state, t), t(canGoBack ? 'core.flow.textHelpWithBack' : 'core.flow.textHelp')].filter(Boolean).join('\n\n');
}
