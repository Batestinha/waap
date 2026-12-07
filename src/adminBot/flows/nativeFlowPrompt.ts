import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  flowFormFieldsSchema,
  type FlowFormAnswers,
  type FlowFormField
} from '../../../packages/plugin-sdk/src/flow-form';
import type { FlowPromptOption, FlowPromptPromptInput } from '../../../packages/plugin-sdk/src/flow-prompts';
import type { TranslateFn } from '../../../packages/plugin-sdk/src/i18n';
import {
  nativeCarouselSchema,
  nativeWebMessageSchema
} from '../../platform/whatsappControls/nativeWebMessages';
import type { FlowStep } from '../../../packages/plugin-sdk/src/flow-types';
import { nativePromptSchema } from '../../platform/whatsappControls/nativePrompts';
import type { NormalizedMessage } from '../../platform/transport/transportTypes';

export type FlowPresentationSpec =
  | { kind: 'confirm' }
  | { kind: 'carousel'; cards: NonNullable<FlowStep['carousel']>['cards'] }
  | { kind: 'form'; fields: FlowFormField[] };

export interface HostFlowPromptInput extends FlowPromptPromptInput {
  nativeSpec?: FlowPresentationSpec | undefined;
}

export const nativeFlowContent = z
  .object({
    prompt: z.union([nativePromptSchema, nativeCarouselSchema]),
    optionIds: z.array(z.string()).min(1),
    fields: flowFormFieldsSchema.optional(),
    confirmation: z.boolean().optional()
  })
  .strict();
export type NativeFlowContent = z.infer<typeof nativeFlowContent>;

export function nativeFlowStanza(key: string): string {
  return '3EB0' + createHash('sha256').update(key).digest('hex').slice(0, 18).toUpperCase();
}

/**
 * The choice an optional form field gains: WhatsApp on Android won't submit a form with a field left blank, so
 * leaving a question out has to be something the person can pick. Picked alone it reads as a blank field.
 */
export const FORM_SKIP_CHOICE_ID = 'skip-question';

/**
 * WhatsApp shows a reply button's label in at most 20 characters and a list row's title in at most 24, and cuts a
 * longer one off. These are WhatsApp's own limits for interactive buttons and lists.
 */
export const NATIVE_BUTTON_LABEL_LIMIT = 20;
export const NATIVE_LIST_ROW_LIMIT = 24;

function labelLength(label: string): number {
  return [...label.trim()].length;
}

export function nativeRequestKey(binding: string, chat: string, deliveryKey: string): string {
  return (
    'flow-native-v1:' +
    createHash('sha256')
      .update(JSON.stringify([binding, chat, deliveryKey]))
      .digest('hex')
  );
}

