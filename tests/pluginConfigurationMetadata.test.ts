import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { pluginConfigurationMetadataSchema, pluginConfigurationPermissionActions } from '../packages/plugin-sdk/src/configuration';
import { pluginPackageManifestSchema, assertRuntimeManifestMatchesPackage } from '../src/platform/pluginRuntime/manager/pluginPackageManifest';
import { pluginPackageControlDescriptors } from '../src/platform/operatorConsole/controlCatalog/pluginPackageControls';
import { pluginConfigControls, registerPluginConfigControls } from '../src/platform/pluginRuntime/runtime/pluginConfigControls';
import { buildAssistantContext, parseAssistantConfig } from '../src/platform/nlAssistant';

function fixture() {
  return pluginPackageManifestSchema.parse({
    schemaVersion: 1, pluginId: 'fixture.garden', name: 'Garden', description: 'Garden fixture',
    kind: 'managed_group', version: '1.0.0', coreApiRange: '^0.3.3', entrypoint: 'dist/index.js',
    messageNamespace: 'fixture.garden', descriptionKey: 'fixture.garden.description',
    commands: ['/garden'], cancellation: { workflows: [] },
    externalActions: [{ actionId: 'fixture.garden.refresh', access: 'mutation', binding: 'account', description: 'Refresh fixture' }],
    configuration: { changedActionId: 'fixture.garden.refresh', permissionDeclarations: [
      { arrayPath: 'beds', prefix: 'garden.plant.', valuePaths: ['permissionSuffix', 'id'] }
    ] },
    operatorConsole: { configPaths: ['enabled', 'credential'], controls: [
      { path: 'enabled', label: 'Enabled', description: 'Enable garden', order: 1,
        schema: { type: 'boolean' }, ui: { widget: 'toggle', helpText: 'Enable garden' } },
      { path: 'credential', label: 'Credential', description: 'Garden credential', order: 2,
        schema: { type: 'secret' }, ui: { widget: 'secret', helpText: 'Garden credential' },
        sensitivity: { sensitive: true, redact: 'configured-state' } }
    ] }
  });
}

describe('plugin configuration metadata', () => {
  it('binds scope enablement to the installed provider\'s declared operator mutation', () => {
    const packaged = fixture();
    const operation = { operationId: 'fixture.garden.unitEnabled', access: 'mutation', authorization: 'operator', description: 'Prepare garden' };
    const candidate = { ...packaged, consoleOperations: [operation],
      configuration: { ...packaged.configuration, profileEnabledOperationId: operation.operationId } };
    expect(() => pluginPackageManifestSchema.parse(candidate)).not.toThrow();
    for (const profileEnabledOperationId of ['other.plugin.unitEnabled', 'fixture.garden.undeclared']) {
      expect(() => pluginPackageManifestSchema.parse({ ...candidate,
        configuration: { ...candidate.configuration, profileEnabledOperationId } })).toThrow('owned, declared');
    }
    for (const overrides of [{ access: 'read' }, { authorization: 'resource-token' }]) {
      expect(() => pluginPackageManifestSchema.parse({ ...candidate, consoleOperations: [{ ...operation, ...overrides }] })).toThrow();
    }
  });

  it('binds changes to an owned declared account action and binds that metadata to signed packages', () => {
    const packaged = fixture();
    const runtime = { ...packaged, configSchema: z.object({}), defaultMessages: { 'fixture.garden.description': 'Garden' } };
    expect(() => assertRuntimeManifestMatchesPackage(runtime, packaged)).not.toThrow();
    for (const changedActionId of ['other.plugin.refresh', 'fixture.garden.undeclared']) {
      expect(() => pluginPackageManifestSchema.parse({ ...packaged,
        configuration: { ...packaged.configuration, changedActionId } })).toThrow('owned, declared');
    }
    for (const declaration of [{ access: 'read', binding: 'account' }, { access: 'mutation', binding: 'unit' }]) {
      expect(() => pluginPackageManifestSchema.parse({ ...packaged,
        externalActions: [{ ...packaged.externalActions[0], ...declaration }] })).toThrow();
    }
    expect(() => assertRuntimeManifestMatchesPackage({ ...runtime,
      configuration: { ...runtime.configuration!, permissionDeclarations: [] } }, packaged)).toThrow('configuration');
  });

  it('registers deduplicated permission identifiers from validated configuration without granting them', () => {
    const metadata = fixture().configuration;
    const config = { beds: [{ id: 'roses', permissionSuffix: ' floral ' }, { id: 'herbs', permissionSuffix: '' },
      { id: 'other', permissionSuffix: 'floral' }, {}, Object.create({ id: 'inherited' })] };
    expect(pluginConfigurationPermissionActions(metadata, config)).toEqual(['garden.plant.floral', 'garden.plant.herbs']);
    expect(pluginConfigurationPermissionActions(metadata, {})).toEqual([]);
    expect(() => pluginConfigurationMetadataSchema.parse({ permissionDeclarations: [
      { arrayPath: '../beds', prefix: 'garden.plant.', valuePaths: ['id'] }
    ] })).toThrow();
  });

  it('uses installed control metadata for an unrelated assistant provider while redacting secrets', async () => {
    const packaged = fixture();
    const manifest = { ...packaged, configSchema: z.object({}), defaultMessages: { 'fixture.garden.description': 'Garden' } };
    const controls = pluginPackageControlDescriptors({ pluginId: manifest.pluginId, pluginName: packaged.name,
      operatorConsole: packaged.operatorConsole });
    registerPluginConfigControls(manifest, controls);
    expect(pluginConfigControls({ ...manifest })).toEqual([]);
    const context = await buildAssistantContext({ plane: 'managed_group', unitId: 'scope', actorWid: 'actor@c.us',
      assistantConfig: parseAssistantConfig({ enabled: true }), permission: { allowed: true, reasons: [] },
      catalog: { listManifests: () => [manifest], enabledFor: async () => true,
        configFor: async () => ({ enabled: true, credential: 'private-fixture-value' }) } });
    expect(context.plugins[0]?.config.flags).toMatchObject({ enabled: true });
    expect(JSON.stringify(context.plugins)).not.toContain('private-fixture-value');
    expect(context.plugins[0]?.config.summary).toContain('credential=configured');
  });

  it('shows a packaged control declared configurable: false without letting the console change it', () => {
    const packaged = fixture();
    const [first, ...rest] = packaged.operatorConsole.controls;
    const controls = pluginPackageControlDescriptors({ pluginId: packaged.pluginId, pluginName: packaged.name,
      operatorConsole: { ...packaged.operatorConsole, controls: [{ ...first!, configurable: false }, ...rest] } });
    expect(controls[0]?.configurable).toBe(false);
    expect(controls.slice(1).every(control => control.configurable)).toBe(true);
  });
});
