import { z } from 'zod';

/**
 * Which native WhatsApp controls the flow engine may send for an account. Every type is on unless an operator turns
 * it off. Turning one off changes only how a question appears: the engine asks the same question as a poll or as
 * text instead. `event` covers announced event cards: when off, an announcement is sent as text.
 */
export const NATIVE_CONTROL_TYPES = ['buttons', 'list', 'form', 'carousel', 'confirmation', 'event'] as const;
export type NativeControlType = (typeof NATIVE_CONTROL_TYPES)[number];
export type NativeControlPolicy = Readonly<Record<NativeControlType, boolean>>;

export const DEFAULT_NATIVE_CONTROL_POLICY: NativeControlPolicy = Object.freeze({
  buttons: true,
  list: true,
  form: true,
  carousel: true,
  confirmation: true,
  event: true
});

const nativeControlPolicySchema = z.object({
  buttons: z.boolean().optional(),
  list: z.boolean().optional(),
  form: z.boolean().optional(),
  carousel: z.boolean().optional(),
  confirmation: z.boolean().optional(),
  event: z.boolean().optional()
}).strict();

export function nativeControlPolicyFromSetting(value: unknown): NativeControlPolicy {
  const configured = value && typeof value === 'object' && !Array.isArray(value) ? nativeControlPolicySchema.parse(value) : {};
  return Object.freeze(Object.fromEntries(NATIVE_CONTROL_TYPES.map((type) =>
    [type, configured[type] ?? DEFAULT_NATIVE_CONTROL_POLICY[type]])) as Record<NativeControlType, boolean>);
}

/** The control type of a native prompt the engine built: a confirmation button, an inline form, buttons, a list or a carousel. */
export function nativeControlType(content: { prompt: { kind: string }; confirmation?: boolean | undefined }): NativeControlType | undefined {
  if (content.confirmation) return 'confirmation';
  switch (content.prompt.kind) {
    case 'inline-form': return 'form';
    case 'buttons': return 'buttons';
    case 'list': return 'list';
    case 'carousel': return 'carousel';
    default: return undefined;
  }
}
