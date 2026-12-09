import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { officialPluginInstallation } from './officialPluginInstallationsFixture';
import { appConfigSchema, APP_CONFIG_ENV_BOOTSTRAP_KEYS } from '../src/platform/config/runtimeConfig';
import {
  RUNTIME_BINDING_BOOTSTRAP_KEYS,
  CHAT_ARCHIVE_POLICY_SETTING_KEY,
  GROUP_CONTROL_GOVERNOR_SETTING_KEY,
  READ_RECEIPT_POLICY_SETTING_KEY,
  PLATFORM_BOOTSTRAP_KEYS
} from '../src/platform/config/configModel';
import {
  builtinActions,
  builtinControls,
  RUNTIME_BINDING_CONFIG_CONTROL_KEYS,
  BOOTSTRAP_ENV_KEYS,
  CHAT_ARCHIVE_CONTROL_PATHS,
  GROUP_CONTROL_GOVERNOR_CONTROL_PATHS,
  READ_RECEIPT_POLICY_CONTROL_PATHS,
  pluginControlCoverageIssues
} from '../src/platform/operatorConsole/controlCatalog';
import {
  OFFICIAL_CATALOG_PLUGINS,
  OFFICIAL_CATALOG_PLUGIN_CONTROLS,
  OFFICIAL_PLUGINS,
  OFFICIAL_PLUGIN_CONTROLS,
  OFFICIAL_PLUGIN_INTERNAL_CONFIG_PATHS
} from './officialPluginsFixture';
import {
  assertPluginOperatorConsoleRuntimeCoverage
} from '../src/platform/pluginRuntime/manager/pluginOperatorConsoleMetadata';
import {
  assertRuntimeManifestMatchesPackage,
  pluginPackageManifestSchema
} from '../src/platform/pluginRuntime/manager/pluginPackageManifest';
import { pluginRegistryIndexSchema } from '../src/platform/pluginRuntime/manager/pluginRegistryIndex';

