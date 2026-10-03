import { describe, expect, it, vi } from 'vitest';
import { pluginWorkflowOperationContext } from '../../../src/platform/pluginRuntime/workflowContext';

describe('plugin workflow job ownership', () => {
  it('preserves retry data while rejecting a forged queue owner at the host boundary', async () => {
    const add = vi.fn().mockResolvedValue(undefined);
    const operation = pluginWorkflowOperationContext({ pluginId: 'owner.plugin', flowEngine: {}, queue: { add } } as never);
    const input = { pluginId: 'forged.plugin', jobName: 'fixture', scopeId: 'scope', payload: { receipt: 'accepted-write' }, dedupeKey: 'fixture:receipt' };
    await operation.enqueuePluginJob?.(input as never);
    expect(add).toHaveBeenCalledWith('plugin.job', expect.objectContaining({
      payload: expect.objectContaining({ pluginId: 'owner.plugin', jobName: 'fixture', scopeId: 'scope', payload: input.payload })
    }), expect.anything());
  });
});
