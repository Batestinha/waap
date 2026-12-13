import type { FlowDefinition, FlowState, FlowStep, FlowInputResolution, FlowNavigationCheckpoint, FlowSavedAnswer } from './flow-types';
import { answerFlowFormField, validateFlowForm, type FlowFormAnswers } from './flow-form';
import type { TranslateFn } from './i18n';
import type { NormalizedMessage } from './transport';
import { matchesChoiceReplyAlias, parseChoiceReply, renderChoiceReplyError } from './choice-parser';
import { resolveFlowMenu } from './flow-engine';

export function canNavigateBack(state: FlowState): boolean {
  return Boolean(state.navigationStack?.some(entry => !entry.automatic));
}

const SAVED_ANSWERS_KEY = '__coreFlowSavedAnswers';
export const FLOW_NAVIGATION_OPTION_IDS = {
  back: 'core-flow-control-back', skip: 'core-flow-control-skip', keep: 'core-flow-control-keep'
} as const;

export function initializeFlowNavigationData(definition: FlowDefinition, data: Record<string, unknown>): Record<string, unknown> {
  if (!definition.navigationControls && !Object.values(definition.steps).some(step => step.navigation)) return data;
  const saved = Object.fromEntries(Object.values(definition.steps)
    .filter(step => step.navigation?.keep)
    .map(step => [step.id, structuredClone(step.navigation!.keep!)]));
  return { ...data, [SAVED_ANSWERS_KEY]: saved };
}

export function flowSavedAnswer(step: FlowStep, state: FlowState): FlowSavedAnswer | undefined {
  if (!step.navigation?.keep) return undefined;
  const saved = state.data[SAVED_ANSWERS_KEY] as Record<string, FlowSavedAnswer> | undefined;
  return saved && Object.hasOwn(saved, step.id) ? saved[step.id] : step.navigation.keep;
}

export function flowNavigationInput(definition: FlowDefinition, step: FlowStep, input: string): 'skip' | 'keep' | undefined {
  const normalized = input.trim();
  if (normalized.toLowerCase() === '/skip') return 'skip';
  if (normalized.toLowerCase() === '/keep') return 'keep';
  if (normalized === '=' && (definition.navigationControls || step.navigation)) return 'keep';
  if (step.navigation?.skip !== 'unreserved-symbols' || !isSymbolOnlyFlowInput(normalized)) return undefined;
  const normalize = (value: string) => value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
  const claimed = step.kind === 'choice' && step.options?.some(option =>
    normalize(option.label) === normalize(normalized) || matchesChoiceReplyAlias(normalized, option));
  return claimed ? undefined : 'skip';
}

export function flowNavigationHelp(_step: FlowStep, _state: FlowState, _t: TranslateFn): string {
  return '';
}

function resolveNavigationInput(
  definition: FlowDefinition, state: FlowState, step: FlowStep, input: string,
  control: 'skip' | 'keep', message?: NormalizedMessage,
  resolved?: { provided: true; value: ReturnType<NonNullable<FlowStep['resolveInput']>> }
): FlowInputResolution {
  const savedAnswer = flowSavedAnswer(step, state);
  if (control === 'skip' ? !step.navigation?.skip : !savedAnswer) {
    return { status: 'error', state, reply: definition.t(`core.flow.${control}Unavailable`) };
  }
  const args = { definition, state, step, input, message };
  const resolution = resolved?.provided ? resolved.value : control === 'skip'
    ? step.resolveSkippedInput?.(args)
    : step.resolveKeptInput ? step.resolveKeptInput({ ...args, savedAnswer: savedAnswer! })
    : typeof savedAnswer!.value === 'string' ? step.resolveInput?.({ ...args, input: savedAnswer!.value }) : undefined;
  if (resolution?.status === 'error') return { status: 'error', state: preserveInitialPromptDelivery(state, resolution.state ?? state), reply: resolution.reply };
  const value = resolution?.status === 'use-value' ? resolution.value
    : control === 'keep' ? structuredClone(savedAnswer!.value) : step.kind === 'choice' ? [] : null;
  return recordStepAndAdvance(definition, state, step, value);
}

