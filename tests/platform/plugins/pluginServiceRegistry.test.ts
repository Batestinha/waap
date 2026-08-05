import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { logger } from '../../../src/platform/logging/logger';
import { PluginServiceRegistry } from '../../../src/platform/pluginRuntime/runtime/pluginServiceRegistry';
import type { PluginManifest } from '../../../src/platform/pluginRuntime/manifest';
import type { PluginServiceRegistration } from '../../../src/platform/pluginRuntime/pluginServices';
import { identityAddressResolution } from '../../identityAddressTestDouble';

describe('PluginServiceRegistry', () => {
  it('calls registered services with validated input and output', async () => {
    const audit = auditMock();
    const registry = new PluginServiceRegistry({
      pluginManager: managerMock({ 'provider.plugin': true, 'caller.plugin': true }),
      identityAddresses: identityAddressesMock(),
      audit,
      logger
    });
    const handler = vi.fn(async (input: { value: string }) => ({ text: input.value.toUpperCase() }));

    registry.register({ manifest: manifest() }, [{
      serviceId: 'provider.plugin.v1',
      methods: [{
        name: 'echo',
        access: 'read',
        inputSchema: z.object({ value: z.string() }),
        outputSchema: z.object({ text: z.string() }),
        handler
      }]
    }]);

    await expect(registry.forPlugin('caller.plugin').call({
      serviceId: 'provider.plugin.v1',
      method: 'echo',
      scopeId: 'scope-1',
      input: { value: 'ok' }
    })).resolves.toEqual({ text: 'OK' });
    expect(handler).toHaveBeenCalledWith({ value: 'ok' }, expect.objectContaining({
      callerPluginId: 'caller.plugin',
      providerPluginId: 'provider.plugin',
      scopeId: 'scope-1'
    }));
    expect(audit.record).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'plugin.service.called' }));
  });

  it('projects service actor addresses from the authoritative identity id and rejects caller-supplied WIDs', async () => {
    const handler = vi.fn(async () => ({ ok: true }));
    const identityAddresses = {
      resolveStableIdentityById: vi.fn(async (identityId: string) => identityAddressResolution(
        '351900000001@c.us',
        ['351900000001@c.us', 'actor@lid'],
        'actor@lid',
        undefined,
        identityId
      ))
    };
    const registry = new PluginServiceRegistry({
      pluginManager: managerMock({ 'provider.plugin': true, 'caller.plugin': true }),
      identityAddresses,
      audit: auditMock(),
      logger
    });
    registry.register({ manifest: manifest() }, [{
      ...registration(),
      methods: [{
        ...registration().methods[0]!,
        handler
      }]
    }]);

    await registry.forPlugin('caller.plugin').call({
      serviceId: 'provider.plugin.v1',
      method: 'echo',
      scopeId: 'scope-1',
      actorIdentityId: 'identity-actor',
      input: {}
    });

    expect(handler).toHaveBeenCalledWith({}, expect.objectContaining({
      actorIdentityId: 'identity-actor',
      actorWid: '351900000001@c.us'
    }));
    await expect(registry.forPlugin('caller.plugin').call({
      serviceId: 'provider.plugin.v1',
      method: 'echo',
      scopeId: 'scope-1',
      actorIdentityId: 'identity-actor',
      actorWid: 'different-person@c.us',
      input: {}
    } as never)).rejects.toThrow('actor addresses are platform-owned');
  });

  it('audits mutation service calls and failures', async () => {
    const audit = auditMock();
    const registry = new PluginServiceRegistry({
      pluginManager: managerMock({ 'provider.plugin': true, 'caller.plugin': true }),
      identityAddresses: identityAddressesMock(),
      audit,
      logger
    });
    registry.register({ manifest: manifest({
      services: [{
        serviceId: 'provider.plugin.v1',
        methods: [{ name: 'mutate', access: 'mutation' }]
      }]
    }) }, [{
      serviceId: 'provider.plugin.v1',
      methods: [{
        name: 'mutate',
        access: 'mutation',
        inputSchema: z.object({ ok: z.boolean() }),
        outputSchema: z.object({ done: z.boolean() }),
        handler: async (input: { ok: boolean }) => {
          if (!input.ok) {
            throw new Error('not ok');
          }
          return { done: true };
        }
      }]
    }]);

    await registry.forPlugin('caller.plugin').call({
      serviceId: 'provider.plugin.v1',
      method: 'mutate',
      scopeId: 'scope-1',
      input: { ok: true }
    });
    await expect(registry.forPlugin('caller.plugin').call({
      serviceId: 'provider.plugin.v1',
      method: 'mutate',
      scopeId: 'scope-1',
      input: { ok: false }
    })).rejects.toThrow('not ok');

    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.service.called',
      targetJson: expect.objectContaining({
        callerPluginId: 'caller.plugin',
        providerPluginId: 'provider.plugin',
        serviceId: 'provider.plugin.v1',
        method: 'mutate'
      })
    }));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.service.failed',
      metadataJson: expect.objectContaining({ reason: 'not ok' })
    }));
  });

  it('rejects undeclared runtime service methods', () => {
    const registry = new PluginServiceRegistry({
      pluginManager: managerMock({ 'provider.plugin': true, 'caller.plugin': true }),
      identityAddresses: identityAddressesMock(),
      audit: auditMock(),
      logger
    });

    expect(() => registry.register({ manifest: manifest() }, [{
      serviceId: 'provider.plugin.v1',
      methods: [{
        name: 'missing',
        access: 'read',
        inputSchema: z.unknown(),
        outputSchema: z.unknown(),
        handler: async () => undefined
      }]
    }])).toThrow('registered undeclared service method');
  });

  it('enforces provider and caller scope enablement', async () => {
    const registry = new PluginServiceRegistry({
      pluginManager: managerMock({ 'provider.plugin': true, 'caller.plugin': false }),
      identityAddresses: identityAddressesMock(),
      audit: auditMock(),
      logger
    });
    registry.register({ manifest: manifest() }, [registration()]);

    await expect(registry.forPlugin('caller.plugin').call({
      serviceId: 'provider.plugin.v1',
      method: 'echo',
      scopeId: 'scope-1',
      input: {}
    })).rejects.toThrow('caller caller.plugin is not enabled');
  });

  it('keeps explicitly installed-available invariant reads callable when the provider is disabled', async () => {
    const registry = new PluginServiceRegistry({
      pluginManager: managerMock({ 'provider.plugin': false, 'caller.plugin': true }),
      identityAddresses: identityAddressesMock(),
      audit: auditMock(),
      logger
    });
    registry.register({
      manifest: manifest({
        services: [{
          serviceId: 'provider.plugin.v1',
          methods: [{ name: 'echo', access: 'read', availability: 'installed' }]
        }]
      })
    }, [registration()]);

    await expect(registry.forPlugin('caller.plugin').call({
      serviceId: 'provider.plugin.v1',
      method: 'echo',
      scopeId: 'scope-1',
      input: {}
    })).resolves.toEqual({ ok: true });
  });
});

