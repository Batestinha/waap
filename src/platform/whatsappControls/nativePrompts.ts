import { z } from 'zod';

const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const choice = z.object({ id: identifier, title: z.string().trim().min(1).max(100) }).strict();
const choices = z
  .array(choice)
  .min(1)
  .max(10)
  .refine((rows) => new Set(rows.map((r) => r.id)).size === rows.length, 'Each choice needs a unique ID.');
const base = {
  title: z.string().trim().min(1).max(120),
  body: z.string().trim().min(1).max(1024),
  footer: z.string().max(120).optional()
};
export const nativePromptSchema = z
  .discriminatedUnion('kind', [
    z.object({ ...base, title: base.title.optional(), kind: z.literal('buttons'), format: z.enum(['native', 'legacy']), choices }).strict(),
    z
      .object({
        ...base,
        kind: z.literal('list'),
        format: z.enum(['native', 'legacy']),
        openLabel: z.string().trim().min(1).max(40),
        choices
      })
      .strict(),
    z
      .object({
        ...base,
        title: base.title.optional(),
        kind: z.literal('inline-form'),
        fields: z
          .array(
            z
              .object({
                id: identifier,
                label: z.string().trim().min(1).max(200),
                multiple: z.boolean(),
                customAnswer: z.boolean(),
                choices
              })
              .strict()
          )
          .min(1)
          .max(20)
      })
      .strict(),
    z
      .object({
        ...base,
        kind: z.literal('published-form'),
        formId: z.string().regex(/^\d{1,32}$/),
        token: identifier,
        openLabel: z.string().trim().min(1).max(40)
      })
      .strict()
  ])
  .superRefine((p, ctx) => {
    if (
      p.kind === 'inline-form' &&
      (new Set(p.fields.map((f) => f.id)).size !== p.fields.length || p.fields.some((f) => f.id === 'form'))
    )
      ctx.addIssue({
        code: 'custom',
        path: ['fields'],
        message: 'Each field needs a unique ID distinct from the root form.'
      });
    if (p.kind === 'buttons' && p.choices.length > 3)
      ctx.addIssue({ code: 'custom', path: ['choices'], message: 'Choose up to three buttons.' });
  });
export type NativePrompt = z.infer<typeof nativePromptSchema>;

export function encodeNativePrompt(input: NativePrompt) {
  const p = nativePromptSchema.parse(input);
  if (p.kind === 'buttons' && p.format === 'legacy')
    return {
      variant: 'buttons',
      content: {
        contentText: p.body,
        footerText: p.footer,
        headerType: 'EMPTY',
        buttons: p.choices.map((c) => ({
          buttonID: c.id,
          buttonText: { displayText: c.title },
          type: 'RESPONSE'
        }))
      }
    };
  if (p.kind === 'list' && p.format === 'legacy')
    return {
      variant: 'list',
      content: {
        title: p.title,
        description: p.body,
        buttonText: p.openLabel,
        footerText: p.footer,
        listType: 'SINGLE_SELECT',
        sections: [{ title: p.title, rows: p.choices.map((c) => ({ rowID: c.id, title: c.title })) }]
      }
    };
  let name: string,
    buttons: Array<{ name: string; buttonParamsJSON: string }>,
    messageParamsJSON: string | undefined;
  if (p.kind === 'inline-form') {
    name = 'form_message';
    buttons = [{ name, buttonParamsJSON: '' }];
    const components = [
      { id: 'form', component: 'form', children: p.fields.map((f) => f.id) },
      ...p.fields.map((f) => ({
        id: f.id,
        component: 'ChoicePicker',
        label: f.label,
        variant: f.multiple ? 'multipleSelection' : 'mutuallyExclusive',
        allow_custom_answer: f.customAnswer,
        options: f.choices.map((c) => ({ id: c.id, title: c.title }))
      }))
    ];
    messageParamsJSON = JSON.stringify({
      version: '2',
      payload: { type: 'a2ui_form', data: { root: 'form', components } }
    });
  } else if (p.kind === 'published-form') {
    name = 'galaxy_message';
    buttons = [
      {
        name,
        buttonParamsJSON: JSON.stringify({
          flow_message_version: '4',
          flow_id: p.formId,
          flow_token: p.token,
          flow_cta: p.openLabel,
          flow_action: 'navigate',
          form_type: 'template'
        })
      }
    ];
  } else if (p.kind === 'buttons') {
    name = 'mixed';
    buttons = p.choices.map((c) => ({
      name: 'quick_reply',
      buttonParamsJSON: JSON.stringify({ display_text: c.title, id: c.id })
    }));
  } else {
    name = 'mixed';
    buttons = [
      {
        name: 'single_select',
        buttonParamsJSON: JSON.stringify({
          title: p.openLabel,
          sections: [{ title: p.title, rows: p.choices.map((c) => ({ title: c.title, id: c.id })) }]
        })
      }
    ];
  }
  return {
    variant: name,
    content: {
      ...(p.title ? { header: { title: p.title, hasMediaAttachment: false } } : {}),
      body: { text: p.body },
      ...(p.footer ? { footer: { text: p.footer } } : {}),
      nativeFlowMessage: {
        buttons,
        ...(messageParamsJSON !== undefined ? { messageParamsJSON } : {}),
        ...(p.kind === 'inline-form'
          ? {}
          : { messageVersion: p.kind === 'published-form' ? 3 : 1, messageParamsJSON: '' })
      }
    }
  };
}
