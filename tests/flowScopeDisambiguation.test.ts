import { describe, expect, it } from 'vitest';
import { resolveFlowStepInput } from '../src/adminBot/flows/flowEngine';
import {
  flowScopeBinding,
  flowScopeSelection,
  initialFlowScopeSelection,
  withFlowScopeDisambiguation
} from '../src/adminBot/flows/scopeDisambiguation';
import type { FlowDefinition, FlowState } from '../src/adminBot/flows/flowTypes';

const baseDefinition: FlowDefinition = {
  flowType: 'test.scope-disambiguation',
  t: (key) => key,
  initialStepId: 'business',
  context: 'private',
  timeoutMinutes: 10,
  steps: {
    business: {
      id: 'business',
      kind: 'text',
      prompt: 'Continue'
    }
  }
};

const choices = [
  { id: 'alpha', label: 'Alpha', scopeIds: ['scope-alpha'] },
  { id: 'beta', label: 'Beta', scopeIds: ['scope-beta'] },
  { id: 'other', label: 'Other conversations', scopeIds: [], includesUnscoped: true }
];

describe('FlowEngine scope disambiguation contract', () => {
  it('requires multi-selection whenever All is exposed', () => {
    expect(() => withFlowScopeDisambiguation(baseDefinition, {
      prompt: 'Choose scopes',
      choicesForState: () => choices,
      selection: 'single',
      allOption: { id: 'all', label: 'All available scopes' }
    })).toThrow('Flow scope All options require multiple selection.');
  });

  it('builds an exclusive multi-select All menu and accepts arbitrary subsets', () => {
    const definition = multiScopeDefinition();
    const state = scopeState();
    const step = definition.steps.scope!;
    expect(step.optionsForState?.(state)).toEqual([
      { label: 'All available scopes', value: 'all', exclusive: true },
      { label: 'Alpha', value: 'alpha' },
      { label: 'Beta', value: 'beta' },
      { label: 'Other conversations', value: 'other' }
    ]);
    // All is exclusive; it does not increase the number of scopes selectable together.
    expect(step.maxSelectionsForState?.(state)).toBe(choices.length);

    const subset = resolveFlowStepInput(definition, {
      ...state,
      currentStepId: 'scope'
    }, '2 3');
    expect(subset.status).toBe('continue');
    if (subset.status !== 'continue') return;
    expect(flowScopeSelection(definition, subset.state)).toEqual({
      choiceIds: ['alpha', 'beta'],
      scopeIds: ['scope-alpha', 'scope-beta'],
      includesUnscoped: false,
      selectedAll: false
    });
    expect(flowScopeBinding(definition, subset.state)).toEqual({
      resolved: true,
      scopeId: null
    });
  });

  it('rejects All combined with another choice and expands All when submitted alone', () => {
    const definition = multiScopeDefinition();
    const invalid = resolveFlowStepInput(definition, scopeState(), '1 3');
    expect(invalid.status).toBe('error');

    const all = resolveFlowStepInput(definition, scopeState(), '1');
    expect(all.status).toBe('continue');
    if (all.status !== 'continue') return;
    expect(flowScopeSelection(definition, all.state)).toEqual({
      choiceIds: ['alpha', 'beta', 'other'],
      scopeIds: ['scope-alpha', 'scope-beta'],
      includesUnscoped: true,
      selectedAll: true
    });
  });

  it('auto-selects a sole choice and validates explicit preselection', () => {
    const definition = withFlowScopeDisambiguation(baseDefinition, {
      prompt: 'Choose scope',
      choicesForState: () => [choices[0]!]
    });
    const initial = initialFlowScopeSelection({
      definition,
      state: scopeState(),
      requestedStartStepId: 'scope'
    });
    expect(initial).toMatchObject({
      startStepId: 'business',
      scopeId: 'scope-alpha',
      state: {
        currentStepId: 'business',
        history: ['scope'],
        data: { scope: ['alpha'] }
      }
    });
    expect(() => initialFlowScopeSelection({
      definition,
      state: scopeState(),
      requestedStartStepId: 'scope',
      preselectedChoiceIds: ['missing']
    })).toThrow('invalid scope preselection');
  });
});

function multiScopeDefinition(): FlowDefinition {
  return withFlowScopeDisambiguation(baseDefinition, {
    prompt: 'Choose scopes',
    choicesForState: () => choices,
    selection: 'multiple',
    allOption: { id: 'all', label: 'All available scopes' }
  });
}

function scopeState(): FlowState {
  return {
    currentStepId: 'scope',
    history: [],
    data: {},
    navigationStack: []
  };
}