export function resolveFlowStepInput(
  definition: FlowDefinition,
  state: FlowState,
  input: string,
  message?: NormalizedMessage,
  asyncStepResolution?: {
    provided: true;
    value: ReturnType<NonNullable<FlowStep['resolveInput']>>;
  }
): FlowInputResolution {
  const rawStep = definition.steps[state.currentStepId];
  if (!rawStep) {
    return { status: 'error', state, reply: definition.t('core.flow.unknownStep', { stepId: state.currentStepId }) };
  }
  const step = flowStepForState(rawStep, state);

  const normalized = input.trim();
  const lowered = normalized.toLowerCase();
  if (isFlowCancelCommand(lowered)) {
    return { status: 'cancelled', state, reply: definition.t('core.flow.cancelled') };
  }
  if (isFlowBackCommand(lowered)) {
    const draft = state.formDraft;
    if (step.kind === 'form' && draft?.stepId === step.id && draft.mode === 'text' && draft.cursor > 0) {
      return { status: 'continue', nextStep: step, state: { ...state, formDraft: { ...draft, cursor: draft.cursor - 1 } } };
    }
    return { status: 'back', state };
  }

  if (step.privateOnly && message?.context === 'group') {
    return { status: 'error', state, reply: definition.t('core.flow.privateOnly') };
  }
  if (step.groupOnly && message?.context === 'private') {
    return { status: 'error', state, reply: definition.t('core.flow.groupOnly') };
  }

  if (step.kind === 'form') {
    const draft = state.formDraft;
    if (draft?.stepId !== step.id || draft.mode !== 'text')
      return { status: 'error', state, reply: definition.t('core.flow.form.invalid') };
    const answers = answerFlowFormField(draft, normalized);
    if (!answers) return { status: 'error', state, reply: definition.t('core.flow.form.invalid') };
    if (draft.cursor + 1 >= draft.fields.length)
      return resolveFlowFormSubmission(definition, state, step, answers);
    return { status: 'continue', nextStep: step, state: { ...state, formDraft: { ...draft, cursor: draft.cursor + 1, answers } } };
  }
  const navigation = flowNavigationInput(definition, step, normalized);
  if (navigation) return resolveNavigationInput(definition, state, step, normalized, navigation, message, asyncStepResolution);

  const choiceAlias = step.kind === 'choice' && step.options?.some((option) => matchesChoiceReplyAlias(normalized, option));
  if (step.skipOnSymbolInput && isSymbolOnlyFlowInput(normalized) && !choiceAlias) {
    const skipResolution = step.resolveSkippedInput?.({ definition, state, step, input: normalized, message });
    if (skipResolution?.status === 'error') {
      return {
        status: 'error',
        state: preserveInitialPromptDelivery(state, skipResolution.state ?? state),
        reply: skipResolution.reply
      };
    }
    if (skipResolution?.status === 'use-value') {
      return recordStepAndAdvance(definition, state, step, skipResolution.value);
    }
    return recordStepAndAdvance(definition, state, step, step.kind === 'choice' ? [] : null);
  }

  if (step.kind === 'choice') {
    const options = step.options ?? [];
    const parsed = parseChoiceReply(normalized, {
      options: options.map((option, index) => ({
        label: option.label,
        number: index + 1,
        ...(option.replyAliases?.length ? { replyAliases: option.replyAliases } : {}),
        ...(option.exclusive ? { exclusive: true as const } : {})
      })),
      minSelections: step.minSelections,
      maxSelections: step.maxSelections ?? 1
    });
    if (!parsed.ok) {
      return { status: 'error', state, reply: renderChoiceReplyError(parsed.error, definition.t) };
    }
    const values = parsed.selections.map((selection) => options[selection - 1]?.value);
    return recordStepAndAdvance(definition, state, step, values);
  }

  if (step.kind === 'confirmation') {
    if (normalized !== 'CONFIRM') {
      return {
        status: 'error',
        state,
        reply: definition.t(canNavigateBack(state)
          ? 'core.flow.confirmRequiredWithBack'
          : 'core.flow.confirmRequired')
      };
    }
    return recordStepAndAdvance(definition, state, step, true);
  }

  const stepResolution = asyncStepResolution?.provided
    ? asyncStepResolution.value
    : step.resolveInput?.({ definition, state, step, input: normalized, message });
  if (stepResolution?.status === 'error') {
    if (stepResolution.reprompt) return continueToStep(definition, preserveInitialPromptDelivery(state, stepResolution.state ?? state), step.id);
    return {
      status: 'error',
      state: preserveInitialPromptDelivery(state, stepResolution.state ?? state),
      reply: stepResolution.reply
    };
  }
  if (stepResolution?.status === 'use-value') {
    return recordStepAndAdvance(definition, state, step, stepResolution.value);
  }

  return recordStepAndAdvance(definition, state, step, normalized);
}

