import { PluginRuntimeActivationState, type PluginRuntimeActivation } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { assertRemovalConsumersCanBeSnapshotted } from '../src/platform/pluginRuntime/manager/pluginManager';

const now = new Date('2026-12-02T03:30:00Z');

function activation(state: PluginRuntimeActivationState, secondsAgo: number): PluginRuntimeActivation {
  return {
    consumerKey: 'account-runtime:bot-a', state, whatsAppAccountId: 'acct-a',
    heartbeatAt: new Date(now.getTime() - secondsAgo * 1000), lastError: 'Help coverage is stale'
  } as unknown as PluginRuntimeActivation;
}

describe('plugin removal consumer snapshot', () => {
  it('lets removal begin past a consumer that failed and stopped heartbeating', () => {
    expect(() => assertRemovalConsumersCanBeSnapshotted([activation(PluginRuntimeActivationState.FAILED, 600)], [], now)).not.toThrow();
  });

  it('still refuses a consumer that failed but is still heartbeating', () => {
    expect(() => assertRemovalConsumersCanBeSnapshotted([activation(PluginRuntimeActivationState.FAILED, 5)], [], now))
      .toThrow('is FAILED: Help coverage is stale');
  });

  it('keeps refusing a running consumer whose heartbeat went stale', () => {
    const running = Object.values(PluginRuntimeActivationState).find((state) =>
      state !== PluginRuntimeActivationState.FAILED && state !== PluginRuntimeActivationState.STOPPED)!;
    expect(() => assertRemovalConsumersCanBeSnapshotted([activation(running, 600)], [], now)).toThrow('stale');
  });
});
