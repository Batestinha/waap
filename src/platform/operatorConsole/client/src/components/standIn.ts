import type { TemplateConditionVariable } from '../../../../../../packages/plugin-sdk/src/template-predicates';

/**
 * 12-09: a value a preview only stands in for is wrapped in these private-use marks, so previews draw it as a placeholder
 * (an English label like "Group display name" inside Portuguese text read as part of the message). The marks never reach a
 * saved text or a condition, and lengths are counted without them.
 */
export const STAND_IN_OPEN = '\uE000';
export const STAND_IN_CLOSE = '\uE001';
const STAND_IN_MARKS = /[\uE000\uE001]/gu;

export const markStandIn = (label: string): string => `${STAND_IN_OPEN}${label}${STAND_IN_CLOSE}`;
export const withoutStandInMarks = (text: string): string => text.replace(STAND_IN_MARKS, '');

/** A text variable the plugin gave no real example for (none, or its own label): its preview value is a stand-in. */
export function standsIn(variable: Pick<TemplateConditionVariable, 'label' | 'valueType' | 'options' | 'conditionSampleValue'> & { sampleValue?: string | undefined }): boolean {
  return variable.conditionSampleValue === undefined && !variable.options?.length && variable.valueType !== 'boolean' && variable.valueType !== 'number'
    && (variable.sampleValue === undefined || variable.sampleValue.trim() === '' || variable.sampleValue === variable.label);
}

/** A previewed text in plain and stand-in parts, in order. */
export function standInParts(text: string): Array<{ text: string; standIn: boolean }> {
  const parts: Array<{ text: string; standIn: boolean }> = [];
  for (const piece of text.split(STAND_IN_OPEN)) {
    const end = piece.indexOf(STAND_IN_CLOSE);
    if (end < 0) { if (piece) parts.push({ text: piece, standIn: false }); continue; }
    if (end > 0) parts.push({ text: piece.slice(0, end), standIn: true });
    const rest = piece.slice(end + 1);
    if (rest) parts.push({ text: rest, standIn: false });
  }
  return parts;
}