export async function resolveFlowStepInputForEngine(
  definition: FlowDefinition,
  state: FlowState,
  input: string,
  message?: NormalizedMessage
): Promise<FlowInputResolution> {
  const rawStep = definition.steps[state.currentStepId];
  const step = rawStep ? flowStepForState(rawStep, state) : undefined;
  const control = step ? flowNavigationInput(definition, step, input) : undefined;
  const savedAnswer = step ? flowSavedAnswer(step, state) : undefined;
  if (control === 'keep' && savedAnswer && step
    && !(step.privateOnly && message?.context === 'group') && !(step.groupOnly && message?.context === 'private')) {
    const args = { definition, state, step, input: input.trim(), message, savedAnswer };
    if (step.resolveKeptInputAsync) {
      return resolveFlowStepInput(definition, state, input, message, { provided: true, value: await step.resolveKeptInputAsync(args) });
    }
    if (!step.resolveKeptInput && typeof savedAnswer.value === 'string' && step.resolveInputAsync) {
      return resolveFlowStepInput(definition, state, input, message, { provided: true, value: await step.resolveInputAsync({ ...args, input: savedAnswer.value }) });
    }
  }
  if (control) return resolveFlowStepInput(definition, state, input, message);
  if (!step?.resolveInputAsync) {
    return resolveFlowStepInput(definition, state, input, message);
  }
  const normalized = input.trim();
  const lowered = normalized.toLowerCase();
  if (
    isFlowCancelCommand(lowered)
    || isFlowBackCommand(lowered)
    || step.kind === 'choice'
    || step.kind === 'confirmation'
    || step.kind === 'form'
    || (step.privateOnly && message?.context === 'group')
    || (step.groupOnly && message?.context === 'private')
    || (step.skipOnSymbolInput && isSymbolOnlyFlowInput(normalized))
  ) {
    return resolveFlowStepInput(definition, state, input, message);
  }
  const resolution = await step.resolveInputAsync({
    definition,
    state,
    step,
    input: normalized,
    message
  });
  return resolveFlowStepInput(definition, state, input, message, {
    provided: true,
    value: resolution
  });
}

export function isSymbolOnlyFlowInput(input: string): boolean {
  return input.length > 0 && !/[\p{L}\p{N}]/u.test(input);
}

export function resolveChoiceControlInput(
  definition: FlowDefinition,
  state: FlowState,
  input: string
): FlowInputResolution | undefined {
  const normalized = input.trim().toLowerCase();
  if (isFlowCancelCommand(normalized)) {
    return { status: 'cancelled', state, reply: definition.t('core.flow.cancelled') };
  }
  if (isFlowBackCommand(normalized)) {
    return { status: 'back', state };
  }
  return undefined;
}

export function resolveFlowFormSubmission(
  definition: FlowDefinition, state: FlowState, step: FlowStep, raw: FlowFormAnswers
): FlowInputResolution {
  const fields = state.formDraft?.fields ?? step.fields;
  const answers = fields && validateFlowForm(fields, raw);
  if (!answers) return { status: 'error', state, reply: definition.t('core.flow.form.invalid') };
  return recordStepAndAdvance(definition, state, step, answers);
}

export function recordStepAndAdvance(
  definition: FlowDefinition,
  state: FlowState,
  step: FlowStep,
  value: unknown
): FlowInputResolution {
  const answeredData = { ...state.data, [step.id]: value };
  const nextStepId = step.nextStepIdForState
    ? step.nextStepIdForState({ ...state, data: answeredData })
    : nextStepIdFor(step, value);
  const priorValuePresent = Object.prototype.hasOwnProperty.call(state.data, step.id);
  const checkpoint: FlowNavigationCheckpoint = {
    stepId: step.id,
    priorValuePresent,
    ...(priorValuePresent ? { priorValue: state.data[step.id] } : {})
  };
  const nextState = preserveInitialPromptDelivery(state, {
    currentStepId: nextStepId ?? step.id,
    history: [...state.history, step.id],
    data: answeredData,
    navigationStack: [...(state.navigationStack ?? []), checkpoint]
  });

  if (!nextStepId) {
    return {
      status: 'complete',
      state: nextState,
      reply: definition.completionReply === false ? '' : definition.completionReply ?? definition.t('core.flow.complete')
    };
  }

  return continueToStep(definition, nextState, nextStepId);
}

export function preserveInitialPromptDelivery(previous: FlowState, next: FlowState): FlowState {
  return previous.initialPromptDelivery
    ? { ...next, initialPromptDelivery: previous.initialPromptDelivery }
    : next;
}

