import type { FlowPromptOption } from '../../../packages/plugin-sdk/src/flow-prompts';

export function formatDescribedFlowChoice(
  number: number,
  option: Pick<FlowPromptOption, 'label' | 'description'>
): string {
  const title = `*${number}. ${option.label}*`;
  return option.description ? `${title}\n${option.description}` : title;
}
