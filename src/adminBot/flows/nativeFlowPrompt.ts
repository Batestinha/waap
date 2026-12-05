import { createHash } from 'node:crypto';
import { z } from 'zod';
import { flowFormFieldsSchema, validateFlowForm, type FlowFormField } from '../../../packages/plugin-sdk/src/flow-form';
import type { FlowPromptOption, FlowPromptPromptInput } from '../../../packages/plugin-sdk/src/flow-prompts';
import type { TranslateFn } from '../../../packages/plugin-sdk/src/i18n';
import { nativePromptSchema } from '../../platform/whatsappControls/nativePrompts';
import { nativeOperationEnabled } from '../../platform/whatsappControls/nativeCapabilityCatalog';
import type { NormalizedMessage } from '../../platform/transport/transportTypes';

export type FlowPresentationSpec =
  | { kind: 'confirm' }
  | { kind: 'form'; fields: FlowFormField[] };

export interface HostFlowPromptInput extends FlowPromptPromptInput {
  nativeSpec?: FlowPresentationSpec | undefined;
}

export const nativeFlowContent = z.object({
  prompt: nativePromptSchema,
  optionIds: z.array(z.string()).min(1),
  fields: flowFormFieldsSchema.optional(),
  confirmation: z.boolean().optional()
}).strict();
export type NativeFlowContent = z.infer<typeof nativeFlowContent>;

export function nativeFlowStanza(chatId: string, key: string): string {
  // Same provider stanza as whatsmeow's idempotentSendRequestExtra.
  return '3EB0' + createHash('sha256').update(chatId + '\0' + key.trim()).digest('hex').slice(0,18).toUpperCase();
}

export function nativeFlowPrompt(input: {
  binding?: string | undefined; options: FlowPromptOption[]; question: string;
  spec?: FlowPresentationSpec | undefined; t: TranslateFn
}): NativeFlowContent | undefined {
  if (!input.binding || !input.question.trim()) return;
  const { spec, options, t } = input;
  const kind = spec?.kind === 'form' ? 'inline-form' : options.length <= 3 ? 'buttons' : 'list';
  if (!nativeOperationEnabled(input.binding, 'flow', kind)) return;
  const title = t('core.flow.native.choose');
  const descriptions = options.filter(o => o.description).map(o => o.label + ' — ' + o.description);
  const body = [input.question, ...descriptions].join('\n');
  const choices = options.map((o, i) => ({ id: 'w' + (i + 1), title: o.label }));
  const common = { title, body };
  const proposal = spec?.kind === 'form'
    ? { ...common, kind, fields: spec.fields.map(({ required: _required, ...field }) => ({ ...field, customAnswer: false })) }
    : { ...common, kind, format: 'native', choices, ...(kind === 'list' ? { openLabel: title } : {}) };
  const parsed = nativePromptSchema.safeParse(proposal);
  if (!parsed.success) return;
  return { prompt: parsed.data, optionIds: options.map(o => o.id),
    ...(spec?.kind === 'form' ? { fields: spec.fields } : {}),
    ...(spec?.kind === 'confirm' ? { confirmation: true } : {}) };
}

export const savedFlowReply = z.object({
  voterWid: z.string(), voterIdentityId: z.string(), optionId: z.string(),
  answers: z.record(z.union([z.string(),z.array(z.string())])).optional()
}).strict();

export function nativeReplySelection(content: NativeFlowContent, incoming: NormalizedMessage) {
  if (content.fields) {
    const response = incoming.nativeContent;
    if (response?.kind !== 'form-response' || response.form !== 'form_message') return;
    const answers = validateFlowForm(content.fields, response.answers);
    return answers ? { optionId: content.optionIds[0]!, answers } : undefined;
  }
  const response = incoming.payload;
  if (response?.kind !== 'interactive_response' ||
    response.response.controlType !== (content.prompt.kind === 'buttons' ? 'button' : 'list')) return;
  const wireId = response.response.selectedId;
  const i = content.prompt.kind === 'buttons' || content.prompt.kind === 'list'
    ? content.prompt.choices.findIndex(choice => choice.id === wireId) : -1;
  const optionId = content.optionIds[i];
  return optionId ? { optionId } : undefined;
}

export function isStructuredFlowReply(incoming: NormalizedMessage): boolean {
  return incoming.payload?.kind === 'interactive_response' || incoming.nativeContent?.kind === 'form-response';
}
