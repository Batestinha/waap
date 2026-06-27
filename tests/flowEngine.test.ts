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

  it('branches choice steps by selected value', () => {
    const result = resolveFlowStepInput({
      ...definition,
      steps: {
        menu: {
          ...definition.steps.menu!,
          nextStepId: 'confirm',
          nextStepIdByValue: { b: 'skip' }
        },
        confirm: definition.steps.confirm!,
        skip: {
          id: 'skip',
          kind: 'text',
          prompt: 'Skipped'
        }
      }
    }, state, '2');

    expect(result.status).toBe('continue');
    if (result.status === 'continue') {
      expect(result.state.currentStepId).toBe('skip');
      expect(result.state.data.menu).toEqual(['b']);
    }
  });

  it('lets text steps normalize input before advancing', () => {
    const result = resolveFlowStepInput({
      ...definition,
      initialStepId: 'text',
      steps: {
        text: {
          id: 'text',
          kind: 'text',
          prompt: 'Text',
          nextStepId: 'confirm',
          resolveInput: ({ input }) => input === 'bad'
            ? { status: 'error', reply: 'Try again.' }
            : { status: 'use-value', value: input.toUpperCase() }
        },
        confirm: definition.steps.confirm!
      }
    }, { currentStepId: 'text', history: [], data: {} }, 'ok');

    expect(result.status).toBe('continue');
    if (result.status === 'continue') {
      expect(result.state.currentStepId).toBe('confirm');
      expect(result.state.data.text).toBe('OK');
    }
    expect(resolveFlowStepInput({
      ...definition,
      initialStepId: 'text',
      steps: {
        text: {
          id: 'text',
          kind: 'text',
          prompt: 'Text',
          resolveInput: () => ({ status: 'error', reply: 'Try again.' })
        }
      }
    }, { currentStepId: 'text', history: [], data: {} }, 'bad')).toMatchObject({
      status: 'error',
      reply: 'Try again.'
    });
  });
});
