import { describe, expect, it } from 'vitest';
import { resolveFlowStepInput } from '../src/adminBot/flows/flowEngine';
import type { FlowDefinition, FlowState } from '../src/adminBot/flows/flowTypes';

const definition: FlowDefinition = {
  flowType: 'test.flow',
  initialStepId: 'menu',
  context: 'either',
  timeoutMinutes: 10,
  steps: {
    menu: {
      id: 'menu',
      kind: 'choice',
      prompt: 'Choose:',
      options: [
        { label: 'A', value: 'a' },
        { label: 'B', value: 'b' }
      ],
      nextStepId: 'confirm'
    },
    confirm: {
      id: 'confirm',
      kind: 'confirmation',
      prompt: 'Confirm?'
    }
  }
};

const state: FlowState = { currentStepId: 'menu', history: [], data: {} };

describe('flow step resolution', () => {
  it('resolves menu choices and advances', () => {
    const result = resolveFlowStepInput(definition, state, '1');
    expect(result.status).toBe('continue');
    if (result.status === 'continue') {
      expect(result.state.currentStepId).toBe('confirm');
      expect(result.state.data.menu).toEqual(['a']);
    }
  });

  it('handles confirmation completion', () => {
    const result = resolveFlowStepInput(definition, { currentStepId: 'confirm', history: ['menu'], data: {} }, 'CONFIRM');
    expect(result.status).toBe('complete');
  });

  it('supports back and cancel', () => {
    expect(resolveFlowStepInput(definition, { currentStepId: 'confirm', history: ['menu'], data: {} }, 'back').status).toBe('continue');
    expect(resolveFlowStepInput(definition, state, 'cancel').status).toBe('cancelled');
  });
});
