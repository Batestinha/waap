import { z } from 'zod';

/** A clarifying question's likely answers: short labels WABP shows as buttons, a list or numbered text. */
export const ASSISTANT_CLARIFY_OPTION_MAX_CHARACTERS = 60;
export const ASSISTANT_CLARIFY_QUESTION_MAX_CHARACTERS = 200;
export const ASSISTANT_CLARIFY_IMAGE_ID_MAX_CHARACTERS = 200;
export const assistantClarifyOptionsSchema = z.array(z.string().trim().min(1).max(ASSISTANT_CLARIFY_OPTION_MAX_CHARACTERS))
  .min(2).max(10).refine((options) => new Set(options.map((option) => option.toLocaleLowerCase())).size === options.length);

/** An image message from the conversation for each likely answer, in order: WABP may show the answers as a carousel. */
export const assistantClarifyOptionImagesSchema = z.array(z.string().trim().min(1).max(ASSISTANT_CLARIFY_IMAGE_ID_MAX_CHARACTERS))
  .min(2).max(10).refine((ids) => new Set(ids).size === ids.length);

/** Several questions with likely answers asked at once: WABP may show them as one form. */
export const assistantClarifyQuestionsSchema = z.array(z.object({
  question: z.string().trim().min(1).max(ASSISTANT_CLARIFY_QUESTION_MAX_CHARACTERS),
  options: assistantClarifyOptionsSchema
}).strict()).min(2).max(5)
  .refine((questions) => new Set(questions.map((entry) => entry.question.toLocaleLowerCase())).size === questions.length);

export type AssistantClarifyQuestion = z.infer<typeof assistantClarifyQuestionsSchema>[number];

/** What a clarifying question offers besides its text. */
export interface AssistantClarifyAsk {
  options?: readonly string[] | undefined;
  optionImages?: readonly string[] | undefined;
  questions?: readonly AssistantClarifyQuestion[] | undefined;
}

/** One form field a question became; every field may be left blank, so a partial answer still arrives. */
export interface AssistantClarifyFormField {
  id: string;
  label: string;
  required: false;
  multiple: false;
  choices: Array<{ id: string; title: string }>;
}

/** Questions WABP can show as one form: each leaves room for the Skip choice WABP adds to a field that may stay blank. */
export function assistantClarifyQuestionsFitForm(questions: readonly AssistantClarifyQuestion[]): boolean {
  return questions.length >= 2 && questions.every((entry) => entry.options.length <= 9);
}

export function assistantClarifyFormFields(questions: readonly AssistantClarifyQuestion[]): AssistantClarifyFormField[] {
  return questions.map((entry, index) => ({
    id: `q${index + 1}`,
    label: entry.question,
    required: false,
    multiple: false,
    choices: entry.options.map((title, option) => ({ id: `q${index + 1}o${option + 1}`, title }))
  }));
}

/** A submitted form as the assistant reads it: each question with the answer given, or that it was left blank. */
export function assistantClarifyFormAnswerText(
  fields: readonly AssistantClarifyFormField[],
  answers: Readonly<Record<string, string | string[]>>,
  blank = '—'
): string {
  return fields.map((field) => {
    const value = answers[field.id];
    const chosen = (Array.isArray(value) ? value : value === undefined ? [] : [value])
      // Only the field's own choices count: WABP's Skip choice and unknown IDs read as blank.
      .flatMap((id) => field.choices.filter((choice) => choice.id === id).map((choice) => choice.title));
    return `${field.label}: ${chosen.length ? chosen.join(', ') : blank}`;
  }).join('\n');
}

/** Several questions as one text message, each with its likely answers, for where no form can be shown. */
export function assistantClarifyQuestionsText(questions: readonly AssistantClarifyQuestion[]): string {
  return questions.map((entry, index) => `${index + 1}. ${entry.question}\n${entry.options.map((option) => `• ${option}`).join('\n')}`)
    .join('\n\n');
}

/**
 * A clarifying question sent as text (a group, or where no choice or form could be shown): its likely answers follow
 * it, one per line, and several questions are listed each with theirs. Every path that sends the reply uses this, so
 * the answers the model offered are never dropped.
 */
export function assistantClarifyReplyText(text: string, result: { kind: string } & AssistantClarifyAsk): string {
  if (result.kind !== 'clarify' || !text.trim()) return text;
  if (result.questions?.length) return `${text}\n\n${assistantClarifyQuestionsText(result.questions)}`;
  if (!result.options?.length) return text;
  return `${text}\n\n${result.options.map((option) => `• ${option}`).join('\n')}`;
}
