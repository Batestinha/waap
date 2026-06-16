import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseAppConfigInput } from '../src/platform/config/runtimeConfig';
import { loadOperatorConsoleConfig } from '../src/platform/operatorConsole/config';
import { ControlCatalogService } from '../src/platform/operatorConsole/controlCatalog';
import { OperatorConsoleInstanceService } from '../src/platform/operatorConsole/instanceService';

const tempDirs: string[] = [];

describe('operator console container runtime catalog', () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('reads a BotInstanceConfig control with env fallback and DB override', async () => {
    const { service } = fixture({
      envText: 'BOT_INSTANCE_ID=docker-local\nENABLE_WHATSAPP_RUNTIME=false\n',
      db: fakeDb({
        botInstanceConfig: {
          configJson: { ENABLE_WHATSAPP_RUNTIME: true },
          updatedAt: new Date('2026-06-16T10:00:00Z'),
          importedFromEnvAt: null
        }
      })
    });

    const value = await service.controlValue('botInstance.ENABLE_WHATSAPP_RUNTIME');

    expect(value).toMatchObject({
      effectiveValue: true,
      source: 'db',
      envFallback: 'false',
      dbOverride: true,
      restartRequirement: 'BOT_INSTANCE_RESTART'
    });
  });

  it('patches BotInstanceConfig controls', async () => {
    const db = fakeDb();
    const { service } = fixture({ db });

    const value = await service.patchControl('botInstance.START_ON_OPERATOR_CONSOLE_BOOT', { value: false });

    expect(value.source).toBe('db');
    expect(db.state.botInstanceConfig?.configJson).toMatchObject({ START_ON_OPERATOR_CONSOLE_BOOT: false });
  });

  it('patches DB-backed bot settings', async () => {
    const db = fakeDb();
    const { service } = fixture({ db });

    const value = await service.patchControl('botSetting.languagePack.translateOnSync', { value: true });

    expect(value.source).toBe('db');
    expect(db.state.botSetting?.valueJson).toBe(true);
  });

  it('patches chatArchive.policy fields in RuntimeSetting', async () => {
    const db = fakeDb();
    const { service } = fixture({ db });

    await service.patchControl('runtime.chatArchive.enabled', { value: true });
    await service.patchControl('runtime.chatArchive.retentionDays', { value: 45 });

    expect(db.state.runtimeSetting?.valueJson).toMatchObject({
      enabled: true,
      retentionDays: 45
    });
  });

  it('rejects invalid port, URL, and short secret values', async () => {
    const { service } = fixture();

    await expect(service.patchControl('bootstrap.APP_PORT', { value: 70000 })).rejects.toThrow('at most 65535');
    await expect(service.patchControl('bootstrap.APP_BASE_URL', { value: 'not-a-url' })).rejects.toThrow('valid URL');
    await expect(service.patchControl('bootstrap.SECRET_ENCRYPTION_KEY', { value: 'short' })).rejects.toThrow('at least 16');
  });

  it('redacts secret controls to configured state', async () => {
    const { service } = fixture({
      envText: 'BOT_INSTANCE_ID=docker-local\nBOT_INTERNAL_ADMIN_TOKEN=super-secret\n'
    });

    const value = await service.controlValue('bootstrap.BOT_INTERNAL_ADMIN_TOKEN');

    expect(value.redacted).toBe(true);
    expect(value.effectiveValue).toEqual({ configured: true });
    expect(JSON.stringify(value)).not.toContain('super-secret');
  });

  it('requires confirmation for dangerous Docker lifecycle actions and returns Compose command specs', () => {
    const { service } = fixture();

    expect(() => service.executeDockerLifecycleAction('compose.bot.restart', {})).toThrow('Confirmation required');
    expect(service.executeDockerLifecycleAction('compose.bot.restart', { confirm: true })).toMatchObject({
      ok: true,
      actionId: 'compose.bot.restart',
      command: {
        command: 'docker',
        args: ['compose', 'restart', 'bot'],
        display: 'docker compose restart bot'
      }
    });
  });

  it('exposes a runtime bridge unavailable error shape', async () => {
    const { instances } = fixtureInstances({
      envText: 'APP_BASE_URL=http://localhost:39999\nBOT_INTERNAL_ADMIN_TOKEN=token\n'
    });

    await expect(instances.runtimeBridgeStatus()).resolves.toMatchObject({
      healthReachable: false,
      lastBridgeError: {
        kind: 'runtime_bridge_unavailable'
      },
      liveWhatsappActionsAvailable: false
    });
  });
});

