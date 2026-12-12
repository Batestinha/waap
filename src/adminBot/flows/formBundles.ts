import { z } from 'zod';
import type { FlowDefinition, FlowInputResolution, FlowState, FlowStep } from './flowTypes';
import {
  flowSavedAnswer,
  flowStepForState,
  recordStepAndAdvance,
  resolveFlowStepInputForEngine
} from '../../../packages/plugin-sdk/src/flow-input';
import { flowFormFieldsSchema, type FlowFormAnswers, type FlowFormField } from '../../../packages/plugin-sdk/src/flow-form';
import type { TranslateFn } from '../../../packages/plugin-sdk/src/i18n';

/**
 * Engine-chosen forms. When several questions in a row would be asked whatever the person answers, the engine
 * sends them as one native form, then applies the answers one step at a time exactly as taps would be applied.
 *
 * - At send time a dry run follows the possible answers to the fields so far: every option of a single choice, and
 *   each option alone plus all of them together for a multiple choice. A step joins the form only if every one of
 *   those leads to it and it reads the same under all of them.
 * - At submit time each answer is applied only while the flow is at that step and the step still reads exactly as
 *   it was shown. Otherwise, and at the first missing required answer, the rest is asked one question at a time.
 *
 * The submit-time check alone guarantees that every answer used was given to the question the flow would have asked
 * at that moment; the dry run only keeps such re-asked questions rare. The state lives in flow data, which older
 * engines ignore, so a rollback leaves sessions readable.
 */

export const FORM_BUNDLE_DATA_KEY = '__coreFormBundle';
export const ASK_ALONE_DATA_KEY = '__coreAskAlone';
const MAX_FIELDS = 20;
const MAX_STATES = 1000;

const bundleSchema = z.object({
  deliveryKey: z.string().min(1),
  stepIds: z.array(z.string().min(1)).max(MAX_FIELDS),
  fields: z.union([flowFormFieldsSchema, z.array(z.never()).length(0)]),
  shown: z.array(z.string())
}).strict();

export type FormBundle = z.infer<typeof bundleSchema>;
/** The step's Skip or Keep control, applied exactly as tapping it would be. */
type Control = 'skip' | 'keep';
type Answer = { kind: 'control'; control: Control } | { kind: 'choose'; indices: number[] };
/**
 * Keep is a choice of its own, labelled as the one-question list labels it: WhatsApp on Android won't submit a
 * blank field. Skip is the optional field's Skip choice, which the form encoder adds and reads back as blank.
 */
const KEEP_CHOICE_ID = 'keep-answer';

interface RenderedField {
  field: FlowFormField;
  /** Everything the person sees for this question, compared when the answer is applied. */
  key: string;
  values: unknown[];
  exclusive: boolean[];
  minSelections: number;
  maxSelections: number;
  controls: Control[];
}

/** The form decision recorded for this delivery: a bundle of two or more steps, an empty bundle for none, or nothing yet. */
export function recordedFormBundle(state: FlowState, deliveryKey: string | undefined): FormBundle | undefined {
  const parsed = bundleSchema.safeParse(state.data[FORM_BUNDLE_DATA_KEY]);
  return parsed.success && deliveryKey && parsed.data.deliveryKey === deliveryKey ? parsed.data : undefined;
}

/** The form this delivery sends, if any. */
export function currentFormBundle(state: FlowState, deliveryKey: string | undefined): FormBundle | undefined {
  const bundle = recordedFormBundle(state, deliveryKey);
  return bundle && bundle.stepIds.length >= 2 && bundle.stepIds[0] === state.currentStepId ? bundle : undefined;
}

/** Drops the form; the listed steps are then asked one at a time for the rest of the session. */
export function withoutFormBundle(state: FlowState, askAlone: readonly string[] = []): FlowState {
  const { [FORM_BUNDLE_DATA_KEY]: _bundle, ...data } = state.data;
  const alone = [...new Set([...askAloneSteps(state), ...askAlone])];
  return { ...state, data: alone.length ? { ...data, [ASK_ALONE_DATA_KEY]: alone } : data };
}

