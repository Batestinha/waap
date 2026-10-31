import { describe, expect, it } from 'vitest';
import { pluginCancellationSummary } from '../src/runtime/accountRuntime/pluginCancellationResults';

describe('plugin cancellation feedback', () => {
  it('preserves a backend cancellation failure without claiming success or no work', () => {
    expect(pluginCancellationSummary([{ workflowId: 'gallery', cancelled: false,
      text: 'Unable to cancel; try again.', reason: 'remote-cancellation-failed' }]))
      .toEqual({ cancelledCount: 0, texts: ['Unable to cancel; try again.'], needsFailureMessage: false });
  });
  it('reports partial success and failures from other workflows together', () => {
    expect(pluginCancellationSummary([{ workflowId: 'local', cancelled: true, text: 'Cancelled.' },
      { workflowId: 'remote', cancelled: false }]))
      .toEqual({ cancelledCount: 1, texts: ['Cancelled.'], needsFailureMessage: true });
  });
  it('only permits the nothing-active fallback when no workflow answered', () => {
    expect(pluginCancellationSummary([])).toEqual({ cancelledCount: 0, texts: [], needsFailureMessage: false });
  });
});
