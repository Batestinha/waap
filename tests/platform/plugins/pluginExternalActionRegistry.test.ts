import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { logger } from '../../../src/platform/logging/logger';
import type { PluginManifest } from '../../../src/platform/pluginRuntime/manifest';
import type { PluginExternalActionRegistration } from '../../../src/platform/pluginRuntime/pluginExternalActions';
import { PluginExternalActionRegistry } from '../../../src/platform/pluginRuntime/runtime/pluginExternalActionRegistry';

describe('PluginExternalActionRegistry', () => {
  it('executes loaded account actions with validated input and output', async () => {
    const loaded = new Set(['vendor.callback']);
    const pluginManager = managerMock(false);
    const registry = registryFor(loaded, pluginManager);
    const handler = vi.fn(async (input: { value: string }) => ({ text: input.value.toUpperCase() }));

    registry.register({ manifest: manifest() }, [registration({ handler })]);

    await expect(registry.execute('vendor.callback.lookup', { value: 'ready' }))
      .resolves.toEqual({ text: 'READY' });
    expect(handler).toHaveBeenCalledWith({ value: 'ready' }, expect.objectContaining({
      pluginId: 'vendor.callback',
      actionId: 'vendor.callback.lookup',
      access: 'read',
      scope: 'account',
      signal: expect.any(AbortSignal)
    }));
    expect(pluginManager.isEnabled).not.toHaveBeenCalled();
  });

  it('requires scoped actions to target an enabled plugin scope and audits mutations', async () => {
    const audit = auditMock();
    const pluginManager = managerMock((scopeId) => scopeId === 'scope-on');
    const registry = registryFor(new Set(['vendor.callback']), pluginManager, audit);
    registry.register({ manifest: manifest({
      externalActions: [{
        actionId: 'vendor.callback.update',
        access: 'mutation',
        scope: 'scope'
      }]
    }) }, [{
      actionId: 'vendor.callback.update',
      inputSchema: z.object({ scopeId: z.string(), value: z.string() }).strict(),
      outputSchema: z.object({ updated: z.literal(true) }).strict(),
      resolveScopeId: (input) => (input as { scopeId: string }).scopeId,
      handler: async () => ({ updated: true as const })
    }]);

    await expect(registry.execute('vendor.callback.update', {
      scopeId: 'scope-on',
      value: 'ok'
    })).resolves.toEqual({ updated: true });
    await expect(registry.execute('vendor.callback.update', {
      scopeId: 'scope-off',
      value: 'blocked'
    })).rejects.toMatchObject({ statusCode: 403 });

    expect(pluginManager.isEnabled).toHaveBeenCalledWith('vendor.callback', 'scope-on');
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      scopeId: 'scope-on',
      action: 'plugin.externalAction.called',
      targetJson: {
        pluginId: 'vendor.callback',
        actionId: 'vendor.callback.update'
      }
    }));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      scopeId: 'scope-off',
      action: 'plugin.externalAction.failed'
    }));
  });

  it('rejects invalid payloads and handler outputs before crossing the HTTP boundary', async () => {
    const registry = registryFor(new Set(['vendor.callback']), managerMock(false));
    registry.register({ manifest: manifest() }, [registration({
      handler: async () => ({ text: 42 } as never)
    })]);

    await expect(registry.execute('vendor.callback.lookup', { value: 42 }))
      .rejects.toMatchObject({ statusCode: 400 });
    await expect(registry.execute('vendor.callback.lookup', { value: 'valid' }))
      .rejects.toMatchObject({ statusCode: 500 });
  });

  it('gates registration and execution on the loaded plugin set', async () => {
    const loaded = new Set<string>();
    const registry = registryFor(loaded, managerMock(false));
    expect(() => registry.register({ manifest: manifest() }, [registration()]))
      .toThrow('unloaded plugin vendor.callback');

    loaded.add('vendor.callback');
    registry.register({ manifest: manifest() }, [registration()]);
    loaded.delete('vendor.callback');
    await expect(registry.execute('vendor.callback.lookup', { value: 'ok' }))
      .rejects.toMatchObject({ statusCode: 404 });
  });

  it('aborts the handler context when an external action times out', async () => {
    let observedSignal: AbortSignal | undefined;
    const registry = registryFor(new Set(['vendor.callback']), managerMock(false));
    registry.register({ manifest: manifest({
      externalActions: [{
        actionId: 'vendor.callback.lookup',
        access: 'read',
        scope: 'account',
        timeoutMs: 5
      }]
    }) }, [registration({
      handler: async (_input, context) => {
        observedSignal = context.signal;
        await new Promise<void>((_resolve, reject) => {
          context.signal.addEventListener('abort', () => reject(context.signal.reason), { once: true });
        });
        return { text: 'late' };
      }
    })]);

    await expect(registry.execute('vendor.callback.lookup', { value: 'wait' }))
      .rejects.toMatchObject({ statusCode: 504 });
    expect(observedSignal?.aborted).toBe(true);
  });

  it('reports a timed-out change as possibly still running, not as a plain failure', async () => {
    const audit = auditMock();
    const registry = registryFor(new Set(['vendor.callback']), managerMock(true), audit);
    registry.register({ manifest: manifest({
      externalActions: [{ actionId: 'vendor.callback.update', access: 'mutation', scope: 'scope', timeoutMs: 5 }]
    }) }, [{ ...registration(), actionId: 'vendor.callback.update', resolveScopeId: () => 'scope-1',
      // Ignores its signal, as a long preparation does: the change completes after the caller gave up.
      handler: async () => { await new Promise((resolve) => setTimeout(resolve, 30)); return { text: 'done late' }; } }]);

    await expect(registry.execute('vendor.callback.update', { value: 'slow' })).rejects.toMatchObject({
      statusCode: 504, message: expect.stringContaining('may still be running and finish later') });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'plugin.externalAction.failed',
      metadataJson: expect.objectContaining({ status: 'timed_out' }) }));
  });

  it('requires registrations to match declarations and scope semantics', () => {
    const loaded = new Set(['vendor.callback']);
    expect(() => registryFor(loaded, managerMock(false)).register(
      { manifest: manifest() },
      []
    )).toThrow('declares external actions but did not register them');

    expect(() => registryFor(loaded, managerMock(false)).register(
      { manifest: manifest() },
      [{ ...registration(), actionId: 'vendor.callback.missing' }]
    )).toThrow('registered undeclared external action');

    expect(() => registryFor(loaded, managerMock(false)).register(
      { manifest: manifest({
        externalActions: [{ actionId: 'vendor.callback.update', access: 'mutation', scope: 'scope' }]
      }) },
      [{ ...registration(), actionId: 'vendor.callback.update' }]
    )).toThrow('must register resolveScopeId');
  });
});