export function nativeFlowPrompt(input: {
  binding?: string | undefined;
  options: FlowPromptOption[];
  question: string;
  spec?: FlowPresentationSpec | undefined;
  t: TranslateFn;
}): NativeFlowContent | undefined {
  if (!input.binding || !input.question.trim()) return;
  const { spec, options, t } = input;
  if (spec?.kind === 'carousel') {
    const byId = new Map(options.map((option, i) => [option.id, { id: 'w' + (i + 1), title: option.label }]));
    const allIds = spec.cards.flatMap((card) => card.optionIds);
    if (
      new Set(allIds).size !== options.length ||
      allIds.length !== options.length ||
      allIds.some((id) => !byId.has(id))
    )
      return;
    const parsed = nativeWebMessageSchema.safeParse({
      kind: 'carousel',
      body: input.question,
      cards: spec.cards.map((card) => ({
        imageId: card.imageId,
        description: card.description,
        choices: card.optionIds.map((id) => byId.get(id))
      }))
    });
    if (parsed.success && parsed.data.kind === 'carousel')
      return { prompt: parsed.data, optionIds: options.map((o) => o.id) };
    return;
  }
  const kind = spec?.kind === 'form' ? 'inline-form' : options.length <= 3 ? 'buttons' : 'list';
  // An answer WhatsApp would cut off is never offered as a button or a list row: the question is asked the way it is
  // without native controls, where a poll shows every answer in full.
  const limit = kind === 'buttons' ? NATIVE_BUTTON_LABEL_LIMIT : NATIVE_LIST_ROW_LIMIT;
  if (kind !== 'inline-form' && options.some((option) => labelLength(option.label) > limit)) return;
  const title = t('core.flow.native.choose');
  const descriptions = options.filter((o) => o.description).map((o) => o.label + ' — ' + o.description);
  const body = [input.question, ...descriptions].join('\n');
  const choices = options.map((o, i) => ({ id: 'w' + (i + 1), title: o.label }));
  const common = { title, body };
  const proposal =
    spec?.kind === 'form'
      ? {
          ...common,
          kind,
          fields: spec.fields.map(({ required, ...field }) => ({
            ...field,
            customAnswer: false,
            choices: required ? field.choices : [...field.choices, { id: FORM_SKIP_CHOICE_ID, title: t('core.flow.skipChoice') }]
          }))
        }
      : { ...common, kind, format: 'native', choices, ...(kind === 'list' ? { openLabel: title } : {}) };
  // A field that can't show its Skip choice (ten choices already, or one using its ID) is asked as text instead.
  if (spec?.kind === 'form' && spec.fields.some((field) => !field.required
    && (field.choices.length >= 10 || field.choices.some((choice) => choice.id === FORM_SKIP_CHOICE_ID)))) return;
  const parsed = nativePromptSchema.safeParse(proposal);
  if (!parsed.success) return;
  return {
    prompt: parsed.data,
    optionIds: options.map((o) => o.id),
    ...(spec?.kind === 'form' ? { fields: spec.fields } : {}),
    ...(spec?.kind === 'confirm' ? { confirmation: true } : {})
  };
}

export const savedFlowReply = z
  .object({
    voterWid: z.string(),
    voterIdentityId: z.string(),
    optionId: z.string(),
    answers: z.record(z.union([z.string(), z.array(z.string())])).optional()
  })
  .strict();

export function nativeReplySelection(content: NativeFlowContent, incoming: NormalizedMessage) {
  if (content.fields) {
    const response = incoming.nativeContent;
    if (response?.kind !== 'form-response' || response.form !== 'form_message') return;
    // Keep what was given for this form's fields; the engine checks each answer and asks for anything missing or
    // unreadable. WhatsApp Web may send a field left empty. Skip picked alone means the field was left out; picked
    // together with answers it stays, so the answer is unreadable and the question is asked again.
    const raw: unknown = response.answers;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const answers: FlowFormAnswers = {};
    for (const field of content.fields) {
      const value: unknown = Object.hasOwn(raw, field.id) ? (raw as Record<string, unknown>)[field.id] : undefined;
      if (!field.required && (value === FORM_SKIP_CHOICE_ID || (Array.isArray(value) && value.length === 1 && value[0] === FORM_SKIP_CHOICE_ID)))
        continue;
      if (typeof value === 'string' || (Array.isArray(value) && value.every((item) => typeof item === 'string')))
        answers[field.id] = value;
    }
    return { optionId: content.optionIds[0]!, answers };
  }
  const response = incoming.payload;
  if (response?.kind !== 'interactive_response') return;
  const control = response.response.controlType;
  // Android Business quick replies can arrive as TemplateButtonReplyMessage.
  if (content.prompt.kind === 'list' ? control !== 'list' : control !== 'button' && control !== 'template')
    return;
  const wireId = response.response.selectedId;
  const offered =
    content.prompt.kind === 'carousel'
      ? content.prompt.cards.flatMap((card) => card.choices)
      : content.prompt.kind === 'list' || content.prompt.kind === 'buttons'
        ? content.prompt.choices
        : [];
  if (!offered.some((choice) => choice.id === wireId) || !wireId || !/^w[1-9]\d*$/.test(wireId)) return;
  const optionId = content.optionIds[Number(wireId.slice(1)) - 1];
  return optionId ? { optionId } : undefined;
}

export function isStructuredFlowReply(incoming: NormalizedMessage): boolean {
  return (
    incoming.payload?.kind === 'interactive_response' || incoming.nativeContent?.kind === 'form-response'
  );
}
