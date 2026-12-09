import { describe, expect, it, vi } from 'vitest';
import { PluginEventDispatcher } from '../../../src/platform/pluginRuntime/runtime/pluginEventDispatcher';
import { DEFERRED_ACTION_MAX_AGE_MS } from '../../../src/platform/pluginRuntime/runtime/pluginActionExecutor';

// 12-09: a plugin action the pace refused waits as a plugin.deferredAction job and runs later (pluginActionExecutor.ts).
const NOW = Date.parse('2026-12-09T20:00:00Z');
const action = { type: 'group.removeParticipant', groupWid: 'g@g.us', userWid: 'u@c.us', reason: 'spam' } as const;
const payload = { pluginId: 'p', scopeId: 's', actorIdentityId: 'actor', groupWid: 'g@g.us', action, intent: 'intent-1', deferredAt: new Date(NOW - 60_000).toISOString() };

function dispatcher(input: { installed?: boolean; enabled?: boolean; covered?: boolean } = {}) {
  const executeMany = vi.fn(async () => [{ type: action.type, status: 'executed' as const }]);
  const record = vi.fn(async () => undefined);
  const fake = {
    initialize: async () => undefined,
    settings: { isEnabled: async () => input.enabled !== false },
    coveredGroup: async () => input.covered === false ? undefined : { groupId: 'group-1', groupWid: 'g@g.us', managementMode: 'MANAGE' },
    deps: {
      plugins: input.installed === false ? [] : [{ manifest: { pluginId: 'p' } }],
      pluginManager: { isEnabled: async () => input.enabled !== false },
      audit: { record },
      actionExecutor: { executeMany }
    }
  };
  const replay = (body = payload, now = NOW) => PluginEventDispatcher.prototype.replayDeferredAction.call(fake as never, body as never, now);
  return { replay, executeMany, record };
}

describe('deferred plugin action replay', () => {
  it('runs the action once more with the group as covered now, rethrowing a pace refusal', async () => {
    const { replay, executeMany } = dispatcher();
    await expect(replay()).resolves.toEqual({ type: action.type, status: 'executed' });
    expect(executeMany).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'p', scopeId: 's', actorIdentityId: 'actor', groupId: 'group-1', groupWid: 'g@g.us', managementMode: 'MANAGE',
      actions: [action], paceRefusal: 'throw', deferredIntent: 'intent-1'
    }));
  });

  it('fails, audited, when it waited too long or its plugin, scope or group is gone', async () => {
    for (const [setup, body, reason] of [
      [{}, { ...payload, deferredAt: new Date(NOW - DEFERRED_ACTION_MAX_AGE_MS - 1).toISOString() }, 'too long'],
      [{ installed: false }, payload, 'no longer installed'],
      [{ enabled: false }, payload, 'not enabled'],
      [{ covered: false }, payload, 'not covered']
    ] as const) {
      const { replay, executeMany, record } = dispatcher(setup);
      await expect(replay(body)).resolves.toMatchObject({ status: 'failed', reason: expect.stringContaining(reason) });
      expect(executeMany).not.toHaveBeenCalled();
      expect(record).toHaveBeenCalledWith(expect.objectContaining({ action: 'plugin.action.failed', scopeId: 's' }));
    }
  });
});