describe('operator console control catalog coverage', () => {
  it('classifies every app config key as visible control or explicit internal entry', () => {
    const ids = new Set(builtinControls.map((control) => control.id));
    const storageKeys = new Set(builtinControls.map((control) => {
      if ('key' in control.storage) return control.storage.key;
      return control.id;
    }));
    for (const key of Object.keys(appConfigSchema.shape)) {
      expect(storageKeys.has(key) || ids.has(`internal.${key}`), `${key} missing catalog classification`).toBe(true);
    }
  });

  it('covers bootstrap and account config ownership boundaries', () => {
    const bootstrapKeys = new Set(builtinControls.flatMap((control) => control.storage.kind === 'compose-env' ? [control.storage.key] : []));
    const runtimeBindingKeys = new Set(builtinControls.flatMap((control) => control.storage.kind === 'runtime-binding-config' ? [control.storage.key] : []));

    for (const key of APP_CONFIG_ENV_BOOTSTRAP_KEYS) expect(bootstrapKeys.has(key) || runtimeBindingKeys.has(key), key).toBe(true);
    for (const key of BOOTSTRAP_ENV_KEYS) expect(bootstrapKeys.has(key), key).toBe(true);
    for (const key of PLATFORM_BOOTSTRAP_KEYS) expect(bootstrapKeys.has(key) || builtinControls.some((control) => control.id === `internal.${key}`), key).toBe(true);
    for (const key of RUNTIME_BINDING_BOOTSTRAP_KEYS) expect(runtimeBindingKeys.has(key) || builtinControls.some((control) => control.id === `internal.${key}`), key).toBe(true);
    for (const key of RUNTIME_BINDING_CONFIG_CONTROL_KEYS) expect(runtimeBindingKeys.has(key), key).toBe(true);
  });

  it('covers known RuntimeSetting keys and chat archive fields', () => {
    const runtimeControls = builtinControls.filter((control) => control.storage.kind === 'runtime-setting');
    for (const path of CHAT_ARCHIVE_CONTROL_PATHS) {
      expect(runtimeControls.find((control) =>
        control.storage.kind === 'runtime-setting' &&
        control.storage.key === CHAT_ARCHIVE_POLICY_SETTING_KEY &&
        control.storage.path === path
      ), path).toMatchObject({
        id: `runtime.chatArchive.${path}`,
        domain: 'chat-archive',
        section: path === 'noticeTemplate' ? 'Private archive notice' : 'Chat Archive Policy'
      });
    }
    for (const path of GROUP_CONTROL_GOVERNOR_CONTROL_PATHS) {
      expect(runtimeControls.find((control) =>
        control.storage.kind === 'runtime-setting' &&
        control.storage.key === GROUP_CONTROL_GOVERNOR_SETTING_KEY &&
        control.storage.path === path
      ), path).toMatchObject({
        id: `runtime.transport.groupControlGovernor.${path}`,
        domain: 'whatsapp-accounts-providers',
        section: 'Group Control Traffic',
        restartRequirement: 'NO_RESTART'
      });
    }
    for (const path of READ_RECEIPT_POLICY_CONTROL_PATHS) {
      expect(runtimeControls.find((control) =>
        control.storage.kind === 'runtime-setting' &&
        control.storage.key === READ_RECEIPT_POLICY_SETTING_KEY &&
        control.storage.path === path
      ), path).toMatchObject({
        id: `runtime.transport.readReceipts.${path}`,
        domain: 'whatsapp-accounts-providers',
        section: 'Read Receipts',
        restartRequirement: 'NO_RESTART',
        schema: { type: 'enum' }
      });
    }
  });

  it('offers no primary-provider choice and no Baileys setting: each bot has one WhatsApp connection', () => {
    const visible = builtinControls.filter((control) => control.visibility !== 'internal');
    for (const control of visible) {
      expect(`${control.label} ${control.description}`, control.id).not.toMatch(/baileys|primary socket provider|secondary socket|feature.provider/i);
      if (control.storage.kind === 'runtime-binding-config') {
        expect(control.storage.key, control.id).not.toMatch(/^WA_(PRIMARY_TRANSPORT_PROVIDER|BAILEYS_)/);
      }
    }
    // Old stored values stay classified, read-only: the console writes whatsmeow to the primary-provider key itself.
    for (const key of ['WA_PRIMARY_TRANSPORT_PROVIDER', 'WA_BAILEYS_AUTH_PATH', 'WA_BAILEYS_PASSKEY_SIGNER_MODULE']) {
      expect(builtinControls.find((control) => control.id === `internal.${key}`), key).toMatchObject({
        visibility: 'internal',
        configurable: false,
        storage: { kind: 'runtime-binding-config', key }
      });
      expect(RUNTIME_BINDING_CONFIG_CONTROL_KEYS as readonly string[], key).not.toContain(key);
    }
  });

  it('requires safety metadata for dangerous, mutable, sensitive, numeric, and enum controls', () => {
    for (const control of [...builtinControls, ...OFFICIAL_PLUGIN_CONTROLS]) {
      if (control.dangerous) expect(control.confirmation?.required, control.id).toBe(true);
      if (control.configurable) expect(Boolean(control.auditAction || control.auditExemptReason), control.id).toBe(true);
      if (control.storage.kind === 'plugin-scope-config') expect(control.ui.helpText?.trim(), control.id).toBeTruthy();
      if (!/SECRET_PROVIDER/i.test(control.id) && /TOKEN|SECRET|PASSWORD|KEY|DATABASE_URL|REDIS_URL|VAULT_TOKEN/i.test(control.id)) expect(control.sensitivity.sensitive, control.id).toBe(true);
      if (['port', 'milliseconds', 'seconds', 'minutes', 'days', 'bytes'].includes(String(control.schema.unit))) {
        expect(control.schema.min, control.id).toBeTypeOf('number');
        expect(control.schema.max, control.id).toBeTypeOf('number');
      }
      if (control.schema.type === 'enum') expect(control.schema.enum?.every((option) => option.label), control.id).toBe(true);
    }
    for (const action of builtinActions) {
      if (action.dangerous) expect(action.confirmation?.required, action.id).toBe(true);
      expect(action.inputSchema, action.id).toBeTruthy();
    }
  });

  it('keeps scope-wide address book backfill metadata optional for chatId', () => {
    const action = builtinActions.find((candidate) => candidate.id === 'official.address-book-sync.backfill');
    const properties = action?.inputSchema.type === 'object' ? action.inputSchema.properties : undefined;

    expect(properties?.scopeId?.required).toBe(true);
    expect(properties?.chatId?.required).not.toBe(true);
    expect(action?.defaultInput).toEqual({ mode: 'unknown-members', dryRun: false });
  });

  it('covers all official plugin config paths with curated descriptors', () => {
    expect(OFFICIAL_PLUGIN_INTERNAL_CONFIG_PATHS).toContainEqual({
      pluginId: 'official.poll-assistant',
      path: 'messages.templateVersion',
      reason: expect.stringContaining('migration')
    });
    expect(pluginControlCoverageIssues({
      plugins: OFFICIAL_PLUGINS,
      controls: OFFICIAL_PLUGIN_CONTROLS,
      internalPaths: OFFICIAL_PLUGIN_INTERNAL_CONFIG_PATHS
    })).toEqual([]);
  });

  it('keeps official catalog package metadata aligned with curated controls', () => {
    const index = pluginRegistryIndexSchema.parse(JSON.parse(readFileSync(
      path.join(process.cwd(), '.cache/official-plugin-tests/index.json'),
      'utf8'
    )));
    // Sticker Thief publishes its console controls as package metadata (wa-plugin.json); it has no
    // curated descriptors, so it is the one registry plugin outside this fixture set.
    const packageMetadataOnly = new Set(['official.sticker-thief']);
    expect(index.plugins.map((plugin) => plugin.pluginId).filter((pluginId) => !packageMetadataOnly.has(pluginId)).sort()).toEqual(
      OFFICIAL_CATALOG_PLUGINS.map((plugin) => plugin.manifest.pluginId).sort()
    );

    for (const plugin of OFFICIAL_CATALOG_PLUGINS) {
      const packageDir = plugin.manifest.pluginId.replace(/^official\./, '');
      const installedPackageDir = officialPluginInstallation(plugin.manifest.pluginId).installedPath;
      const packageManifest = pluginPackageManifestSchema.parse(JSON.parse(readFileSync(
        path.join(installedPackageDir, 'wa-plugin.json'),
        'utf8'
      )));
      expect(packageManifest.pluginId).toBe(plugin.manifest.pluginId);
      expect(() => assertRuntimeManifestMatchesPackage(plugin.manifest, packageManifest)).not.toThrow();
      const registryVersion = index.plugins
        .find((entry) => entry.pluginId === plugin.manifest.pluginId)
        ?.versions.find((version) => version.version === packageManifest.version);
      expect(registryVersion).toBeTruthy();
      expect(registryVersion?.dataVersion).toBe(packageManifest.dataVersion);
      expect(registryVersion?.backgroundJobs).toEqual(packageManifest.backgroundJobs);
      expect(registryVersion?.externalActions).toEqual(packageManifest.externalActions);
      expect(packageManifest.operatorConsole.controls.map((control) => control.id).sort()).toEqual(
        OFFICIAL_CATALOG_PLUGIN_CONTROLS
          .filter((control) => control.storage.kind === 'plugin-scope-config' && control.storage.pluginId === plugin.manifest.pluginId)
          .map((control) => control.id)
          .sort()
      );
      expect(() => assertPluginOperatorConsoleRuntimeCoverage({
        pluginId: plugin.manifest.pluginId,
        actualConfigDefaults: plugin.manifest.configSchema.parse({}),
        metadata: packageManifest.operatorConsole
      })).not.toThrow();
      for (const database of packageManifest.databases) {
        const sourceMigrations = readdirSync(path.join(
          process.cwd(),
          '.cache/official-plugin-tests',
          packageDir,
          database.migrations
        )).sort();
        const packagedMigrations = readdirSync(path.join(
          installedPackageDir,
          database.migrations
        )).sort();
        expect(packagedMigrations, `${packageManifest.pluginId}:${database.name}`).toEqual(sourceMigrations);
        for (const migration of sourceMigrations) {
          expect(readFileSync(path.join(
            installedPackageDir,
            database.migrations,
            migration
          ), 'utf8'), `${packageManifest.pluginId}:${database.name}:${migration}`).toBe(readFileSync(path.join(
            process.cwd(),
            '.cache/official-plugin-tests',
            packageDir,
            database.migrations,
            migration
          ), 'utf8'));
        }
      }
    }
  });

  it('advertises only the explicit Community Events command family from operator controls', () => {
    const expectedConfigCommands = ['/event new', '/event edit', '/event status'];
    const expectedPanelCommands = ['/event list', '/event edit', '/event cancel'];
    const sourceControls = OFFICIAL_PLUGIN_CONTROLS.filter((control) =>
      control.storage.kind === 'plugin-scope-config' &&
      control.storage.pluginId === 'official.community-events'
    );
    const eventPanel = OFFICIAL_PLUGIN_CONTROLS.find((control) =>
      control.id === 'plugin.official.community-events.eventsPanel'
    );
    const packageManifest = pluginPackageManifestSchema.parse(JSON.parse(readFileSync(
      path.join(process.cwd(), '.cache/official-plugin-tests/community-events/wa-plugin.json'),
      'utf8'
    )));
    const registry = pluginRegistryIndexSchema.parse(JSON.parse(readFileSync(
      path.join(process.cwd(), '.cache/official-plugin-tests/index.json'),
      'utf8'
    )));
    const registryVersion = registry.plugins
      .find((plugin) => plugin.pluginId === 'official.community-events')
      ?.versions.find((version) => version.version === packageManifest.version);

    expect(sourceControls).not.toHaveLength(0);
    expect(sourceControls.every((control) =>
      JSON.stringify(control.relatedCommandIds) === JSON.stringify(expectedConfigCommands)
    )).toBe(true);
    expect(eventPanel?.relatedCommandIds).toEqual(expectedPanelCommands);
    expect(packageManifest.operatorConsole.controls.filter(control => control.path !== 'messages').every((control) =>
      JSON.stringify(control.relatedCommandIds) === JSON.stringify(expectedConfigCommands)
    )).toBe(true);
    expect(registryVersion?.operatorConsole?.controls.filter(control => control.path !== 'messages').every((control) =>
      JSON.stringify(control.relatedCommandIds) === JSON.stringify(expectedConfigCommands)
    )).toBe(true);
  });
});
