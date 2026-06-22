import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ConfigRestartRequirement } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadRuntimeEnv, resolveBotEnvPath } from '../src/platform/config/env';
import { loadConfig, resetConfigForTests } from '../src/platform/config/runtimeConfig';
import {
  CHAT_ARCHIVE_POLICY_SETTING_KEY,
  RuntimeConfigService,
  loadConfigWithDbOverrides
} from '../src/platform/config/configModel';

const tempDirs: string[] = [];

describe('runtime env loading', () => {
  afterEach(() => {
    resetConfigForTests();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('selects .env by default', () => {
    const dir = makeTempDir();

    expect(resolveBotEnvPath(undefined, dir)).toBe(path.join(dir, '.env'));
  });

  it('loads the env file selected by BOT_ENV_FILE before config validation', () => {
    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, '.env.bot-a'),
      [
        'DATABASE_URL=postgresql://user:pass@localhost:5432/bot_a',
        'REDIS_URL=redis://localhost:6379/2',
        'BOT_INSTANCE_ID=bot-a',
        'APP_PORT=3210',
        'APP_BASE_URL=http://localhost:3210',
        'SECRET_ENCRYPTION_KEY=test-secret-key-material',
        'LOG_LEVEL=silent'
      ].join('\n')
    );

    const env = loadRuntimeEnv({ BOT_ENV_FILE: '.env.bot-a', NODE_ENV: 'test' }, dir).env;
    const config = loadConfig(env);

    expect(config.BOT_INSTANCE_ID).toBe('bot-a');
    expect(config.APP_PORT).toBe(3210);
    expect(config.APP_BASE_URL).toBe('http://localhost:3210');
  });

  it('ignores chat archive runtime flags in env and keeps safe defaults', () => {
    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, '.env'),
      [
        'DATABASE_URL=postgresql://user:pass@localhost:5432/bot_a',
        'REDIS_URL=redis://localhost:6379/2',
        'BOT_INSTANCE_ID=bot-a',
        'SECRET_ENCRYPTION_KEY=test-secret-key-material',
        'CHAT_ARCHIVE_ENABLED=true',
        'CHAT_ARCHIVE_RETENTION_DAYS=30',
        'CHAT_ARCHIVE_INCLUDE_COMMANDS=true'
      ].join('\n')
    );

    const enabledConfig = loadConfig(loadRuntimeEnv({ NODE_ENV: 'test' }, dir).env);
    expect(enabledConfig.CHAT_ARCHIVE_ENABLED).toBe(false);
    expect(enabledConfig.CHAT_ARCHIVE_RETENTION_DAYS).toBe(90);
    expect(enabledConfig.CHAT_ARCHIVE_INCLUDE_COMMANDS).toBe(false);
    expect(enabledConfig.CHAT_ARCHIVE_INCLUDE_PRIVATE_CHATS).toBe(false);
    expect(enabledConfig.CHAT_ARCHIVE_INCLUDE_BOT_MESSAGES).toBe(false);

    resetConfigForTests();
    const defaultDir = makeTempDir();
    writeFileSync(
      path.join(defaultDir, '.env'),
      [
        'DATABASE_URL=postgresql://user:pass@localhost:5432/bot_a',
        'REDIS_URL=redis://localhost:6379/2',
        'SECRET_ENCRYPTION_KEY=test-secret-key-material'
      ].join('\n')
    );
    const defaultConfig = loadConfig(loadRuntimeEnv({ NODE_ENV: 'test' }, defaultDir).env);
    expect(defaultConfig.CHAT_ARCHIVE_ENABLED).toBe(false);
    expect(defaultConfig.CHAT_ARCHIVE_RETENTION_DAYS).toBe(90);
  });

  it('ignores plugin runtime policy in env and keeps code defaults', () => {
    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, '.env'),
      [
        'DATABASE_URL=postgresql://user:pass@localhost:5432/bot_a',
        'REDIS_URL=redis://localhost:6379/2',
        'SECRET_ENCRYPTION_KEY=test-secret-key-material',
        'PLUGIN_REGISTRY_INDEX_PATHS=./registry-a.json, https://registry.example.test/index.json',
        'PLUGIN_ALLOW_LOCAL_DEV=true'
      ].join('\n')
    );

    const config = loadConfig(loadRuntimeEnv({ NODE_ENV: 'test' }, dir).env);
    expect(config.PLUGIN_INSTALL_DIR).toBe('/app/data/plugin-installations');
    expect(config.PLUGIN_REGISTRY_INDEX_PATHS).toEqual([]);
    expect(config.PLUGIN_ALLOW_SIDELOAD).toBe(false);
    expect(config.PLUGIN_ALLOW_LOCAL_DEV).toBe(false);
    expect(config.PLUGIN_ALLOW_UNVERIFIED_LOAD).toBe(false);
    expect(config.PLUGIN_MAX_PACKAGE_BYTES).toBe(52428800);
    expect(config.PLUGIN_TRUSTED_PUBLIC_KEYS_JSON).toBe('[]');
  });

  it('loads optional Puppeteer deployment defaults from env', () => {
    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, '.env'),
      [
        'DATABASE_URL=postgresql://user:pass@localhost:5432/bot_a',
        'REDIS_URL=redis://localhost:6379/2',
        'SECRET_ENCRYPTION_KEY=test-secret-key-material',
        'PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium',
        'PUPPETEER_ARGS=--no-sandbox, --disable-setuid-sandbox'
      ].join('\n')
    );

    const config = loadConfig(loadRuntimeEnv({ NODE_ENV: 'test' }, dir).env);
    expect(config.PUPPETEER_EXECUTABLE_PATH).toBe('/usr/bin/chromium');
    expect(config.PUPPETEER_ARGS).toEqual(['--no-sandbox', '--disable-setuid-sandbox']);
  });

  it('applies bot-instance bootstrap and no-restart runtime config from the database', async () => {
    const db = {
      botInstanceConfig: {
        findUnique: vi.fn(async () => ({
          configJson: {
            APP_PORT: 4444,
            APP_BASE_URL: 'http://localhost:4444',
            ENABLE_WHATSAPP_RUNTIME: true,
            PUPPETEER_ARGS: ['--no-sandbox', '--disable-setuid-sandbox'],
            PLUGIN_ALLOW_LOCAL_DEV: true
          }
        }))
      },
      runtimeSetting: {
        findUnique: vi.fn(async () => ({
          valueJson: {
            enabled: true,
            scopeIds: ['scope-global'],
            includePrivateChats: true,
            includeBotMessages: false,
            includeCommands: true,
            retentionDays: 14
          }
        })),
        findFirst: vi.fn()
      }
    };

    const config = await loadConfigWithDbOverrides(baseEnv(), db as never);

    expect(config.APP_PORT).toBe(3210);
    expect(config.APP_BASE_URL).toBe('http://localhost:3210');
    expect(config.ENABLE_WHATSAPP_RUNTIME).toBe(true);
    expect(config.PUPPETEER_ARGS).toEqual(['--no-sandbox', '--disable-setuid-sandbox']);
    expect(config.PLUGIN_ALLOW_LOCAL_DEV).toBe(true);
    expect(config.CHAT_ARCHIVE_ENABLED).toBe(true);
    expect(config.CHAT_ARCHIVE_INCLUDE_PRIVATE_CHATS).toBe(true);
    expect(config.CHAT_ARCHIVE_INCLUDE_COMMANDS).toBe(true);
    expect(config.CHAT_ARCHIVE_RETENTION_DAYS).toBe(14);
  });

  it('keeps Puppeteer env defaults when bot-instance config does not override them', async () => {
    const db = {
      botInstanceConfig: {
        findUnique: vi.fn(async () => ({
          configJson: {
            ENABLE_WHATSAPP_RUNTIME: true
          }
        }))
      },
      runtimeSetting: {
        findUnique: vi.fn(),
        findFirst: vi.fn()
      }
    };

    const config = await loadConfigWithDbOverrides({
      ...baseEnv(),
      PUPPETEER_EXECUTABLE_PATH: '/usr/bin/chromium',
      PUPPETEER_ARGS: '--no-sandbox,--disable-setuid-sandbox,--disable-dev-shm-usage'
    }, db as never);

    expect(config.ENABLE_WHATSAPP_RUNTIME).toBe(true);
    expect(config.PUPPETEER_EXECUTABLE_PATH).toBe('/usr/bin/chromium');
    expect(config.PUPPETEER_ARGS).toEqual(['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']);
  });

  it('stores chat archive policy as a no-restart runtime setting', async () => {
    const runtimeSetting = {
      upsert: vi.fn(async () => ({}))
    };
    const service = new RuntimeConfigService({ runtimeSetting } as never, 'bot-a');

    await service.setChatArchivePolicy({
      enabled: true,
      scopeIds: ['scope-global'],
      includePrivateChats: false,
      includeBotMessages: true,
      includeCommands: false,
      retentionDays: 30
    });

    expect(runtimeSetting.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        botInstanceId_key: {
          botInstanceId: 'bot-a',
          key: CHAT_ARCHIVE_POLICY_SETTING_KEY
        }
      },
      create: expect.objectContaining({
        restartRequirement: ConfigRestartRequirement.NO_RESTART
      }),
      update: expect.objectContaining({
        restartRequirement: ConfigRestartRequirement.NO_RESTART
      })
    }));
  });
});

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'wa-bot-env-'));
  tempDirs.push(dir);
  return dir;
}

function baseEnv(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/bot_a',
    REDIS_URL: 'redis://localhost:6379/2',
    BOT_INSTANCE_ID: 'bot-a',
    APP_PORT: '3210',
    APP_BASE_URL: 'http://localhost:3210',
    SECRET_ENCRYPTION_KEY: 'test-secret-key-material',
    LOG_LEVEL: 'silent'
  };
}