function fixture(input: { envText?: string; db?: ReturnType<typeof fakeDb> } = {}) {
  const repoRoot = makeTempDir();
  writeFileSync(path.join(repoRoot, '.env'), input.envText ?? 'BOT_INSTANCE_ID=docker-local\nAPP_PORT=3000\nAPP_BASE_URL=http://localhost:3000\n', 'utf8');
  const config = loadOperatorConsoleConfig({
    repoRoot,
    env: { OPERATOR_CONSOLE_HOST: '127.0.0.1', OPERATOR_CONSOLE_AUTH_REQUIRED: 'false' } as NodeJS.ProcessEnv
  });
  const appConfig = parseAppConfigInput({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
    REDIS_URL: 'redis://localhost:6379',
    BOT_INSTANCE_ID: 'docker-local',
    APP_HOST: '0.0.0.0',
    APP_PORT: 3000,
    APP_BASE_URL: 'http://localhost:3000',
    SECRET_ENCRYPTION_KEY: '0123456789abcdef',
    PLUGIN_REGISTRY_INDEX_PATHS: []
  });
  return {
    service: new ControlCatalogService(config, (input.db ?? fakeDb()) as never, appConfig),
    repoRoot
  };
}

function fixtureInstances(input: { envText: string }) {
  const repoRoot = makeTempDir();
  writeFileSync(path.join(repoRoot, '.env'), input.envText, 'utf8');
  const config = loadOperatorConsoleConfig({
    repoRoot,
    env: { OPERATOR_CONSOLE_HOST: '127.0.0.1', OPERATOR_CONSOLE_AUTH_REQUIRED: 'false' } as NodeJS.ProcessEnv
  });
  return { instances: new OperatorConsoleInstanceService(config, { db: fakeDb() as never }) };
}

function fakeDb(seed: {
  botInstanceConfig?: { configJson: Record<string, unknown>; updatedAt: Date; importedFromEnvAt: Date | null } | null;
  runtimeSetting?: { valueJson: Record<string, unknown>; updatedAt: Date; importedFromEnvAt: Date | null } | null;
} = {}) {
  const state: {
    botInstanceConfig: typeof seed.botInstanceConfig;
    runtimeSetting: typeof seed.runtimeSetting;
    botSetting?: { valueJson: unknown; updatedAt: Date } | undefined;
  } = {
    botInstanceConfig: seed.botInstanceConfig ?? null,
    runtimeSetting: seed.runtimeSetting ?? null
  };
  return {
    state,
    botInstance: {
      upsert: async () => ({})
    },
    botInstanceConfig: {
      findUnique: async () => state.botInstanceConfig,
      upsert: async (input: { create: { configJson: Record<string, unknown> }; update: { configJson: Record<string, unknown> } }) => {
        state.botInstanceConfig = {
          configJson: input.update.configJson ?? input.create.configJson,
          updatedAt: new Date('2026-06-16T12:00:00Z'),
          importedFromEnvAt: null
        };
        return state.botInstanceConfig;
      }
    },
    runtimeSetting: {
      findFirst: async () => state.runtimeSetting,
      upsert: async (input: { create: { valueJson: Record<string, unknown> }; update: { valueJson: Record<string, unknown> } }) => {
        state.runtimeSetting = {
          valueJson: input.update.valueJson ?? input.create.valueJson,
          updatedAt: new Date('2026-06-16T12:00:00Z'),
          importedFromEnvAt: null
        };
        return state.runtimeSetting;
      }
    },
    botSetting: {
      findUnique: async () => state.botSetting ?? null,
      deleteMany: async () => {
        state.botSetting = undefined;
        return { count: 1 };
      },
      upsert: async (input: { create: { valueJson: unknown }; update: { valueJson: unknown } }) => {
        state.botSetting = { valueJson: input.update.valueJson ?? input.create.valueJson, updatedAt: new Date() };
        return state.botSetting;
      }
    }
  };
}

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'wa-control-catalog-'));
  tempDirs.push(dir);
  return dir;
}
