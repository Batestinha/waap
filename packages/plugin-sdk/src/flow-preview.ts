import type { FlowDefinition, FlowState, FlowStep } from './flow-types';
import { resolveFlowStepInput, flowNavigationHelp, initializeFlowNavigationData, resolveFlowMenuStep } from './flow-input';
import { flowFormFieldsSchema, formFieldPrompt } from './flow-form';
import type { TranslateFn } from './i18n';

/** Runs only the pure reducer. It never creates sessions, dispatches completion handlers or sends messages. */
export function previewAssistantFlow(definition: FlowDefinition, answers: Record<string, string> = {}, initialData: Record<string, unknown> = {}) {
  let state: FlowState = { currentStepId: definition.initialStepId, history: [], data: initializeFlowNavigationData(definition, initialData) };
  state.currentStepId = resolveFlowMenuStep(definition, state);
  const fields: { field: string; question: string; kind: string; options: string[] }[] = [];
  for (let count = 0; count < 128; count += 1) {
    const step = definition.steps[state.currentStepId];
    if (!step) throw new Error('Flow preview encountered an unknown step');
    if (step.kind === 'form' && state.formDraft?.stepId !== step.id) {
      state = { ...state, formDraft: { stepId: step.id, fields: flowFormFieldsSchema.parse(step.fields), mode: 'text', cursor: 0, answers: {} } };
    }
    const described = describe(step, state, definition.t);
    fields.push(described);
    const answer = answers[described.field];
    if (answer === undefined) return { complete: false, fields, current: described, availableFields: Object.values(definition.steps).map((step) => describe(step, state, definition.t)) };
    if (step.resolveInputAsync || step.resolveKeptInputAsync) return { complete: false, fields, current: described, requiresExternalInput: true };
    const resolution = resolveFlowStepInput(definition, state, answer);
    if (resolution.status === 'error') return { complete: false, fields, current: described, error: resolution.reply };
    if (resolution.status === 'complete') return { complete: true, fields, reply: resolution.reply };
    if (resolution.status !== 'continue') return { complete: false, fields, error: 'A preview cannot cancel or navigate backwards' };
    state = resolution.state;
  }
  throw new Error('Flow preview exceeded its step limit');
}

function describe(step: FlowStep, state: FlowState, t: TranslateFn) {
  if (step.kind === 'form') {
    const fields = flowFormFieldsSchema.parse(step.fields);
    const draft = state.formDraft?.stepId === step.id ? state.formDraft : { stepId: step.id, fields, cursor: 0, answers: {}, mode: 'text' as const };
    const field = draft.fields[draft.cursor]!;
    return { field: `${step.id}.${field.id}`, kind: step.kind, question: [step.prompt, formFieldPrompt(draft, t)].join('\n\n'), options: field.choices.map(option => option.title), fields };
  }
  let question = step.prompt;
  let options = step.options ?? [];
  try { question = step.promptForState?.(state) ?? question; options = step.optionsForState?.(state) ?? options; } catch { /* Later branches may require an earlier answer. */ }
  return { field: step.id, question: [question, flowNavigationHelp(step, state, t)].filter(Boolean).join('\n\n'), kind: step.kind, options: options.map((option) => option.label) };
}
