import type { FlowStep } from './flowTypes';

export function renderMenu(step: FlowStep): string {
  const options = step.options ?? [];
  const lines = [step.prompt, ''];
  options.forEach((option, index) => {
    lines.push(`${index + 1}) ${option.label}`);
  });
  lines.push('');
  lines.push('Reply with 1, 2, 3, 1/2/3, all, none, back, or cancel.');
  return lines.join('\n');
}

export function renderStepPrompt(step: FlowStep): string {
  if (step.kind === 'menu' || step.kind === 'poll_menu') {
    return renderMenu(step);
  }
  if (step.kind === 'confirmation') {
    return `${step.prompt}\n\nReply CONFIRM, back, or cancel.`;
  }
  return `${step.prompt}\n\nReply back or cancel to navigate.`;
}
