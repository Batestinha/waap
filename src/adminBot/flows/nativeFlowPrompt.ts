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
  /** The plugin has supplied the question. Do not add a generic heading. */
  authoredPrompt?: boolean | undefined;
  /**
   * The controls (Keep, Skip, Back) are offered only as native UI. Sent as text, the prompt is the plugin's question
   * and its own entries: a text step's commands (/skip, /keep, /back) still work without being written into it.
   */
  nativeOnlyControls?: boolean | undefined;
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

export const NATIVE_BUTTON_LABEL_LIMIT = 20;
export const NATIVE_BUTTON_CHOICE_LIMIT = 3;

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
  authoredPrompt?: boolean | undefined;
  spec?: FlowPresentationSpec | undefined;
  t: TranslateFn;
  multiple?: boolean | undefined;
  deliveryKey?: string | undefined;
  nativeOnlyControls?: boolean | undefined;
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
  // Buttons with labels too long to show are numbered, with the labels listed in the message body. A text step's
  // prompt is the plugin's text alone, so its long labels go in a form instead.
  const choiceForm = !spec && (input.multiple || options.length > NATIVE_BUTTON_CHOICE_LIMIT
    || options.some(option => option.id === 'core-flow-page-next' || option.id === 'core-flow-page-previous')
    || Boolean(input.nativeOnlyControls) && options.some((option) => labelLength(option.label) > NATIVE_BUTTON_LABEL_LIMIT));
  const kind = spec?.kind === 'form' || choiceForm ? 'inline-form' : 'buttons';
  const numbered = kind === 'buttons' && options.some((option) => labelLength(option.label) > NATIVE_BUTTON_LABEL_LIMIT);
  const title = input.authoredPrompt ? undefined : t('core.flow.native.choose');
  const details = numbered
    ? options.map(o => `${o.number}. ${o.label}${o.description ? ' — ' + o.description : ''}`)
    : options.filter(o => o.description).map(o => o.label + ' — ' + o.description);
  const body = [input.question, ...details].join('\n');
  const choices = options.map((o, i) => ({ id: 'w' + (i + 1), title: numbered ? String(o.number) : o.label }));
  const common = { ...(title ? { title } : {}), body };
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
      : choiceForm
        ? { ...common, kind, fields: [{
          id: 'choice-' + nativeFlowStanza(input.deliveryKey ?? input.question),
          label: title ?? input.question.trim().slice(0, 200), multiple: Boolean(input.multiple), customAnswer: false, choices
        }] }
        : { ...common, kind, format: 'native', choices };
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
    additionalOptionIds: z.array(z.string()).optional(),
    answers: z.record(z.union([z.string(), z.array(z.string())])).optional()
  })
  .strict();

// Some clients wrap inline answers in a JSON string under "response". Decode
// once, before both unquoted prompt matching and selection. Preserve direct
// answers, including a real field named "response", and leave the archive intact.
export function inlineAnswers(raw: unknown, fields: readonly { id: string }[]): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const answers = raw as Record<string, unknown>;
  if (!Object.hasOwn(answers, 'response') || fields.some(field => field.id === 'response')) return answers;
  const encoded = answers.response;
  if (Object.keys(answers).length !== 1 || typeof encoded !== 'string' || encoded.length > 131072) return;
  let decoded: unknown;
  try {
    decoded = JSON.parse(encoded);
  } catch {
    return;
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return;
  const entries = Object.entries(decoded);
  if (!entries.length || entries.length > fields.length) return;
  for (const [key, value] of entries) {
    if (!fields.some(field => field.id === key)) return;
    if (typeof value !== 'string' && !(Array.isArray(value) && value.every(item => typeof item === 'string'))) return;
  }
  return decoded as Record<string, unknown>;
}

export function nativeReplySelection(content: NativeFlowContent, incoming: NormalizedMessage) {
  if (content.fields) {
    const response = incoming.nativeContent;
    if (response?.kind !== 'form-response' || response.form !== 'form_message') return;
    // Keep what was given for this form's fields; the engine checks each answer and asks for anything missing or
    // unreadable. WhatsApp Web may send a field left empty. Skip picked alone means the field was left out; picked
    // together with answers it stays, so the answer is unreadable and the question is asked again.
    const raw = inlineAnswers(response.answers, content.fields);
    if (!raw) return;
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
  if (content.prompt.kind === 'inline-form') {
    const response = incoming.nativeContent;
    if (response?.kind !== 'form-response' || response.form !== 'form_message' || content.prompt.fields.length !== 1) return;
    const field = content.prompt.fields[0]!;
    const answers = inlineAnswers(response.answers, content.prompt.fields);
    if (!answers || Object.keys(answers).length !== 1 || !Object.hasOwn(answers, field.id)) return;
    const raw = answers[field.id];
    const ids = typeof raw === 'string' ? [raw] : raw;
    if (!Array.isArray(ids) || !ids.length || (!field.multiple && ids.length !== 1) || new Set(ids).size !== ids.length) return;
    const selected = ids.map(id => field.choices.findIndex(choice => choice.id === id));
    if (selected.some(index => index < 0 || !content.optionIds[index])) return;
    const [optionId, ...additionalOptionIds] = selected.map(index => content.optionIds[index]!);
    return { optionId: optionId!, ...(additionalOptionIds.length ? { additionalOptionIds } : {}) };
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
