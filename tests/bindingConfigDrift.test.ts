import { describe, expect, it, vi } from 'vitest';
import { bindingConfigDrift, bindingConfigDriftSettingKey, CONSOLE_ONLY_DRIFT_KEYS } from '../src/platform/config/bindingConfigDrift';
import { recordBindingConfigDrift } from '../src/platform/config/bindingConfigDriftRecord';
import { appConfigSchema } from '../src/platform/config/runtimeConfig';
import { BINDING_CONFIG_DRIFT_DEFAULTS } from '../src/platform/config/bindingConfigDrift';

describe('env vs RuntimeBindingConfig drift', () => {
  it('compares effective values: a row-absent key is no override, an env-absent key is its default', () => {
    // GIZ on 11-30: connector keys only in env (row-absent), MFA keys in both and equal.
    const env = {
      WORKSPACE_CONNECTOR_INSTALLATION_ID: 'wabp-production',
      TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: '/run/wabp-topomare-mfa/runtime-release-receipt.json',
      ACCOUNT_RUNTIME_HOST_PORT: '3220'
    };
    const row = {
      TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: '/run/wabp-topomare-mfa/runtime-release-receipt.json',
      TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT: '60', ACCOUNT_RUNTIME_HOST_PORT: '3220', START_ON_OPERATOR_CONSOLE_BOOT: false,
      WA_AUTH_STRATEGY: 'local'
    };
    expect(bindingConfigDrift(env, row)).toEqual([]);
  });

  it('reports the 11-30 cases: blank MFA files in the row, a boot flag the env turned off, a moved port', () => {
    const env = {
      TOPOMARE_MFA_WHATSAPP_CONFIG_GID: '1002', TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: '/run/wabp-topomare-mfa/bearer-token',
      START_ON_OPERATOR_CONSOLE_BOOT: 'false', ACCOUNT_RUNTIME_HOST_PORT: '3220'
    };
    const row = {
      TOPOMARE_MFA_WHATSAPP_CONFIG_GID: '', TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: '',
      START_ON_OPERATOR_CONSOLE_BOOT: true, ACCOUNT_RUNTIME_HOST_PORT: '3221'
    };
    expect(bindingConfigDrift(env, row)).toEqual([
      'ACCOUNT_RUNTIME_HOST_PORT', 'START_ON_OPERATOR_CONSOLE_BOOT',
      'TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE', 'TOPOMARE_MFA_WHATSAPP_CONFIG_GID'
    ]);
    expect(bindingConfigDrift(env, row, { skip: CONSOLE_ONLY_DRIFT_KEYS })).not.toContain('START_ON_OPERATOR_CONSOLE_BOOT');
  });

  it('uses the runtime config schema defaults, so an env-absent key never false-positives', () => {
    const shape = appConfigSchema.shape as Record<string, { safeParse(value: unknown): { success: boolean; data?: unknown } }>;
    const checked = Object.entries(BINDING_CONFIG_DRIFT_DEFAULTS).filter(([key]) => shape[key]);
    expect(checked.length).toBeGreaterThanOrEqual(20);
    for (const [key, expected] of checked) {
      const parsed = shape[key]!.safeParse(undefined);
      const actual = parsed.success ? parsed.data : undefined;
      expect([key, actual === undefined || actual === null ? '' : typeof actual === 'boolean' ? String(actual) : String(actual)]).toEqual([key, expected]);
    }
  });

  it('treats a missing row or a non-object row as no drift', () => {
    expect(bindingConfigDrift({ ACCOUNT_RUNTIME_HOST_PORT: '3220' }, null)).toEqual([]);
    expect(bindingConfigDrift({ ACCOUNT_RUNTIME_HOST_PORT: '3220' }, ['x'])).toEqual([]);
  });
});

describe('runtime startup drift record', () => {
  function fakeDb(configJson: unknown) {
    return {
      runtimeBindingConfig: { findUnique: vi.fn(async () => (configJson === undefined ? null : { configJson })) },
      botSetting: { deleteMany: vi.fn(async () => ({ count: 1 })), upsert: vi.fn(async () => ({})) },
      auditLog: { create: vi.fn(async () => ({})) }
    };
  }

  it('flags drift for the console card and audits it, without blocking startup', async () => {
    const db = fakeDb({ TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: '', START_ON_OPERATOR_CONSOLE_BOOT: true });
    const keys = await recordBindingConfigDrift(db as never, 'bot-a',
      { TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: '/run/wabp-topomare-mfa/runtime-release-receipt.json' },
      () => new Date('2026-11-30T16:00:00Z'));
    expect(keys).toEqual(['TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE']);
    expect(db.botSetting.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { key: bindingConfigDriftSettingKey('bot-a') },
      create: expect.objectContaining({ valueJson: { keys, detectedAt: '2026-11-30T16:00:00.000Z' } })
    }));
    expect(db.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      action: 'runtime.binding_config_drift', targetJson: { runtimeBindingId: 'bot-a', keys } }) });
  });

  it('clears the flag on a clean start and survives a failing database', async () => {
    const clean = fakeDb({ ACCOUNT_RUNTIME_HOST_PORT: '3220' });
    await expect(recordBindingConfigDrift(clean as never, 'bot-a', { ACCOUNT_RUNTIME_HOST_PORT: '3220' })).resolves.toEqual([]);
    expect(clean.botSetting.deleteMany).toHaveBeenCalledWith({ where: { key: bindingConfigDriftSettingKey('bot-a') } });
    const broken = fakeDb(undefined);
    broken.runtimeBindingConfig.findUnique.mockRejectedValueOnce(new Error('db down'));
    await expect(recordBindingConfigDrift(broken as never, 'bot-a', {})).resolves.toEqual([]);
  });
});
