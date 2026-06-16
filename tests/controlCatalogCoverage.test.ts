import { describe, expect, it } from 'vitest';
import { appConfigSchema, APP_CONFIG_ENV_BOOTSTRAP_KEYS } from '../src/platform/config/runtimeConfig';
import { BOT_INSTANCE_BOOTSTRAP_KEYS, CHAT_ARCHIVE_POLICY_SETTING_KEY, PLATFORM_BOOTSTRAP_KEYS } from '../src/platform/config/configModel';
import { builtinActions, builtinControls, BOT_INSTANCE_CONFIG_CONTROL_KEYS, BOOTSTRAP_ENV_KEYS, CHAT_ARCHIVE_CONTROL_PATHS } from '../src/platform/operatorConsole/controlCatalog';
import { OFFICIAL_PLUGIN_CONTROLS } from '../src/plugins/official';
import { moderationConfigSchema } from '../src/plugins/official/moderation-basic/config';
import { onboardingConfigSchema } from '../src/plugins/official/onboarding-rules/config';
import { schedulerConfigSchema } from '../src/plugins/official/scheduler-announcements/config';
import { insightsConfigSchema } from '../src/plugins/official/insights/config';
import { assistantConfigSchema } from '../src/plugins/official/nl-assistant/config';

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

  it('covers bootstrap and bot-instance config ownership boundaries', () => {
    const bootstrapKeys = new Set(builtinControls.flatMap((control) => control.storage.kind === 'compose-env' ? [control.storage.key] : []));
    const botInstanceKeys = new Set(builtinControls.flatMap((control) => control.storage.kind === 'bot-instance-config' ? [control.storage.key] : []));

    for (const key of APP_CONFIG_ENV_BOOTSTRAP_KEYS) expect(bootstrapKeys.has(key), key).toBe(true);
    for (const key of BOOTSTRAP_ENV_KEYS) expect(bootstrapKeys.has(key), key).toBe(true);
    for (const key of PLATFORM_BOOTSTRAP_KEYS) expect(bootstrapKeys.has(key) || builtinControls.some((control) => control.id === `internal.${key}`), key).toBe(true);
    for (const key of BOT_INSTANCE_BOOTSTRAP_KEYS) expect(botInstanceKeys.has(key) || builtinControls.some((control) => control.id === `internal.${key}`), key).toBe(true);
    for (const key of BOT_INSTANCE_CONFIG_CONTROL_KEYS) expect(botInstanceKeys.has(key), key).toBe(true);
  });

  it('covers known RuntimeSetting keys and chat archive fields', () => {
    const runtimeControls = builtinControls.filter((control) => control.storage.kind === 'runtime-setting');
    expect(runtimeControls.every((control) => control.storage.kind === 'runtime-setting' && control.storage.key === CHAT_ARCHIVE_POLICY_SETTING_KEY)).toBe(true);
    for (const path of CHAT_ARCHIVE_CONTROL_PATHS) {
      expect(runtimeControls.some((control) => control.storage.kind === 'runtime-setting' && control.storage.path === path), path).toBe(true);
    }
  });

  it('requires safety metadata for dangerous, mutable, sensitive, numeric, and enum controls', () => {
    for (const control of [...builtinControls, ...OFFICIAL_PLUGIN_CONTROLS]) {
      if (control.dangerous) expect(control.confirmation?.required, control.id).toBe(true);
      if (control.configurable) expect(Boolean(control.auditAction || control.auditExemptReason), control.id).toBe(true);
      if (!/SECRET_PROVIDER/i.test(control.id) && /TOKEN|SECRET|PASSWORD|KEY|DATABASE_URL|REDIS_URL|VAULT_TOKEN/i.test(control.id)) expect(control.sensitivity.sensitive, control.id).toBe(true);
      if (['port', 'milliseconds', 'seconds', 'days', 'bytes'].includes(String(control.schema.unit))) {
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
    const controlPaths = new Set(OFFICIAL_PLUGIN_CONTROLS.map((control) =>
      control.storage.kind === 'plugin-scope-config' ? `${control.storage.pluginId}:${control.storage.path}` : ''
    ));
    const pluginDefaults = [
      ['official.moderation-basic', moderationConfigSchema.parse({})],
      ['official.onboarding-rules', onboardingConfigSchema.parse({})],
      ['official.scheduler-announcements', schedulerConfigSchema.parse({})],
      ['official.insights', insightsConfigSchema.parse({})],
      ['official.nl-assistant', assistantConfigSchema.parse({})]
    ] as const;
    for (const [pluginId, value] of pluginDefaults) {
      for (const path of flattenPaths(value)) {
        expect(controlPaths.has(`${pluginId}:${path}`), `${pluginId}:${path}`).toBe(true);
      }
    }
  });
});

function flattenPaths(value: unknown, prefix = ''): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    return child && typeof child === 'object' && !Array.isArray(child)
      ? flattenPaths(child, path)
      : [path];
  });
}
