import type { FlowDefinition, FlowState, FlowStep } from './flow-types';
import { resolveFlowStepInput } from './flow-input';

/** Runs only the pure reducer. It never creates sessions, dispatches completion handlers or sends messages. */
export function previewAssistantFlow(definition: FlowDefinition, answers: Record<string, string> = {}, initialData: Record<string, unknown> = {}) {
  let state: FlowState = { currentStepId: definition.initialStepId, history: [], data: initialData };
  const fields: { field: string; question: string; kind: string; options: string[] }[] = [];
  for (let count = 0; count < 128; count += 1) {
    const step = definition.steps[state.currentStepId];
    if (!step) throw new Error('Flow preview encountered an unknown step');
    const described = describe(step, state);
    fields.push(described);
    const answer = answers[step.id];
    if (answer === undefined) return { complete: false, fields, current: described, availableFields: Object.values(definition.steps).map((step) => describe(step, state)) };
    if (step.resolveInputAsync) return { complete: false, fields, current: described, requiresExternalInput: true };
    const resolution = resolveFlowStepInput(definition, state, answer);
    if (resolution.status === 'error') return { complete: false, fields, current: described, error: resolution.reply };
    if (resolution.status === 'complete') return { complete: true, fields, reply: resolution.reply };
    if (resolution.status !== 'continue') return { complete: false, fields, error: 'A preview cannot cancel or navigate backwards' };
    state = resolution.state;
  }
  throw new Error('Flow preview exceeded its step limit');
}

function describe(step: FlowStep, state: FlowState) {
  let question = step.prompt;
  let options = step.options ?? [];
  try { question = step.promptForState?.(state) ?? question; options = step.optionsForState?.(state) ?? options; } catch { /* Later branches may require an earlier answer. */ }
  return { field: step.id, question, kind: step.kind, options: options.map((option) => option.label) };
}
