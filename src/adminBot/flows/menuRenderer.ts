import type { FlowStep } from './flowTypes';
import type { TranslateFn } from '../../platform/i18n';

export function renderMenu(step: FlowStep, t: TranslateFn): string {
  const options = step.options ?? [];
  const lines = [step.prompt, ''];
  options.forEach((option, index) => {
    lines.push(`${index + 1}) ${option.label}`);
  });
  lines.push('');
  lines.push(t('core.flow.menuHelp'));
  return lines.join('\n');
}

export function renderStepPrompt(step: FlowStep, t: TranslateFn): string {
  if (step.kind === 'choice') {
    return renderMenu(step, t);
  }
  if (step.kind === 'confirmation') {
    return `${step.prompt}\n\n${t('core.flow.confirmHelp')}`;
  }
  return `${step.prompt}\n\n${t('core.flow.textHelp')}`;
}
