import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { memberSubscriptionService, registerMemberSubscription, type MemberSubscription } from '../../../packages/plugin-sdk/src/member-subscriptions';
import { logger } from '../../../src/platform/logging/logger';
import { PluginServiceRegistry } from '../../../src/platform/pluginRuntime/runtime/pluginServiceRegistry';
import type { PluginManifest } from '../../../src/platform/pluginRuntime/manifest';
import {
  PluginServiceNotInvokedError,
  type PluginServiceRegistration
} from '../../../src/platform/pluginRuntime/pluginServices';
import { identityAddressResolution } from '../../identityAddressTestDouble';

describe('PluginServiceRegistry', () => {
  it('binds the boolean writer to the requesting member and rejects ordinary plugin calls to member offers', async () => {
    const offer: MemberSubscription = { kind: 'internal', id: 'news', labelKey: 'provider.plugin.news', binding: 'current',
      serviceId: 'provider.plugin.news.v1', booleanSetting: 'updates', choices: ['on', 'off'].map(id => ({ id, labelKey: 'provider.plugin.' + id })) };
    const write = vi.fn().mockResolvedValue(undefined);
    const registry = new PluginServiceRegistry({ pluginManager: managerMock({ 'provider.plugin': true, 'caller.plugin': true }),
      identityAddresses: identityAddressesMock(), audit: auditMock(), logger, setMemberBoolean: write });
    const provider = { ...manifest(), services: [memberSubscriptionService(offer)], memberSubscriptions: [offer],
      configSchema: z.object({ updates: z.boolean().default(false) }),
      defaultMessages: { 'provider.plugin.news': 'News', 'provider.plugin.on': 'On', 'provider.plugin.off': 'Off' } };
    registry.register({ manifest: provider }, [registerMemberSubscription(offer, async () => ({ choice: 'off' }),
      async (call, choice) => { await call.setMemberBoolean!(choice === 'on'); return { choice }; })]);
    const input = { serviceId: offer.serviceId, method: 'set', unitId: 'garden', actorIdentityId: 'alice', input: { choice: 'on' } };
    await expect(registry.forPlugin('caller.plugin').call(input)).rejects.toThrow('member invocation');
    expect(write).not.toHaveBeenCalled();
    await expect(registry.callForMember(input)).resolves.toEqual({ choice: 'on' });
    expect(write).toHaveBeenCalledWith('provider.plugin', 'garden', 'alice', 'updates', true);
  });

  it('rechecks membership when invoking a typed assistant read', async () => {
    const explainPermission = vi.fn().mockResolvedValue({ allowed: true, reasons: [] });
    const registry = new PluginServiceRegistry({
      conversationPluginId: 'official.nl-assistant',
      pluginManager: managerMock({ 'provider.plugin': true, 'official.nl-assistant': true }),
      identityAddresses: identityAddressesMock(), audit: auditMock(), logger, explainPermission
    });
    const method = registration().methods[0]!;
    const handler = vi.fn(async () => ({ ok: true }));
    registry.register({ manifest: manifest({
      services: [{ serviceId: 'provider.plugin.v1', methods: [{
        name: 'echo', access: 'read', assistantRead: {
          name: 'provider.plugin.echo', descriptionKey: 'provider.plugin.read', allowUnitMembers: true
        }
      }] }],
      defaultMessages: { 'provider.plugin.read': 'Read community records' }
    }) }, [{
      serviceId: 'provider.plugin.v1',
      methods: [{ ...method, handler, assistantSchema: { input: { type: 'object' }, output: { type: 'object' } } }]
    }]);
    const context = { actor: { identityAddress: identityAddressResolution('351900000001@c.us', ['351900000001@c.us']) },
      unitId: 'garden', groupWid: 'garden@g.us' } as Parameters<ReturnType<typeof registry.assistantReads>[number]['run']>[0];
    const tool = registry.assistantReads()[0]!;
    await expect(tool.authorize?.(context)).resolves.toMatchObject({ allowed: true });
    expect(explainPermission).toHaveBeenCalledWith(expect.objectContaining({
      action: 'provider.plugin.echo', unitId: 'garden', groupWid: 'garden@g.us',
      requiresCurrentManagedGroupMembership: true, currentManagedGroupMembershipMode: 'effective_unit'
    }));
    explainPermission.mockResolvedValue({ allowed: false, reasons: ['Membership revoked'] });
    await expect(tool.run(context, {})).rejects.toThrow('Permission denied');
    expect(handler).not.toHaveBeenCalled();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('calls registered services with validated input and output', async () => {
    const audit = auditMock();
    const registry = new PluginServiceRegistry({
      pluginManager: managerMock({ 'provider.plugin': true, 'caller.plugin': true }),
      identityAddresses: identityAddressesMock(),
      audit,
      logger
    });
    const handler = vi.fn(async (input: { value: string }) => ({ text: input.value.toUpperCase() }));

    registry.register({ manifest: manifest({
      pluginId: 'caller.plugin',
      ownedData: [{ resource: 'transport.poll-history' }],
      services: []
    }) }, undefined);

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
      unitId: 'scope-1',
      input: { value: 'ok' }
    })).resolves.toEqual({ text: 'OK' });
    expect(handler).toHaveBeenCalledWith({ value: 'ok' }, expect.objectContaining({
      callerPluginId: 'caller.plugin',
      callerOwnedData: [{ resource: 'transport.poll-history' }],
      providerPluginId: 'provider.plugin',
      unitId: 'scope-1'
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
      unitId: 'scope-1',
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
      unitId: 'scope-1',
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
      unitId: 'scope-1',
      input: { ok: true }
    });
    await expect(registry.forPlugin('caller.plugin').call({
      serviceId: 'provider.plugin.v1',
      method: 'mutate',
      unitId: 'scope-1',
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

    const call = registry.forPlugin('caller.plugin').call({
      serviceId: 'provider.plugin.v1',
      method: 'echo',
      unitId: 'scope-1',
      input: {}
    });
    await expect(call).rejects.toThrow('caller caller.plugin is not enabled');
    await expect(call).rejects.toBeInstanceOf(PluginServiceNotInvokedError);
  });

  it('allows a disabled caller only during a platform-owned installed job invocation', async () => {
    const registry = new PluginServiceRegistry({
      pluginManager: managerMock({ 'provider.plugin': true, 'caller.plugin': false }),
      identityAddresses: identityAddressesMock(),
      audit: auditMock(),
      logger
    });
    registry.register({ manifest: manifest() }, [registration()]);
    const call = () => registry.forPlugin('caller.plugin').call({
      serviceId: 'provider.plugin.v1',
      method: 'echo',
      unitId: 'scope-1',
      input: {}
    });

    await expect(call()).rejects.toThrow('caller caller.plugin is not enabled');
    await registry.runWithInstalledJob('caller.plugin', 'poll.publish', async () => {
      await expect(call()).resolves.toEqual({ ok: true });
    });
    await expect(call()).rejects.toThrow('caller caller.plugin is not enabled');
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
      unitId: 'scope-1',
      input: {}
    })).resolves.toEqual({ ok: true });
  });

  it('aborts a timed-out mutation and waits for its handler to quiesce', async () => {
    let releasePreflight!: () => void;
    const preflight = new Promise<void>((resolve) => {
      releasePreflight = resolve;
    });
    let observedAbort!: () => void;
    const handlerAborted = new Promise<void>((resolve) => {
      observedAbort = resolve;
    });
    const providerMutation = vi.fn();
    const registry = new PluginServiceRegistry({
      pluginManager: managerMock({ 'provider.plugin': true, 'caller.plugin': true }),
      identityAddresses: identityAddressesMock(),
      audit: auditMock(),
      logger,
      defaultTimeoutMs: 5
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
        inputSchema: z.object({}),
        outputSchema: z.object({ ok: z.boolean() }),
        handler: async (_input, context) => {
          context.signal?.addEventListener('abort', observedAbort, { once: true });
          await preflight;
          if (context.signal?.aborted) {
            throw new Error('mutation handler quiesced after cancellation');
          }
          providerMutation();
          return { ok: true };
        }
      }]
    }]);

    const call = registry.forPlugin('caller.plugin').call({
      serviceId: 'provider.plugin.v1',
      method: 'mutate',
      unitId: 'scope-1',
      input: {}
    });
    let settled = false;
    void call.then(
      () => { settled = true; },
      () => { settled = true; }
    );

    await handlerAborted;
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(providerMutation).not.toHaveBeenCalled();

    releasePreflight();
    await expect(call).rejects.toThrow('mutation handler quiesced after cancellation');
    expect(providerMutation).not.toHaveBeenCalled();
  });

  it('returns a successful mutation result when the handler finishes after the deadline', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const completion = new Promise<void>((resolve) => { release = resolve; });
    const registry = new PluginServiceRegistry({
      pluginManager: managerMock({ 'provider.plugin': true, 'caller.plugin': true }),
      identityAddresses: identityAddressesMock(),
      audit: auditMock(),
      logger,
      defaultTimeoutMs: 5
    });
    registry.register({ manifest: manifest({
      services: [{ serviceId: 'provider.plugin.v1', methods: [{ name: 'mutate', access: 'mutation' }] }]
    }) }, [{ serviceId: 'provider.plugin.v1', methods: [{
      name: 'mutate',
      access: 'mutation',
      inputSchema: z.object({}),
      outputSchema: z.object({ ok: z.boolean() }),
      handler: async () => { await completion; return { ok: true }; }
    }] }]);
    const call = registry.forPlugin('caller.plugin').call({
      serviceId: 'provider.plugin.v1', method: 'mutate', unitId: 'scope-1', input: {}
    });
    await vi.advanceTimersByTimeAsync(5);
    release();
    await expect(call).resolves.toEqual({ ok: true });
  });

  it('applies one total deadline to preparation and never enters the handler after timeout', async () => {
    vi.useFakeTimers();
    let releasePreparation!: () => void;
    const preparation = new Promise<void>((resolve) => {
      releasePreparation = resolve;
    });
    let markPreparationEntered!: () => void;
    const preparationEntered = new Promise<void>((resolve) => {
      markPreparationEntered = resolve;
    });
    const handler = vi.fn(async () => ({ ok: true }));
    const registry = new PluginServiceRegistry({
      pluginManager: {
        isEnabled: vi.fn(async () => {
          markPreparationEntered();
          await preparation;
          return true;
        })
      },
      identityAddresses: identityAddressesMock(),
      audit: auditMock(),
      logger,
      defaultTimeoutMs: 5
    });
    registry.register({ manifest: manifest() }, [{
      ...registration(),
      methods: [{
        ...registration().methods[0]!,
        handler
      }]
    }]);

    const call = registry.forPlugin('caller.plugin').call({
      serviceId: 'provider.plugin.v1',
      method: 'echo',
      unitId: 'scope-1',
      input: {}
    });
    let settled = false;
    void call.then(
      () => { settled = true; },
      () => { settled = true; }
    );

    await preparationEntered;
    await vi.advanceTimersByTimeAsync(5);
    expect(settled).toBe(false);
    expect(handler).not.toHaveBeenCalled();

    releasePreparation();
    await expect(call).rejects.toBeInstanceOf(PluginServiceNotInvokedError);
    await expect(call).rejects.toThrow('timed out after 5ms');
    expect(handler).not.toHaveBeenCalled();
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
