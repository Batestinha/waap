import type {
  FlowDefinition,
  FlowScopeChoice,
  FlowScopeDisambiguation,
  FlowScopeSelection,
  FlowState
} from './flowTypes';

export interface FlowScopeDisambiguationInput {
  stepId?: string | undefined;
  prompt: string;
  promptForState?: ((state: FlowState) => string) | undefined;
  choicesForState(state: FlowState): FlowScopeChoice[];
  selection?: 'single' | 'multiple' | undefined;
  allOption?: { id: string; label: string } | undefined;
  allOptionLabelForState?: ((state: FlowState) => string) | undefined;
  nextStepId?: string | undefined;
  terminal?: boolean | undefined;
  privateOnly?: boolean | undefined;
  groupOnly?: boolean | undefined;
}

export const DEFAULT_FLOW_SCOPE_STEP_ID = 'scope';

/**
 * Adds the platform-owned scope prelude to a normal flow definition. Features
 * supply authorized choices and copy; FlowEngine owns selection semantics,
 * persistence, Back behavior, and the session's singular scope binding.
 */
export function withFlowScopeDisambiguation(
  definition: FlowDefinition,
  input: FlowScopeDisambiguationInput
): FlowDefinition {
  const stepId = input.stepId?.trim() || DEFAULT_FLOW_SCOPE_STEP_ID;
  const selection = input.selection ?? 'single';
  if (input.allOption && selection !== 'multiple') {
    throw new Error('Flow scope All options require multiple selection.');
  }
  if (definition.steps[stepId]) {
    throw new Error(`Flow ${definition.flowType} already defines scope step ${stepId}.`);
  }
  const allOption = normalizedAllOption(input.allOption);
  const scopeDisambiguation: FlowScopeDisambiguation = {
    stepId,
    selection,
    choicesForState: input.choicesForState,
    ...(allOption ? { allOption } : {})
  };
  const nextStepId = input.terminal ? undefined : input.nextStepId ?? definition.initialStepId;
  return {
    ...definition,
    initialStepId: stepId,
    scopeDisambiguation,
    steps: {
      [stepId]: {
        id: stepId,
        kind: 'choice',
        prompt: input.prompt,
        ...(input.promptForState ? { promptForState: input.promptForState } : {}),
        optionsForState: (state) => {
          const choices = normalizedScopeChoices(input.choicesForState(state));
          return [
            ...(allOption ? [{
              label: input.allOptionLabelForState?.(state) ?? allOption.label,
              value: allOption.id,
              exclusive: true as const
            }] : []),
            ...choices.map((choice) => ({
              label: choice.label,
              value: choice.id
            }))
          ];
        },
        minSelections: 1,
        maxSelectionsForState: (state) => selection === 'multiple'
          ? Math.max(1, normalizedScopeChoices(input.choicesForState(state)).length + (allOption ? 1 : 0))
          : 1,
        ...(nextStepId ? { nextStepId } : {}),
        ...(input.privateOnly ? { privateOnly: true } : {}),
        ...(input.groupOnly ? { groupOnly: true } : {})
      },
      ...definition.steps
    }
  };
}

export function flowScopeSelection(
  definition: FlowDefinition,
  state: FlowState
): FlowScopeSelection | undefined {
  const config = definition.scopeDisambiguation;
  if (!config) {
    return undefined;
  }
  const values = selectedStrings(state.data[config.stepId]);
  if (values.length === 0) {
    return undefined;
  }
  const choices = normalizedScopeChoices(config.choicesForState(state));
  const allId = config.allOption?.id;
  const selectedAll = Boolean(allId && values.includes(allId));
  if (selectedAll && (values.length !== 1 || config.selection !== 'multiple')) {
    return undefined;
  }
  const selectedChoices = selectedAll
    ? choices
    : values.map((value) => choices.find((choice) => choice.id === value))
      .filter((choice): choice is FlowScopeChoice => Boolean(choice));
  if (selectedChoices.length !== (selectedAll ? choices.length : values.length)) {
    return undefined;
  }
  if (config.selection === 'single' && selectedChoices.length !== 1) {
    return undefined;
  }
  return {
    choiceIds: selectedChoices.map((choice) => choice.id),
    scopeIds: uniqueStrings(selectedChoices.flatMap((choice) => choice.scopeIds)),
    includesUnscoped: selectedChoices.some((choice) => choice.includesUnscoped === true),
    selectedAll
  };
}

export function flowScopeBinding(
  definition: FlowDefinition,
  state: FlowState
): { resolved: boolean; scopeId: string | null } {
  if (!definition.scopeDisambiguation) {
    return { resolved: false, scopeId: null };
  }
  const selection = flowScopeSelection(definition, state);
  if (!selection) {
    return { resolved: true, scopeId: null };
  }
  return {
    resolved: true,
    scopeId: !selection.includesUnscoped && selection.scopeIds.length === 1
      ? selection.scopeIds[0]!
      : null
  };
}

export function initialFlowScopeSelection(input: {
  definition: FlowDefinition;
  state: FlowState;
  requestedStartStepId: string;
  preselectedChoiceIds?: string[] | undefined;
}): { state: FlowState; startStepId: string; scopeId: string | null } | undefined {
  const config = input.definition.scopeDisambiguation;
  if (!config || input.requestedStartStepId !== config.stepId) {
    return undefined;
  }
  const choices = normalizedScopeChoices(config.choicesForState(input.state));
  if (choices.length === 0) {
    throw new Error(`Flow ${input.definition.flowType} has no available scope choices.`);
  }
  const selected = input.preselectedChoiceIds?.length
    ? uniqueStrings(input.preselectedChoiceIds)
    : choices.length === 1
      ? [choices[0]!.id]
      : undefined;
  if (!selected) {
    return undefined;
  }
  const state = {
    ...input.state,
    currentStepId: input.definition.steps[config.stepId]?.nextStepId ?? config.stepId,
    history: [...input.state.history, config.stepId],
    data: {
      ...input.state.data,
      [config.stepId]: selected
    }
  };
  const binding = flowScopeBinding(input.definition, state);
  if (!flowScopeSelection(input.definition, state)) {
    throw new Error(`Flow ${input.definition.flowType} received an invalid scope preselection.`);
  }
  return {
    state,
    startStepId: state.currentStepId,
    scopeId: binding.scopeId
  };
}

function normalizedAllOption(
  value: FlowScopeDisambiguationInput['allOption']
): { id: string; label: string } | undefined {
  if (!value) {
    return undefined;
  }
  const id = value.id.trim();
  const label = value.label.trim();
  if (!id || !label) {
    throw new Error('Flow scope All options require non-empty ids and labels.');
  }
  return { id, label };
}

function normalizedScopeChoices(values: FlowScopeChoice[]): FlowScopeChoice[] {
  const seen = new Set<string>();
  return values.map((value) => {
    const id = value.id.trim();
    const label = value.label.trim();
    if (!id || !label) {
      throw new Error('Flow scope choices require non-empty ids and labels.');
    }
    if (seen.has(id)) {
      throw new Error(`Duplicate flow scope choice id: ${id}`);
    }
    seen.add(id);
    return {
      id,
      label,
      scopeIds: uniqueStrings(value.scopeIds),
      ...(value.includesUnscoped ? { includesUnscoped: true } : {})
    };
  });
}

function selectedStrings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((candidate): candidate is string => typeof candidate === 'string' && Boolean(candidate.trim()))
    : [];
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}
