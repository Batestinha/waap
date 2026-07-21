import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { appConfigSchema, APP_CONFIG_ENV_BOOTSTRAP_KEYS } from '../src/platform/config/runtimeConfig';
import { RUNTIME_BINDING_BOOTSTRAP_KEYS, CHAT_ARCHIVE_POLICY_SETTING_KEY, PLATFORM_BOOTSTRAP_KEYS } from '../src/platform/config/configModel';
import { builtinActions, builtinControls, RUNTIME_BINDING_CONFIG_CONTROL_KEYS, BOOTSTRAP_ENV_KEYS, CHAT_ARCHIVE_CONTROL_PATHS, pluginControlCoverageIssues } from '../src/platform/operatorConsole/controlCatalog';
import {
  OFFICIAL_CATALOG_PLUGINS,
  OFFICIAL_CATALOG_PLUGIN_CONTROLS,
  OFFICIAL_PLUGINS,
  OFFICIAL_PLUGIN_CONTROLS,
  OFFICIAL_PLUGIN_INTERNAL_CONFIG_PATHS
} from '../src/plugins/official';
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
    expect(runtimeControls.every((control) => control.storage.kind === 'runtime-setting' && control.storage.key === CHAT_ARCHIVE_POLICY_SETTING_KEY)).toBe(true);
    for (const path of CHAT_ARCHIVE_CONTROL_PATHS) {
      expect(runtimeControls.some((control) => control.storage.kind === 'runtime-setting' && control.storage.path === path), path).toBe(true);
    }
  });

  it('advertises whatsmeow as the default primary socket provider', () => {
    const control = builtinControls.find((entry) =>
      entry.storage.kind === 'runtime-binding-config' && entry.storage.key === 'WA_PRIMARY_TRANSPORT_PROVIDER'
    );

    expect(control).toMatchObject({
      defaultValue: 'whatsmeow',
      schema: {
        type: 'enum',
        enum: expect.arrayContaining([
          expect.objectContaining({ value: 'whatsmeow' }),
          expect.objectContaining({ value: 'baileys' })
        ])
      }
    });
    expect(control?.schema.type === 'enum' ? (control.schema.enum ?? []).map((entry) => entry.value) : []).not.toContain('web');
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

  it('covers all official plugin config paths with curated descriptors', () => {
    expect(pluginControlCoverageIssues({
      plugins: OFFICIAL_PLUGINS,
      controls: OFFICIAL_PLUGIN_CONTROLS,
      internalPaths: OFFICIAL_PLUGIN_INTERNAL_CONFIG_PATHS
    })).toEqual([]);
  });

  it('exposes newcomer guide command and family selectors through dynamic options', () => {
    const controls = new Map(OFFICIAL_PLUGIN_CONTROLS.map((control) => [control.id, control]));

    expect(controls.get('plugin.official.onboarding-rules.newcomerGuide.includeCommands')?.ui.dynamicOptions).toEqual({
      source: 'command-inventory',
      filter: { newcomerGuideEligible: true, includeDangerous: true }
    });
    expect(controls.get('plugin.official.onboarding-rules.newcomerGuide.excludeCommands')?.ui.dynamicOptions).toEqual({
      source: 'command-inventory',
      filter: { newcomerGuideEligible: true, includeDangerous: true }
    });
    expect(controls.get('plugin.official.onboarding-rules.newcomerGuide.includeFamilies')?.ui.dynamicOptions).toEqual({
      source: 'command-families',
      filter: { newcomerGuideEligible: true, includeDangerous: true }
    });
    expect(controls.get('plugin.official.onboarding-rules.newcomerGuide.excludeFamilies')?.ui.dynamicOptions).toEqual({
      source: 'command-families',
      filter: { newcomerGuideEligible: true, includeDangerous: true }
    });
  });

  it('keeps official catalog package metadata aligned with curated controls', () => {
    const index = pluginRegistryIndexSchema.parse(JSON.parse(readFileSync(
      path.join(process.cwd(), 'src/plugins/official-catalog/index.json'),
      'utf8'
    )));
    expect(index.plugins.map((plugin) => plugin.pluginId).sort()).toEqual(
      OFFICIAL_CATALOG_PLUGINS.map((plugin) => plugin.manifest.pluginId).sort()
    );

    for (const plugin of OFFICIAL_CATALOG_PLUGINS) {
      const packageDir = plugin.manifest.pluginId.replace(/^official\./, '');
      const packageManifest = pluginPackageManifestSchema.parse(JSON.parse(readFileSync(
        path.join(process.cwd(), 'src/plugins/official-catalog', packageDir, 'wa-plugin.json'),
        'utf8'
      )));
      expect(packageManifest.pluginId).toBe(plugin.manifest.pluginId);
      expect(() => assertRuntimeManifestMatchesPackage(plugin.manifest, packageManifest)).not.toThrow();
      const registryVersion = index.plugins
        .find((entry) => entry.pluginId === plugin.manifest.pluginId)
        ?.versions.find((version) => version.version === packageManifest.version);
      expect(registryVersion).toBeTruthy();
      expect(registryVersion?.backgroundJobs).toEqual(packageManifest.backgroundJobs);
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
    }
  });
});
