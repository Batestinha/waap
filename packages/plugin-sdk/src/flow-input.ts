import type { FlowDefinition, FlowState, FlowStep, FlowInputResolution, FlowNavigationCheckpoint } from './flow-types';
import type { NormalizedMessage } from './transport';
import { matchesChoiceReplyAlias, parseChoiceReply, renderChoiceReplyError } from './choice-parser';

export function canNavigateBack(state: FlowState): boolean {
  return (state.navigationStack?.length ?? 0) > 0;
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
    return { status: 'back', state };
  }

  if (step.privateOnly && message?.context === 'group') {
    return { status: 'error', state, reply: definition.t('core.flow.privateOnly') };
  }
  if (step.groupOnly && message?.context === 'private') {
    return { status: 'error', state, reply: definition.t('core.flow.groupOnly') };
  }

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
  const rawNextStep = definition.steps[stepId];
  if (!rawNextStep) {
    return { status: 'error', state, reply: definition.t('core.flow.unknownNextStep', { stepId }) };
  }
  const nextStep = flowStepForState(rawNextStep, state);
  return {
    status: 'continue',
    state,
    nextStep
  };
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
