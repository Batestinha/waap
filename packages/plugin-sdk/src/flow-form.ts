import { z } from 'zod';
import type { TranslateFn } from './i18n';
import { parseChoiceReply } from './choice-parser';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).refine(
  value => !['__proto__', 'prototype', 'constructor', 'form'].includes(value)
);
const choice = z.object({ id, title: z.string().trim().min(1).max(100) }).strict();
export const flowFormFieldsSchema = z.array(z.object({
  id, label: z.string().trim().min(1).max(200), required: z.boolean(), multiple: z.boolean(),
  choices: z.array(choice).min(1).max(10)
}).strict()).min(1).max(20).superRefine((fields, ctx) => {
  for (const entries of [fields, ...fields.map(field => field.choices)]) {
    if (new Set(entries.map(entry => entry.id)).size !== entries.length)
      ctx.addIssue({ code: 'custom', message: 'IDs must be unique within their field or form.' });
  }
});
export type FlowFormField = z.infer<typeof flowFormFieldsSchema>[number];
export type FlowFormAnswers = Record<string, string | string[]>;
export const flowFormDraftSchema = z.object({
  stepId: z.string(), fields: flowFormFieldsSchema, cursor: z.number().int().nonnegative(),
  answers: z.record(z.union([z.string(), z.array(z.string())])), mode: z.enum(['native', 'text'])
}).strict().refine(draft => draft.cursor < draft.fields.length);
export type FlowFormDraft = z.infer<typeof flowFormDraftSchema>;

export function validateFlowForm(fields: readonly FlowFormField[], raw: unknown): FlowFormAnswers | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const values = raw as Record<string, unknown>;
  if (Object.keys(values).some(key => !fields.some(field => field.id === key))) return;
  const answers: FlowFormAnswers = {};
  for (const field of fields) {
    const value = Object.hasOwn(values, field.id) ? values[field.id] : undefined;
    if (value == null || value === '' || (Array.isArray(value) && !value.length)) {
      if (field.required) return;
      continue;
    }
    const ids = field.multiple ? value : [value];
    if (!Array.isArray(ids) || new Set(ids).size !== ids.length ||
      !ids.every((v): v is string => typeof v === 'string' && field.choices.some(c => c.id === v))) return;
    answers[field.id] = field.multiple ? [...ids] : ids[0]!;
  }
  return answers;
}

export function formFieldPrompt(draft: FlowFormDraft, t?: TranslateFn): string {
  const field = draft.fields[draft.cursor]!;
  const rows = field.choices.map((option, i) => `${i + 1}. ${option.title}`);
  if (!t) return [field.label, ...rows, ...(!field.required ? ['/skip'] : [])].join('\n');
  const instruction = t(field.multiple ? 'core.flow.form.multiple' : 'core.flow.form.single');
  return [field.label, ...rows, instruction, ...(!field.required ? [t('core.flow.form.omit')] : [])].join('\n');
}

export function answerFlowFormField(draft: FlowFormDraft, input: string): FlowFormAnswers | undefined {
  const field = draft.fields[draft.cursor]!;
  const answers = { ...draft.answers };
  if (!field.required && input.trim().toLowerCase() === '/skip') {
    delete answers[field.id];
    return answers;
  }
  const parsed = parseChoiceReply(input, {
    options: field.choices.map((c, i) => ({ label: c.title, number: i + 1 })),
    minSelections: 1, maxSelections: field.multiple ? field.choices.length : 1
  });
  if (!parsed.ok) return;
  const ids = parsed.selections.map(n => field.choices[n - 1]!.id);
  answers[field.id] = field.multiple ? ids : ids[0]!;
  return answers;
}
