import { z } from 'zod';

import { nativePromptSchema, type NativePrompt } from './nativePrompts';

export type InlineForm = Extract<NativePrompt, { kind: 'inline-form' }>;
const inlineForm = nativePromptSchema.refine((p): p is InlineForm => p.kind === 'inline-form');
export const formAnswersSchema = z
  .record(
    z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    z.union([z.string().trim().min(1).max(200), z.array(z.string().trim().min(1).max(200)).min(1).max(10)])
  )
  .refine((answers) => Object.keys(answers).length <= 20);

export function checkedFormAnswers(form: InlineForm, input: unknown) {
  const values = formAnswersSchema.parse(input);
  const fields = form.fields;
  const fail = () => {
    throw Object.assign(new Error('Choose a valid answer for each question.'), { statusCode: 400 });
  };
  if (Object.keys(values).length !== fields.length) fail();
  return Object.fromEntries(
    fields.map((field) => {
      const value = values[field.id];
      if (value === undefined || field.multiple !== Array.isArray(value)) return fail();
      const selected = typeof value === 'string' ? [value] : value;
      if (
        new Set(selected).size !== selected.length ||
        selected.some((id) => !field.customAnswer && !field.choices.some((c) => c.id === id))
      )
        return fail();
      return [field.id, field.multiple ? [...selected].sort() : selected[0]!];
    })
  ) as Record<string, string | string[]>;
}

const fieldValue = z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(z.string())]);
export const nativeContentSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('form-offer'), prompt: inlineForm }),
  z.object({
    kind: z.literal('form-response'),
    prompt: inlineForm.optional(),
    form: z.enum(['form_message', 'galaxy_message']),
    /** Absent when WhatsApp Web answers an inline form: it doesn't quote the form. */
    parentId: z.string().min(1).optional(),
    answers: z.record(fieldValue)
  }),
  z.object({
    kind: z.literal('rich-table'),
    tables: z
      .array(
        z
          .array(z.object({ is_header: z.boolean(), cells: z.array(z.string()).min(1).max(50) }))
          .min(1)
          .max(200)
      )
      .min(1)
  })
]);
export type NativeContent = z.infer<typeof nativeContentSchema>;
export function formAnswerRows(content: Extract<NativeContent, { kind: 'form-response' }>) {
  return Object.entries(content.answers).map(([id, value]) => {
    const f = content.prompt?.fields.find((field) => field.id === id);
    const values = Array.isArray(value) ? value : [String(value ?? '')];
    return {
      label: f?.label ?? id,
      value: values.map((v) => f?.choices.find((c) => c.id === v)?.title ?? v).join(', ')
    };
  });
}
