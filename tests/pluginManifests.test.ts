import { describe, expect, it } from 'vitest';
import { DEFAULT_PERMISSION_ACTIONS } from '../src/authz/permissions';
import { PLUGIN_MANIFESTS } from '../src/plugins/pluginRegistry';
import { validatePluginManifest } from '../src/plugins/pluginManifest';
import { registerAccountCommands } from '../src/core/accountManager/commands';
import { registerPluginCommands } from '../src/core/pluginManager/commands';
import { registerGroupCommands } from '../src/core/groupManager/commands';
import { registerOwnerCommands } from '../src/core/ownerManager/commands';
import { registerPermissionCommands } from '../src/core/permissionManager/commands';
import { registerScopeCommands } from '../src/core/scopeManager/commands';
import { registerSubownerCommands } from '../src/core/subownerManager/commands';
import { I18nService, registerLanguageCommands } from '../src/core/i18n';
import { CommandRouter } from '../src/router/commandRouter';
import { registerHelpCommand } from '../src/router/help';
import { assertHelpCoverage } from '../src/router/helpCoverage';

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

    expect(() => assertHelpCoverage(router.listCommands(), PLUGIN_MANIFESTS)).not.toThrow();
  });
});