function registryFor(
  loaded: Set<string>,
  pluginManager: ReturnType<typeof managerMock>,
  audit = auditMock()
): PluginExternalActionRegistry {
  return new PluginExternalActionRegistry({
    pluginManager,
    isPluginLoaded: (pluginId) => loaded.has(pluginId),
    audit,
    logger
  });
}

function manifest(overrides: Partial<PluginManifest> = {}): PluginManifest {
  return {
    pluginId: 'vendor.callback',
    kind: 'managed_group',
    version: '1.0.0',
    coreApiRange: '>=0.1.0',
    messageNamespace: 'vendor.callback',
    descriptionKey: 'vendor.callback.description',
    defaultMessages: { 'vendor.callback.description': 'Callback plugin.' },
    commands: [],
    eventSubscriptions: [],
    requiredPermissions: [],
    requiredBotCapabilities: [],
    configSchema: z.object({}).strict(),
    dangerousActions: [],
    backgroundJobs: [],
    cancellation: { workflows: [] },
    externalActions: [{
      actionId: 'vendor.callback.lookup',
      access: 'read',
      scope: 'account'
    }],
    ...overrides
  };
}

function registration(overrides: Partial<PluginExternalActionRegistration> = {}): PluginExternalActionRegistration {
  return {
    actionId: 'vendor.callback.lookup',
    inputSchema: z.object({ value: z.string() }).strict(),
    outputSchema: z.object({ text: z.string() }).strict(),
    handler: async (input) => ({ text: (input as { value: string }).value }),
    ...overrides
  };
}

function managerMock(enabled: boolean | ((scopeId: string) => boolean)) {
  return {
    isEnabled: vi.fn(async (_pluginId: string, scopeId: string) =>
      typeof enabled === 'function' ? enabled(scopeId) : enabled)
  };
}

function auditMock() {
  return {
    record: vi.fn().mockResolvedValue(undefined)
  };
}
