import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { DEFAULT_PERMISSION_ACTIONS } from '../src/authz/permissions';
import { BUNDLED_PLUGINS, PLUGIN_MANIFESTS } from '../src/platform/plugins/registry';
import { validatePluginManifest, type PluginManifest } from '../src/platform/plugins/manifest';
import { registerAccountCommands } from '../src/core/accountManager/commands';
import { registerPluginCommands } from '../src/platform/plugins/manager/commands';
import { registerGroupCommands } from '../src/core/groupManager/commands';
import { registerOwnerCommands } from '../src/core/ownerManager/commands';
import { registerPermissionCommands } from '../src/core/permissionManager/commands';
import { registerScopeCommands } from '../src/core/scopeManager/commands';
import { registerSubownerCommands } from '../src/core/subownerManager/commands';
import { I18nService, registerLanguageCommands } from '../src/core/i18n';
import { CommandRouter } from '../src/router/commandRouter';
import { registerHelpCommand } from '../src/router/help';
import { assertHelpCoverage } from '../src/router/helpCoverage';
import { MemoryPluginEphemeralStore } from '../src/platform/plugins/runtime/pluginEphemeralStore';
import { MemoryPluginDataStore } from './platform/plugins/official/testUtils';

describe('plugin manifests', () => {
  it('declares valid installed plugin IDs and commands', () => {
    for (const manifest of PLUGIN_MANIFESTS) {
      expect(() => validatePluginManifest(manifest)).not.toThrow();
      expect(manifest.commands.length).toBeGreaterThan(0);
    }
  });

  it('references known permissions', () => {
    const known = new Set<string>(DEFAULT_PERMISSION_ACTIONS);
    for (const manifest of PLUGIN_MANIFESTS) {
      for (const permission of manifest.requiredPermissions) {
        expect(known.has(permission), `${manifest.pluginId} references ${permission}`).toBe(true);
      }
    }
  });

  it('validates compatibility and dependency declarations', () => {
    expect(() => validatePluginManifest(testManifest({
      coreApiRange: '>=0.1.0',
      dependencies: [
        { pluginId: 'vendor.other', versionRange: '^1.0.0' },
        { pluginId: 'vendor.optional', versionRange: '>=1.2.3', optional: true }
      ]
    }))).not.toThrow();

    expect(() => validatePluginManifest(testManifest({ coreApiRange: 'latest' })))
      .toThrow('Invalid coreApiRange');
    expect(() => validatePluginManifest(testManifest({ version: 'one' })))
      .toThrow('Invalid plugin version');
    expect(() => validatePluginManifest(testManifest({
      dependencies: [{ pluginId: 'Bad.Plugin', versionRange: '^1.0.0' }]
    }))).toThrow('Invalid dependency pluginId');
    expect(() => validatePluginManifest(testManifest({
      dependencies: [{ pluginId: 'vendor.other', versionRange: 'next' }]
    }))).toThrow('Invalid dependency range');
  });

  it('keeps plugin manifests, registered commands, and help metadata in sync', () => {
    const router = new CommandRouter();
    const i18n = new I18nService();

    registerHelpCommand(router);
    registerOwnerCommands(router, {} as never, {} as never, async () => undefined);
    registerSubownerCommands(router, {} as never);
    registerAccountCommands(router, {} as never);
    registerPermissionCommands(router, {} as never);
    registerGroupCommands(router, {} as never);
    registerScopeCommands(router, {} as never);
    registerPluginCommands(router, {} as never, {} as never);
    registerLanguageCommands(router, i18n);
    for (const plugin of BUNDLED_PLUGINS) {
      plugin.registerCommands?.({
        router,
        permissions: {} as never,
        config: {} as never,
        flowEngine: {} as never,
        queue: {} as never,
        i18n,
        pluginId: plugin.manifest.pluginId,
        manifest: plugin.manifest,
        dataStore: new MemoryPluginDataStore(),
        ephemeralStore: new MemoryPluginEphemeralStore(plugin.manifest.pluginId),
        configFor: async () => ({}),
        enabledFor: async () => true,
        setConfig: async () => undefined,
        enqueuePluginJob: async () => undefined
      });
    }

    expect(() => assertHelpCoverage(router.listCommands(), PLUGIN_MANIFESTS)).not.toThrow();
  });
});

function testManifest(overrides: Partial<PluginManifest> = {}): PluginManifest {
  return {
    pluginId: 'vendor.plugin',
    kind: 'managed_group',
    version: '1.2.3',
    coreApiRange: '>=0.1.0',
    messageNamespace: 'vendor.plugin',
    descriptionKey: 'vendor.plugin.description',
    defaultMessages: {
      'vendor.plugin.description': 'Test plugin.'
    },
    commands: ['/vendor run'],
    requiredPermissions: [],
    requiredBotCapabilities: [],
    configSchema: z.object({}).strict(),
    dangerousActions: [],
    backgroundJobs: [],
    ...overrides
  };
}