export function nextStepIdFor(step: FlowStep, value: unknown): string | undefined {
  const valueMap = step.nextStepIdByValue;
  if (!valueMap) {
    return step.nextStepId;
  }
  const key = flowValueKey(value);
  return key !== undefined ? valueMap[key] ?? step.nextStepId : step.nextStepId;
}

export function flowValueKey(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    return value.length === 1 ? flowValueKey(value[0]) : undefined;
  }
  if (value === null || value === undefined) {
    return undefined;
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return undefined;
}

export function continueToStep(definition: FlowDefinition, state: FlowState, stepId: string): FlowInputResolution {
  const destination = resolveFlowMenuStep(definition, state, stepId);
  const rawNextStep = definition.steps[destination];
  if (!rawNextStep) {
    return { status: 'error', state, reply: definition.t('core.flow.unknownNextStep', { stepId }) };
  }
  const nextState = destination === state.currentStepId ? state : { ...state, currentStepId: destination };
  return {
    status: 'continue',
    state: nextState,
    nextStep: flowStepForState(rawNextStep, nextState)
  };
}

export function resolveFlowMenuStep(definition: FlowDefinition, state: FlowState, start = state.currentStepId): string {
  return resolveFlowMenu(start, (id) => {
    const raw = definition.steps[id];
    if (raw?.kind !== 'choice' || raw.navigation?.singleOption !== 'open-submenu') return [];
    const step = flowStepForState(raw, { ...state, currentStepId: id });
    if (step.navigation?.skip || step.navigation?.keep || step.skipOnSymbolInput
      || step.privateOnly || step.groupOnly || definition.scopeDisambiguation?.stepId === id
      || (step.minSelections ?? 1) !== 1 || (step.maxSelections ?? 1) !== 1
      || step.nextStepIdForState || step.resolveInput || step.resolveInputAsync) return [];
    return (step.options ?? []).map(option => {
      const target = nextStepIdFor(step, option.value);
      return target && Object.hasOwn(definition.steps, target) ? target : id;
    });
  });
}

export function flowStepForState(step: FlowStep, state: FlowState): FlowStep {
  const options = step.optionsForState?.(state);
  const maxSelections = step.maxSelectionsForState?.(state);
  return options || maxSelections !== undefined
    ? {
        ...step,
        ...(options ? { options } : {}),
        ...(maxSelections !== undefined ? { maxSelections } : {})
      }
    : step;
}

export function isFlowCancelCommand(input: string): boolean {
  return input === '/cancel' || input === '/stop';
}

export function isFlowBackCommand(input: string): boolean {
  return input === '/back';
}

/** Traverse deterministic steps using the ordinary answer reducer. A cycle stays interactive. */
export async function enterFlowSteps(definition: FlowDefinition, initial: FlowState,
  selected?: (step: FlowStep, label: string) => void): Promise<FlowState> {
  const visited = new Set<string>();
  let state = initial;
  while (!visited.has(state.currentStepId)) {
    const raw = definition.steps[state.currentStepId];
    if (!raw?.automaticAnswer) break;
    const step = flowStepForState(raw, state);
    if (step.navigation?.keep || step.navigation?.skip || step.skipOnSymbolInput ||
        step.groupOnly || step.privateOnly || definition.scopeDisambiguation?.stepId === step.id) break;
    visited.add(step.id);
    const answer = await raw.automaticAnswer(state);
    if (!answer) break;
    const next = recordStepAndAdvance(definition, state, step, answer.value);
    if (next.status !== 'continue' || visited.has(next.state.currentStepId)) break;
    const checkpoint = next.state.navigationStack!.at(-1)!;
    checkpoint.automatic = true;
    selected?.(step, answer.label);
    state = next.state;
  }
  return state;
}

/** All visible controls count against a native field's ten slots. */
export function flowMenuPage(total: number, controls: number, requested: number) {
  const capacity = 10 - controls;
  if (capacity < 3 || total <= capacity) return { index: 0, pages: 1, start: 0, end: total };
  // Each interior page has two arrows. First and last can each fit one more item.
  const pages = Math.ceil((total - 2) / (capacity - 2));
  const index = Number.isSafeInteger(requested) && requested >= 0 && requested < pages ? requested : 0;
  const start = index ? 1 + index * (capacity - 2) : 0;
  const end = index === pages - 1 ? total : 1 + (index + 1) * (capacity - 2);
  return { index, pages, start, end };
}