function manifest(overrides: Partial<PluginManifest> = {}): PluginManifest {
  return {
    pluginId: 'provider.plugin',
    kind: 'managed_group',
    version: '1.0.0',
    coreApiRange: '>=0.1.0',
    messageNamespace: 'provider.plugin',
    descriptionKey: 'provider.plugin.description',
    defaultMessages: { 'provider.plugin.description': 'Provider plugin.' },
    commands: [],
    eventSubscriptions: [],
    requiredPermissions: [],
    requiredBotCapabilities: [],
    configSchema: z.object({}).strict(),
    dangerousActions: [],
    backgroundJobs: [],
    cancellation: { workflows: [] },
    services: [{
      serviceId: 'provider.plugin.v1',
      methods: [{ name: 'echo', access: 'read' }]
    }],
    ...overrides
  };
}

function registration(): PluginServiceRegistration {
  return {
    serviceId: 'provider.plugin.v1',
    methods: [{
      name: 'echo',
      access: 'read',
      inputSchema: z.unknown(),
      outputSchema: z.object({ ok: z.boolean() }),
      handler: async () => ({ ok: true })
    }]
  };
}

function managerMock(enabled: Record<string, boolean>) {
  return {
    isEnabled: vi.fn(async (pluginId: string) => enabled[pluginId] ?? false)
  };
}

function auditMock() {
  return {
    record: vi.fn().mockResolvedValue(undefined)
  };
}

function identityAddressesMock() {
  return {
    resolveStableIdentityById: vi.fn(async (identityId: string) =>
      identityAddressResolution(`${identityId}@lid`, [`${identityId}@lid`], undefined, undefined, identityId))
  };
}
