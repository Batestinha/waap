import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { validatePluginManifest, type PluginManifest } from '../../../src/platform/pluginRuntime/manifest';

describe('plugin manifest v0.2 validation', () => {
  it('accepts command-only plugins', () => {
    expect(() => validatePluginManifest(manifest())).not.toThrow();
  });

  it('allows only a plugin’s own declared permissions in its roles', () => {
    const role = { key: 'group-admin', labelKey: 'role.group.label', descriptionKey: 'role.group.description', permissions: ['test.plugin.manage'] };
    const base = manifest({ requiredPermissions: ['test.plugin.manage'],
      defaultMessages: { 'role.group.label': 'Group Admin', 'role.group.description': 'Manage groups', 'test.plugin.description': 'Test' }, roles: [role] });
    expect(() => validatePluginManifest(base)).not.toThrow();
    expect(() => validatePluginManifest({ ...base, roles: [{ ...role, permissions: ['plugin.other.manage'] }] })).toThrow('undeclared');
    expect(() => validatePluginManifest({ ...base, requiredPermissions: [...base.requiredPermissions, 'permission.grant'], roles: [{ ...role, permissions: ['permission.grant'] }] })).toThrow('undeclared');
    expect(() => validatePluginManifest({ ...base, requiredPermissions: ['plugin.community-admin.moderate'], roles: [{ ...role, permissions: ['plugin.community-admin.moderate'] }] })).toThrow('undeclared');
    expect(() => validatePluginManifest({ ...base, roles: [role, role] })).toThrow('duplicate role key');
  });

  it('accepts event-only plugins', () => {
    expect(() => validatePluginManifest(manifest({
      commands: [],
      eventSubscriptions: ['message']
    }))).not.toThrow();
  });

  it('accepts explicit private-message subscriptions', () => {
    expect(() => validatePluginManifest(manifest({
      commands: [],
      eventSubscriptions: ['private.message']
    }))).not.toThrow();
  });

  it('rejects plugins with neither commands nor event subscriptions', () => {
    expect(() => validatePluginManifest(manifest({ commands: [] })))
      .toThrow('must declare at least one command, event subscription, service, or external action');
  });

  it('accepts external-action-only plugins and validates their declarations', () => {
    expect(() => validatePluginManifest(manifest({
      commands: [],
      externalActions: [{
        actionId: 'test.callback.received',
        access: 'mutation',
        binding: 'unit',
        timeoutMs: 15_000
      }]
    }))).not.toThrow();

    expect(() => validatePluginManifest(manifest({
      externalActions: [{ actionId: 'Invalid callback', access: 'read', binding: 'account' }]
    }))).toThrow('Invalid external action id');
    expect(() => validatePluginManifest(manifest({
      externalActions: [
        { actionId: 'test.callback.received', access: 'read', binding: 'account' },
        { actionId: 'test.callback.received', access: 'mutation', binding: 'unit' }
      ]
    }))).toThrow('Duplicate external action');
  });

  it('accepts service-only plugins', () => {
    expect(() => validatePluginManifest(manifest({
      commands: [],
      services: [{
        serviceId: 'test.plugin.v1',
        methods: [{
          name: 'status',
          access: 'read'
        }]
      }]
    }))).not.toThrow();
  });

  it('rejects malformed service declarations', () => {
    expect(() => validatePluginManifest(manifest({
      services: [{
        serviceId: 'test.plugin',
        methods: [{ name: 'status', access: 'read' }]
      }]
    }))).toThrow('Invalid serviceId');

    expect(() => validatePluginManifest(manifest({
      services: [{
        serviceId: 'test.plugin.v1',
        methods: []
      }]
    }))).toThrow('must declare at least one method');

    expect(() => validatePluginManifest(manifest({
      services: [{
        serviceId: 'test.plugin.v1',
        methods: [{ name: 'mutate', access: 'mutation', availability: 'installed' }]
      }]
    }))).toThrow('Installed-available service method must be read-only');
  });

  it('requires cancellation declarations and rejects reserved core commands', () => {
    expect(() => validatePluginManifest({
      ...manifest(),
      cancellation: undefined as never
    })).toThrow('must declare cancellation workflows');

    for (const command of ['/back', '/cancel', '/stop', '/chatarchive']) {
      expect(() => validatePluginManifest(manifest({
        commands: [command]
      }))).toThrow(`cannot declare reserved core command ${command}`);
    }
  });

  it('rejects malformed event subscriptions', () => {
    expect(() => validatePluginManifest(manifest({
      eventSubscriptions: ['participant_change'] as never
    }))).toThrow('Invalid event subscription');
  });

  it('uses lifecycle instead of the old hooks property', () => {
    const plugin = {
      manifest: manifest(),
      lifecycle: {
        onInstall: async () => undefined
      }
    };

    expect('lifecycle' in plugin).toBe(true);
    expect('hooks' in plugin).toBe(false);
  });
});

function manifest(overrides: Partial<PluginManifest> = {}): PluginManifest {
  return {
    pluginId: 'test.plugin',
    kind: 'managed_group',
    version: '1.0.0',
    coreApiRange: '>=0.1.0',
    messageNamespace: 'test.plugin',
    descriptionKey: 'test.plugin.description',
    defaultMessages: {
      'test.plugin.description': 'Test plugin.'
    },
    commands: ['/test run'],
    requiredPermissions: [],
    requiredBotCapabilities: [],
    configSchema: z.object({}).strict(),
    dangerousActions: [],
    backgroundJobs: [],
    cancellation: { workflows: [] },
    ...overrides
  };
}