function askAloneSteps(state: FlowState): string[] {
  const value = state.data[ASK_ALONE_DATA_KEY];
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function renderField(raw: FlowStep, state: FlowState, index: number, t: TranslateFn): RenderedField | undefined {
  if (raw.kind !== 'choice' || raw.carousel || raw.introduction || raw.promptMessageForState || raw.mentionedWidsForState
    || raw.promptSendOptionsForState || raw.resolveInputAsync || raw.resolveKeptInputAsync) return undefined;
  const step = flowStepForState(raw, state);
  const options = step.options ?? [];
  if (options.length < 1 || options.length > 10
    || options.some((option) => option.imageId || !option.label.trim() || option.label.trim().length > 100)) return undefined;
  const label = (step.promptForState?.(state) ?? step.prompt).trim();
  if (!label || label.length > 200) return undefined;
  const saved = flowSavedAnswer(step, state);
  const skip = Boolean(step.navigation?.skip);
  const controls: Control[] = [...(saved ? ['keep' as const] : []), ...(skip ? ['skip' as const] : [])];
  if (options.length + controls.length > 10) return undefined;
  const minSelections = step.minSelections ?? 1;
  const maxSelections = Math.min(step.maxSelections ?? 1, options.length);
  if (minSelections < 1 || maxSelections < minSelections) return undefined;
  const keepLabel = saved ? t('core.flow.keepChoice', { current: saved.label }).trim() : '';
  const field: FlowFormField = {
    id: `f${index + 1}`,
    label,
    required: !skip,
    multiple: maxSelections > 1,
    choices: [
      ...options.map((option, i) => ({ id: `c${i + 1}`, title: option.label.trim() })),
      ...(saved ? [{ id: KEEP_CHOICE_ID, title: keepLabel.length > 100 ? keepLabel.slice(0, 99) + '…' : keepLabel }] : [])
    ]
  };
  return {
    field,
    key: JSON.stringify([label, field.choices.map((choice) => choice.title), controls, minSelections, maxSelections]),
    values: options.map((option) => option.value),
    exclusive: options.map((option) => option.exclusive === true),
    minSelections,
    maxSelections,
    controls
  };
}

function possibleAnswers(rendered: RenderedField): Answer[] {
  const answers: Answer[] = rendered.values.map((_value, index) => ({ kind: 'choose', indices: [index] }));
  if (rendered.field.multiple) {
    const together = rendered.exclusive.flatMap((exclusive, index) => (exclusive ? [] : [index])).slice(0, rendered.maxSelections);
    if (together.length > 1) answers.push({ kind: 'choose', indices: together });
  }
  answers.push(...rendered.controls.map((control) => ({ kind: 'control' as const, control })));
  return answers;
}

/** Applies one answer the way a tap would: the same transitions, values and navigation checkpoints. */
async function applyAnswer(definition: FlowDefinition, state: FlowState, raw: FlowStep, rendered: RenderedField,
  answer: Answer): Promise<FlowInputResolution> {
  const step = flowStepForState(raw, state);
  if (answer.kind === 'control') return resolveFlowStepInputForEngine(definition, state, '/' + answer.control);
  const values = answer.indices.map((index) => rendered.values[index]).filter((value) => value !== undefined);
  return recordStepAndAdvance(definition, state, step, values);
}

function stateKey(state: FlowState): string {
  return JSON.stringify([state.currentStepId, state.data]);
}

/** The steps from the current one that can share one native form, or undefined when fewer than two can. */
export async function planFormBundle(definition: FlowDefinition, state: FlowState): Promise<Omit<FormBundle, 'deliveryKey'> | undefined> {
  const alone = new Set(askAloneSteps(state));
  const stepIds: string[] = [];
  const fields: FlowFormField[] = [];
  const shown: string[] = [];
  let states = [state];
  let stepId = state.currentStepId;
  try {
    while (fields.length < MAX_FIELDS) {
      const raw = definition.steps[stepId];
      if (!raw || alone.has(stepId) || stepIds.includes(stepId)) break;
      const rendered = states.map((candidate) => renderField(raw, candidate, fields.length, definition.t));
      const first = rendered[0];
      if (!first || rendered.some((entry) => entry?.key !== first.key)) break;
      stepIds.push(stepId);
      fields.push(first.field);
      shown.push(first.key);
      // Which step follows a multiple selection can depend on the whole combination: it ends the form.
      if (first.field.multiple && (raw.nextStepIdForState || raw.nextStepIdByValue)) break;
      const next = new Map<string, FlowState>();
      let ended = false;
      for (const [index, candidate] of states.entries()) {
        const field = rendered[index]!;
        for (const answer of possibleAnswers(field)) {
          const result = await applyAnswer(definition, candidate, raw, field, answer);
          if (result.status !== 'continue') ended = true;
          else next.set(stateKey(result.state), result.state);
        }
      }
      const following = new Set([...next.values()].map((candidate) => candidate.currentStepId));
      if (ended || following.size !== 1 || next.size > MAX_STATES) break;
      states = [...next.values()];
      stepId = [...following][0]!;
    }
  } catch {
    // A plugin function that throws during the dry run ends the form at the questions found so far.
  }
  return fields.length >= 2 ? { stepIds, fields: flowFormFieldsSchema.parse(fields), shown } : undefined;
}

function readAnswer(rendered: RenderedField, raw: string | string[] | undefined): Answer | undefined {
  // Blank is the Skip choice, read back by the form encoder, or a field WhatsApp Web let through empty.
  if (raw === undefined || raw === '' || (Array.isArray(raw) && raw.length === 0)) {
    return rendered.controls.includes('skip') ? { kind: 'control', control: 'skip' } : undefined;
  }
  const ids = Array.isArray(raw) ? raw : [raw];
  if (!rendered.field.multiple && ids.length !== 1) return undefined;
  if (ids.includes(KEEP_CHOICE_ID)) return ids.length === 1 && rendered.controls.includes('keep') ? { kind: 'control', control: 'keep' } : undefined;
  const indices = ids.map((id) => rendered.field.choices.findIndex((choice) => choice.id === id));
  if (indices.some((index) => index < 0 || index >= rendered.values.length) || new Set(indices).size !== indices.length) return undefined;
  if (indices.length < rendered.minSelections || indices.length > rendered.maxSelections) return undefined;
  if (indices.length > 1 && indices.some((index) => rendered.exclusive[index])) return undefined;
  return { kind: 'choose', indices };
}

/**
 * Applies a submitted form in order. It stops at the first answer that is missing, invalid, or no longer for the
 * question shown, and continues from that step one question at a time; later answers are discarded.
 */
export async function replayFormBundle(definition: FlowDefinition, state: FlowState, bundle: FormBundle,
  answers: FlowFormAnswers): Promise<FlowInputResolution> {
  let current = withoutFormBundle(state);
  let last: FlowInputResolution | undefined;
  for (const [index, stepId] of bundle.stepIds.entries()) {
    const stop = (): FlowInputResolution => {
      const next = withoutFormBundle(current, bundle.stepIds.slice(index));
      const nextStep = definition.steps[next.currentStepId];
      return nextStep
        ? { status: 'continue', state: next, nextStep }
        : { status: 'error', state: next, reply: definition.t('core.flow.unknownNextStep', { stepId: next.currentStepId }) };
    };
    const raw = definition.steps[stepId];
    if (!raw || current.currentStepId !== stepId) return stop();
    const rendered = renderField(raw, current, index, definition.t);
    if (!rendered || rendered.key !== bundle.shown[index]) return stop();
    const answer = readAnswer(rendered, Object.hasOwn(answers, rendered.field.id) ? answers[rendered.field.id] : undefined);
    if (!answer) return stop();
    const result = await applyAnswer(definition, current, raw, rendered, answer);
    if (result.status === 'error') return stop();
    if (result.status !== 'continue') return result;
    current = result.state;
    last = result;
  }
  return last ?? { status: 'continue', state: current, nextStep: definition.steps[current.currentStepId]! };
}
