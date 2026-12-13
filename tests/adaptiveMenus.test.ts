import { describe, expect, it } from 'vitest';
import { canNavigateBack, enterFlowSteps, flowMenuPage } from '../packages/plugin-sdk/src/flow-input';
import type { FlowDefinition } from '../packages/plugin-sdk/src/flow-types';

describe('adaptive flow entry', () => {
  it('reserves Back and page controls without dropping choices', () => {
    expect(flowMenuPage(10, 1, 0)).toEqual({ index: 0, pages: 2, start: 0, end: 8 });
    for (let controls = 0; controls <= 3; controls++) {
      for (let count = 1; count <= 100; count++) {
        const { pages } = flowMenuPage(count, controls, 0);
        let cursor = 0;
        for (let i = 0; i < pages; i++) {
          const { start, end } = flowMenuPage(count, controls, i);
          expect(start).toBe(cursor);
          expect(end - start + controls + Number(i > 0) + Number(i + 1 < pages)).toBeLessThanOrEqual(10);
          cursor = end;
        }
        expect(cursor).toBe(count);
      }
    }
  });

  it('stores the complete answer and skips forced checkpoints without looping', async () => {
    const value = { id: 'sector', location: { lat: 1 } };
    const definition = { steps: {
      area: { id: 'area', kind: 'text', automaticAnswer: async () => ({ value, label: 'S' }), nextStepId: 'next' },
      next: { id: 'next', kind: 'text', automaticAnswer: async () => ({ value, label: 'N' }), nextStepId: 'area' }
    } } as unknown as FlowDefinition;
    const state = await enterFlowSteps(definition, { currentStepId: 'area', history: [], data: {} });
    expect(state.data).toEqual({ area: value });
    expect(state.currentStepId).toBe('next');
    expect(canNavigateBack(state)).toBe(false);
  });
});
