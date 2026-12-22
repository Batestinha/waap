import type {
  FlowDefinition,
  FlowUnitChoice,
  FlowUnitDisambiguation,
  FlowUnitSelection,
  FlowState
} from './flowTypes';

export interface FlowUnitDisambiguationInput {
  stepId?: string | undefined;
  prompt: string;
  promptForState?: ((state: FlowState) => string) | undefined;
  choicesForState(state: FlowState): FlowUnitChoice[];
  selection?: 'single' | 'multiple' | undefined;
  allOption?: { id: string; label: string } | undefined;
  allOptionLabelForState?: ((state: FlowState) => string) | undefined;
  nextStepId?: string | undefined;
  terminal?: boolean | undefined;
  privateOnly?: boolean | undefined;
  groupOnly?: boolean | undefined;
}

export const DEFAULT_FLOW_SCOPE_STEP_ID = 'unit';

/**
 * Adds the platform-owned scope prelude to a normal flow definition. Features
 * supply authorized choices and copy; FlowEngine owns selection semantics,
 * persistence, Back behavior, and the session's singular scope binding.
 */
export function withFlowUnitDisambiguation(
  definition: FlowDefinition,
  input: FlowUnitDisambiguationInput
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
  const unitDisambiguation: FlowUnitDisambiguation = {
    stepId,
    selection,
    choicesForState: input.choicesForState,
    ...(allOption ? { allOption } : {})
  };
  const nextStepId = input.terminal ? undefined : input.nextStepId ?? definition.initialStepId;
  return {
    ...definition,
    initialStepId: stepId,
    unitDisambiguation,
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
          ? Math.max(1, normalizedScopeChoices(input.choicesForState(state)).length)
          : 1,
        ...(nextStepId ? { nextStepId } : {}),
        ...(input.privateOnly ? { privateOnly: true } : {}),
        ...(input.groupOnly ? { groupOnly: true } : {})
      },
      ...definition.steps
    }
  };
}

export function flowUnitSelection(
  definition: FlowDefinition,
  state: FlowState
): FlowUnitSelection | undefined {
  const config = definition.unitDisambiguation;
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
      .filter((choice): choice is FlowUnitChoice => Boolean(choice));
  if (selectedChoices.length !== (selectedAll ? choices.length : values.length)) {
    return undefined;
  }
  if (config.selection === 'single' && selectedChoices.length !== 1) {
    return undefined;
  }
  return {
    choiceIds: selectedChoices.map((choice) => choice.id),
    unitIds: uniqueStrings(selectedChoices.flatMap((choice) => choice.unitIds)),
    includesUnmanaged: selectedChoices.some((choice) => choice.includesUnmanaged === true),
    selectedAll
  };
}

export function flowScopeBinding(
  definition: FlowDefinition,
  state: FlowState
): { resolved: boolean; unitId: string | null } {
  if (!definition.unitDisambiguation) {
    return { resolved: false, unitId: null };
  }
  const selection = flowUnitSelection(definition, state);
  if (!selection) {
    return { resolved: true, unitId: null };
  }
  return {
    resolved: true,
    unitId: !selection.includesUnmanaged && selection.unitIds.length === 1
      ? selection.unitIds[0]!
      : null
  };
}

export function initialFlowUnitSelection(input: {
  definition: FlowDefinition;
  state: FlowState;
  requestedStartStepId: string;
  preselectedChoiceIds?: string[] | undefined;
}): { state: FlowState; startStepId: string; unitId: string | null } | undefined {
  const config = input.definition.unitDisambiguation;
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
  if (!flowUnitSelection(input.definition, state)) {
    throw new Error(`Flow ${input.definition.flowType} received an invalid scope preselection.`);
  }
  return {
    state,
    startStepId: state.currentStepId,
    unitId: binding.unitId
  };
}

function normalizedAllOption(
  value: FlowUnitDisambiguationInput['allOption']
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

function normalizedScopeChoices(values: FlowUnitChoice[]): FlowUnitChoice[] {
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
      unitIds: uniqueStrings(value.unitIds),
      ...(value.includesUnmanaged ? { includesUnmanaged: true } : {})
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
