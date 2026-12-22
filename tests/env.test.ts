import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadRuntimeEnv, resolveBotEnvPath } from '../src/platform/config/env';
import {
  assertExplicitAccountRuntimeIdentity,
  loadConfig,
  parseAppConfigInput,
  resolveRuntimeAdminTokenForStartup,
  resetConfigForTests
} from '../src/platform/config/runtimeConfig';
import {
  CHAT_ARCHIVE_SERVED_UNITS_SETTING_KEY,
  validateRuntimeSettingValue,
  GROUP_CONTROL_GOVERNOR_SETTING_KEY,
  RuntimeConfigService,
  loadConfigWithDbOverrides
} from '../src/platform/config/configModel';
import { DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY } from '../src/platform/transport/groupControlGovernor';

const tempDirs: string[] = [];

describe('runtime env loading', () => {
  beforeEach(() => vi.stubEnv('BOT_ENV_FILE', undefined));
  afterEach(() => {
    vi.unstubAllEnvs();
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
        'WHATSAPP_ACCOUNT_ID=bot-a',
        'APP_PORT=3210',
        'APP_BASE_URL=http://localhost:3210',
        'TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_SECRET_FILE=',
        'PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE=',
        'WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE=',
        'SECRET_ENCRYPTION_KEY=test-secret-key-material',
        'LOG_LEVEL=silent'
      ].join('\n')
    );

    const env = loadRuntimeEnv({ BOT_ENV_FILE: '.env.bot-a', NODE_ENV: 'test' }, dir).env;
    const config = loadConfig(env);

    expect(config.WHATSAPP_ACCOUNT_ID).toBe('bot-a');
    expect(config.APP_PORT).toBe(3210);
    expect(config.APP_BASE_URL).toBe('http://localhost:3210');
  });

  it('rejects account runtime startup without explicit account, session, and binding ids', () => {
    expect(() => assertExplicitAccountRuntimeIdentity({
      WHATSAPP_ACCOUNT_ID: 'operator-console',
      WHATSAPP_SESSION_ID: '',
      RUNTIME_BINDING_ID: ''
    })).toThrow('Missing: WHATSAPP_SESSION_ID, RUNTIME_BINDING_ID');

    expect(() => assertExplicitAccountRuntimeIdentity({
      WHATSAPP_ACCOUNT_ID: 'bot-a',
      WHATSAPP_SESSION_ID: 'session-a',
      RUNTIME_BINDING_ID: 'binding-a'
    })).not.toThrow();
  });

  it('has no primary WhatsApp provider setting: WABP runs on whatsmeow only', () => {
    const config = loadConfig(baseEnv());

    expect(config).not.toHaveProperty('WA_PRIMARY_TRANSPORT_PROVIDER');
    expect(config.WA_WEB_FEATURE_IDLE_TIMEOUT_MS).toBe(300000);
    expect(config.WA_WEB_FEATURE_START_TIMEOUT_MS).toBe(120000);
  });

  it('keeps the Workspace connector disabled by default and rejects partial deployment config', () => {
    const disabled = loadConfig(baseEnv());
    expect(disabled.WORKSPACE_CONNECTOR_BASE_URL).toBe('');
    expect(disabled.workspaceConnectorOidcClientSecret).toBe('');
    expect(disabled.EVENT_CALENDAR_PUBLICATION_MODE).toBe('legacy');
    expect(disabled.WORKSPACE_CONNECTOR_DELIVERY_POLL_ENABLED).toBe(false);

    resetConfigForTests();
    expect(() => loadConfig({
      ...baseEnv(),
      WORKSPACE_CONNECTOR_BASE_URL: 'https://hub.example.test/api'
    })).toThrow('must be supplied all-or-none');
  });

  it('loads a complete file-backed Workspace connector deployment config', () => {
    const dir = makeTempDir();
    const secret = path.join(dir, 'workspace-connector-secret');
    writeFileSync(secret, 'workspace-connector-test-secret');
    chmodSync(secret, 0o600);
    const config = loadConfig({
      ...baseEnv(),
      WORKSPACE_CONNECTOR_BASE_URL: 'https://hub.example.test/api',
      WORKSPACE_CONNECTOR_OIDC_ISSUER: 'https://auth.example.test/realms/workspace',
      WORKSPACE_CONNECTOR_OIDC_AUDIENCE: 'topomare-api',
      WORKSPACE_CONNECTOR_OIDC_CLIENT_ID: 'wabp-workspace-connector',
      WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE: secret,
      WORKSPACE_CONNECTOR_INSTALLATION_ID: 'workspace-production'
    });
    expect(config.workspaceConnectorOidcClientSecret).toBe('workspace-connector-test-secret');
  });

  it('requires the connector for dual publication and closes the legacy secret in workspace mode', () => {
    expect(() => parseAppConfigInput({
      ...baseEnv(),
      EVENT_CALENDAR_PUBLICATION_MODE: 'dual'
    })).toThrow('required for dual or workspace calendar publication');

    const dir = makeTempDir();
    const workspaceSecret = path.join(dir, 'workspace-secret');
    const legacySecret = path.join(dir, 'legacy-secret');
    writeFileSync(workspaceSecret, 'workspace-connector-test-secret');
    writeFileSync(legacySecret, 'legacy-publisher-test-secret');
    chmodSync(workspaceSecret, 0o600);
    chmodSync(legacySecret, 0o600);
    expect(() => parseAppConfigInput({
      ...baseEnv(),
      EVENT_CALENDAR_PUBLICATION_MODE: 'dual',
      WORKSPACE_CONNECTOR_BASE_URL: 'https://hub.example.test/api',
      WORKSPACE_CONNECTOR_OIDC_ISSUER: 'https://auth.example.test/realms/workspace',
      WORKSPACE_CONNECTOR_OIDC_AUDIENCE: 'topomare-api',
      WORKSPACE_CONNECTOR_OIDC_CLIENT_ID: 'wabp-workspace-connector',
      WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE: workspaceSecret,
      WORKSPACE_CONNECTOR_INSTALLATION_ID: 'workspace-production'
    })).toThrow('requires the legacy Piwigo publication secret');
    expect(() => parseAppConfigInput({
      ...baseEnv(),
      EVENT_CALENDAR_PUBLICATION_MODE: 'workspace',
      PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE: legacySecret,
      WORKSPACE_CONNECTOR_BASE_URL: 'https://hub.example.test/api',
      WORKSPACE_CONNECTOR_OIDC_ISSUER: 'https://auth.example.test/realms/workspace',
      WORKSPACE_CONNECTOR_OIDC_AUDIENCE: 'topomare-api',
      WORKSPACE_CONNECTOR_OIDC_CLIENT_ID: 'wabp-workspace-connector',
      WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE: workspaceSecret,
      WORKSPACE_CONNECTOR_INSTALLATION_ID: 'workspace-production'
    })).toThrow('forbids the legacy Piwigo publication secret');
  });

  it('ignores a primary-provider key that env files from before 12-10 still set, whatever it names', () => {
    for (const value of ['whatsmeow', 'web', ' other ', '']) {
      resetConfigForTests();
      expect(loadConfig({ ...baseEnv(), WA_PRIMARY_TRANSPORT_PROVIDER: value }), value).not.toHaveProperty('WA_PRIMARY_TRANSPORT_PROVIDER');
      expect(parseAppConfigInput({ ...baseEnv(), WA_PRIMARY_TRANSPORT_PROVIDER: value }), value).not.toHaveProperty('WA_PRIMARY_TRANSPORT_PROVIDER');
    }
  });

  it('loads the WhatsApp Web feature idle timeout from env', () => {
    const config = loadConfig({
      ...baseEnv(),
      WA_WEB_FEATURE_IDLE_TIMEOUT_MS: '60000'
    });

    expect(config.WA_WEB_FEATURE_IDLE_TIMEOUT_MS).toBe(60000);
  });

  it('loads and bounds the WhatsApp Web feature start timeout from env', () => {
    const config = loadConfig({
      ...baseEnv(),
      WA_WEB_FEATURE_START_TIMEOUT_MS: '45000'
    });

    expect(config.WA_WEB_FEATURE_START_TIMEOUT_MS).toBe(45000);
    expect(() => parseAppConfigInput({
      ...baseEnv(),
      WA_WEB_FEATURE_START_TIMEOUT_MS: '9999'
    })).toThrow();
    expect(() => parseAppConfigInput({
      ...baseEnv(),
      WA_WEB_FEATURE_START_TIMEOUT_MS: '600001'
    })).toThrow();
  });

  it('keeps chat archive retention defaults out of runtime env overrides', () => {
    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, '.env'),
      [
        'DATABASE_URL=postgresql://user:pass@localhost:5432/bot_a',
        'REDIS_URL=redis://localhost:6379/2',
        'WHATSAPP_ACCOUNT_ID=bot-a',
        'SECRET_ENCRYPTION_KEY=test-secret-key-material',
        'CHAT_ARCHIVE_RETENTION_DAYS=30'
      ].join('\n')
    );

    const enabledConfig = loadConfig(loadRuntimeEnv({
      NODE_ENV: 'test', BOT_ENV_FILE: path.join(dir, '.env')
    }, dir).env);
    expect(enabledConfig).not.toHaveProperty('CHAT_ARCHIVE_RETENTION_DAYS');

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
    const defaultConfig = loadConfig(loadRuntimeEnv({
      NODE_ENV: 'test', BOT_ENV_FILE: path.join(defaultDir, '.env')
    }, defaultDir).env);
    expect(defaultConfig).not.toHaveProperty('CHAT_ARCHIVE_RETENTION_DAYS');
  });

  it('ignores plugin runtime policy in env and keeps code defaults', () => {
    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, '.env'),
      [
        'DATABASE_URL=postgresql://user:pass@localhost:5432/bot_a',
        'REDIS_URL=redis://localhost:6379/2',
        'SECRET_ENCRYPTION_KEY=test-secret-key-material',
        'PLUGIN_SOURCE_INDEX_PATHS=./registry-a.json, https://registry.example.test/index.json',
        'PLUGIN_ALLOW_LOCAL_DEV=true'
      ].join('\n')
    );

    const config = loadConfig(loadRuntimeEnv({
      NODE_ENV: 'test', BOT_ENV_FILE: path.join(dir, '.env')
    }, dir).env);
    expect(config.PLUGIN_INSTALL_DIR).toBe('/app/data/plugin-installations');
    expect(config.PLUGIN_DATABASE_DIR).toBe('/app/data/plugin-databases');
    expect(config.PLUGIN_SOURCE_INDEX_PATHS).toEqual([]);
    expect(config.PLUGIN_ALLOW_SIDELOAD).toBe(false);
    expect(config.PLUGIN_ALLOW_LOCAL_DEV).toBe(false);
    expect(config.PLUGIN_ALLOW_UNVERIFIED_LOAD).toBe(false);
    expect(config.PLUGIN_MAX_PACKAGE_BYTES).toBe(52428800);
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

    const config = loadConfig(loadRuntimeEnv({
      NODE_ENV: 'test', BOT_ENV_FILE: path.join(dir, '.env')
    }, dir).env);
    expect(config.PUPPETEER_EXECUTABLE_PATH).toBe('/usr/bin/chromium');
    expect(config.PUPPETEER_ARGS).toEqual(['--no-sandbox', '--disable-setuid-sandbox']);
  });

  it('loads isolated Gallery service and calendar secrets from strict deployment files', () => {
    const dir = makeTempDir();
    const serviceSecretPath = path.join(dir, 'gallery-service-secret');
    const calendarSecretPath = path.join(dir, 'calendar-publication-secret');
    writeFileSync(serviceSecretPath, 'gallery-service-secret-from-file\n');
    writeFileSync(calendarSecretPath, 'calendar-secret-from-file\n');
    chmodSync(serviceSecretPath, 0o640);
    chmodSync(calendarSecretPath, 0o400);
    writeFileSync(
      path.join(dir, '.env'),
      [
        'DATABASE_URL=postgresql://user:pass@localhost:5432/bot_a',
        'REDIS_URL=redis://localhost:6379/2',
        'SECRET_ENCRYPTION_KEY=test-secret-key-material',
        'PIWIGO_GALLERY_DEFAULT_BASE_URL=https://gallery.topomare.de',
        'TOPOMARE_OIDC_ISSUER=https://id.topomare.de/realms/topomare',
        'TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_ID=topomare-wabp-gallery-service',
        `TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_SECRET_FILE=${serviceSecretPath}`,
        'TOPOMARE_WABP_PROVIDER_NAMESPACE=wabp-production',
        'TOPOMARE_PIWIGO_PROVIDER_NAMESPACE=piwigo-production',
        `PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE=${calendarSecretPath}`
      ].join('\n')
    );

    const config = loadConfig(loadRuntimeEnv({ NODE_ENV: 'test' }, dir).env);
    expect(config.PIWIGO_GALLERY_DEFAULT_BASE_URL).toBe('https://gallery.topomare.de');
    expect(config.TOPOMARE_OIDC_ISSUER).toBe('https://id.topomare.de/realms/topomare');
    expect(config.TOPOMARE_WABP_PROVIDER_NAMESPACE).toBe('wabp-production');
    expect(config.TOPOMARE_PIWIGO_PROVIDER_NAMESPACE).toBe('piwigo-production');
    expect(config.topomareWabpGalleryServiceOidcClientSecret).toBe('gallery-service-secret-from-file');
    expect(config.piwigoCalendarPublicationSecret).toBe('calendar-secret-from-file');
  });

  it('rejects a world-readable Gallery service secret file', () => {
    const dir = makeTempDir();
    const secretPath = path.join(dir, 'gallery-service-secret');
    writeFileSync(secretPath, 'gallery-service-secret-from-file\n');
    chmodSync(secretPath, 0o644);

    expect(() => loadConfig({
      ...baseEnv(),
      TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_SECRET_FILE: secretPath
    })).toThrow('TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_SECRET_FILE is configured but its secret file is unavailable or unsafe.');
  });

  it('rejects a symlinked calendar publication secret file', () => {
    const dir = makeTempDir();
    const targetPath = path.join(dir, 'calendar-publication-secret-target');
    const linkPath = path.join(dir, 'calendar-publication-secret');
    writeFileSync(targetPath, 'calendar-secret-from-file\n');
    chmodSync(targetPath, 0o600);
    symlinkSync(targetPath, linkPath);

    expect(() => loadConfig({
      ...baseEnv(),
      PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE: linkPath
    })).toThrow('PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE is configured but its secret file is unavailable or unsafe.');
  });

  it('loads the runtime admin token from a deployment file', () => {
    const dir = makeTempDir();
    const tokenPath = path.join(dir, 'wabp-bot-admin-token.txt');
    writeFileSync(tokenPath, 'runtime-admin-token-from-file\n');
    writeFileSync(
      path.join(dir, '.env'),
      [
        'DATABASE_URL=postgresql://user:pass@localhost:5432/bot_a',
        'REDIS_URL=redis://localhost:6379/2',
        'SECRET_ENCRYPTION_KEY=test-secret-key-material',
        'BOT_INTERNAL_ADMIN_TOKEN=',
        `BOT_INTERNAL_ADMIN_TOKEN_FILE=${tokenPath}`
      ].join('\n')
    );

    const config = loadConfig(loadRuntimeEnv({
      NODE_ENV: 'test', BOT_ENV_FILE: path.join(dir, '.env')
    }, dir).env);
    expect(config.BOT_INTERNAL_ADMIN_TOKEN).toBe('runtime-admin-token-from-file');
  });

  it('fails when a configured runtime admin token file cannot be read', () => {
    const dir = makeTempDir();
    const missingTokenPath = path.join(dir, 'missing-runtime-admin-token.txt');
    writeFileSync(
      path.join(dir, '.env'),
      [
        'DATABASE_URL=postgresql://user:pass@localhost:5432/bot_a',
        'REDIS_URL=redis://localhost:6379/2',
        'SECRET_ENCRYPTION_KEY=test-secret-key-material',
        'BOT_INTERNAL_ADMIN_TOKEN=',
        `BOT_INTERNAL_ADMIN_TOKEN_FILE=${missingTokenPath}`
      ].join('\n')
    );

    expect(() => resolveRuntimeAdminTokenForStartup(loadRuntimeEnv({ NODE_ENV: 'test' }, dir).env))
      .toThrow(`BOT_INTERNAL_ADMIN_TOKEN_FILE is configured but cannot be read at ${missingTokenPath}`);
  });

  it('fails when a configured runtime admin token file is empty', () => {
    const dir = makeTempDir();
    const tokenPath = path.join(dir, 'empty-runtime-admin-token.txt');
    writeFileSync(tokenPath, '\n');
    writeFileSync(
      path.join(dir, '.env'),
      [
        'DATABASE_URL=postgresql://user:pass@localhost:5432/bot_a',
        'REDIS_URL=redis://localhost:6379/2',
        'SECRET_ENCRYPTION_KEY=test-secret-key-material',
        'BOT_INTERNAL_ADMIN_TOKEN=',
        `BOT_INTERNAL_ADMIN_TOKEN_FILE=${tokenPath}`
      ].join('\n')
    );

    expect(() => resolveRuntimeAdminTokenForStartup(loadRuntimeEnv({ NODE_ENV: 'test' }, dir).env))
      .toThrow(`BOT_INTERNAL_ADMIN_TOKEN_FILE is configured but empty at ${tokenPath}`);
  });

  it('applies account bootstrap and no-restart runtime config from the database', async () => {
    const db = {
      runtimeBindingConfig: {
        findUnique: vi.fn(async () => ({
          configJson: {
            APP_PORT: 4444,
            APP_BASE_URL: 'http://localhost:4444',
            PUPPETEER_ARGS: ['--no-sandbox', '--disable-setuid-sandbox'],
            PLUGIN_ALLOW_LOCAL_DEV: true,
            PIWIGO_GALLERY_DEFAULT_BASE_URL: 'https://gallery.topomare.de',
            TOPOMARE_OIDC_ISSUER: 'https://id.topomare.de/realms/topomare',
            TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_ID: 'topomare-wabp-gallery-service',
            TOPOMARE_WABP_PROVIDER_NAMESPACE: 'wabp-production',
            TOPOMARE_PIWIGO_PROVIDER_NAMESPACE: 'piwigo-production',
            PIWIGO_GALLERY_DEFAULT_BOT_SECRET: 'db-shared-secret'
          }
        }))
      },
      runtimeSetting: {
        findUnique: vi.fn(async () => ({
          valueJson: {
            unitIds: ['scope-global'],
            scopePolicies: {
              'scope-global': {
                includePrivateChats: true,
                includeBotMessages: false,
                includeCommands: true
              }
            },
            retentionDays: 14
          }
        })),
        findFirst: vi.fn()
      }
    };

    const config = await loadConfigWithDbOverrides(baseEnv(), db as never);

    expect(config.APP_PORT).toBe(3210);
    expect(config.APP_BASE_URL).toBe('http://localhost:3210');
    expect(config.PUPPETEER_ARGS).toEqual(['--no-sandbox', '--disable-setuid-sandbox']);
    expect(config.PLUGIN_ALLOW_LOCAL_DEV).toBe(true);
    expect(config.PIWIGO_GALLERY_DEFAULT_BASE_URL).toBe('https://gallery.topomare.de');
    expect(config.TOPOMARE_OIDC_ISSUER).toBe('https://id.topomare.de/realms/topomare');
    expect(config.TOPOMARE_WABP_PROVIDER_NAMESPACE).toBe('wabp-production');
    expect(config.TOPOMARE_PIWIGO_PROVIDER_NAMESPACE).toBe('piwigo-production');
    expect(config).not.toHaveProperty('PIWIGO_GALLERY_DEFAULT_BOT_SECRET');
    expect(config).not.toHaveProperty('CHAT_ARCHIVE_RETENTION_DAYS');
  });

  it('uses the account’s served units, removes duplicates and applies changes without a restart', async () => {
    const findUnique = vi.fn().mockResolvedValueOnce({ valueJson: { unitIds: [' unit-a ', 'unit-a', 'direct:person:p'] } })
      .mockResolvedValueOnce({ valueJson: { unitIds: [] } });
    const findFirst = vi.fn();
    const service = new RuntimeConfigService({ runtimeSetting: { findUnique, findFirst } } as never, 'bot-a');
    await expect(service.chatArchiveServedUnitIds()).resolves.toEqual(['unit-a', 'direct:person:p']);
    await expect(service.chatArchiveServedUnitIds()).resolves.toEqual([]);
    expect(findUnique).toHaveBeenCalledWith({ where: { whatsAppAccountId_key: {
      whatsAppAccountId: 'bot-a', key: CHAT_ARCHIVE_SERVED_UNITS_SETTING_KEY
    } } });
    expect(findFirst).not.toHaveBeenCalled();
  });

  it.each([
    { unitIds: ['bad id'] }, { unitIds: [''] }, { unitIds: [null] },
    { scopePolicies: {} }, { unitIds: Array(101).fill('unit-a') }
  ])('rejects invalid served units on write and fails closed on read (%#)', async valueJson => {
    expect(() => validateRuntimeSettingValue(CHAT_ARCHIVE_SERVED_UNITS_SETTING_KEY, valueJson)).toThrow();
    const findUnique = vi.fn().mockResolvedValue({ valueJson });
    const service = new RuntimeConfigService({ runtimeSetting: { findUnique } } as never, 'bot-a');
    await expect(service.chatArchiveServedUnitIds()).resolves.toEqual([]);
  });

  it('uses only platform defaults when the account has no saved units', async () => {
    const findFirst = vi.fn().mockResolvedValue({ valueJson: { unitIds: ['platform'] } });
    const findUnique = vi.fn().mockResolvedValue(null);
    const service = new RuntimeConfigService({ runtimeSetting: { findFirst, findUnique } } as never, 'bot-a');
    await expect(service.chatArchiveServedUnitIds()).resolves.toEqual(['platform']);
    expect(findFirst).toHaveBeenCalledWith({ where: { whatsAppAccountId: null, key: CHAT_ARCHIVE_SERVED_UNITS_SETTING_KEY },
      orderBy: { updatedAt: 'desc' } });
  });

  it('merges bounded platform group-control policy with safe defaults', async () => {
    const runtimeSetting = {
      findFirst: vi.fn(async (input: { where: { key: string } }) => (
        input.where.key === GROUP_CONTROL_GOVERNOR_SETTING_KEY
          ? {
              valueJson: {
                mutationSpacingMs: 3_000,
                maxEligibilityWaitMs: 5_000
              }
            }
          : null
      )),
      findUnique: vi.fn()
    };
    const service = new RuntimeConfigService({ runtimeSetting } as never, 'bot-a');

    await expect(service.groupControlGovernorPolicy()).resolves.toEqual({
      ...DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY,
      mutationSpacingMs: 3_000,
      maxEligibilityWaitMs: 5_000
    });
  });

  it('caches platform group-control policy for hot transport reads', async () => {
    let now = 1_000;
    let mutationSpacingMs = 2_500;
    const runtimeSetting = {
      findFirst: vi.fn(async ({ where }: { where: { key: string } }) =>
        where.key === 'transport.groupControlGovernor' ? { valueJson: { mutationSpacingMs } } : null),
      findUnique: vi.fn(async () => null)
    };
    // The policy and its traffic limits are read together, once per cache window.
    const policyReads = () => runtimeSetting.findFirst.mock.calls
      .filter(([{ where }]) => where.key === 'transport.groupControlGovernor').length;
    const service = new RuntimeConfigService({ runtimeSetting } as never, 'bot-a', undefined, {
      hotCacheTtlMs: 1_000,
      now: () => now
    });

    await expect(service.cachedGroupControlGovernorPolicy()).resolves.toMatchObject({ mutationSpacingMs: 2_500 });
    mutationSpacingMs = 4_000;
    await expect(service.cachedGroupControlGovernorPolicy()).resolves.toMatchObject({ mutationSpacingMs: 2_500 });
    expect(policyReads()).toBe(1);
    expect(runtimeSetting.findFirst).toHaveBeenCalledTimes(2);

    now = 2_001;
    await expect(service.cachedGroupControlGovernorPolicy()).resolves.toMatchObject({ mutationSpacingMs: 4_000 });
    expect(policyReads()).toBe(2);
    expect(runtimeSetting.findFirst).toHaveBeenCalledTimes(4);
  });

  it('rejects platform group-control policy that disables preventive mutation spacing', async () => {
    const service = new RuntimeConfigService({
      runtimeSetting: {
        findFirst: vi.fn(async () => ({ valueJson: { mutationSpacingMs: 0 } })),
        findUnique: vi.fn()
      }
    } as never, 'bot-a');

    await expect(service.groupControlGovernorPolicy()).rejects.toThrow();
  });

  it('keeps Puppeteer env defaults when account config does not override them', async () => {
    const db = {
      runtimeBindingConfig: {
        findUnique: vi.fn(async () => ({
          configJson: {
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

    expect(config.PUPPETEER_EXECUTABLE_PATH).toBe('/usr/bin/chromium');
    expect(config.PUPPETEER_ARGS).toEqual(['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']);
  });


  it('ignores a primary-provider key stored in runtime binding config', async () => {
    const db = {
      runtimeBindingConfig: {
        findUnique: vi.fn(async () => ({ configJson: { WA_PRIMARY_TRANSPORT_PROVIDER: 'web' } }))
      },
      runtimeSetting: {
        findUnique: vi.fn(),
        findFirst: vi.fn()
      }
    };

    const config = await loadConfigWithDbOverrides(baseEnv(), db as never);

    expect(config).not.toHaveProperty('WA_PRIMARY_TRANSPORT_PROVIDER');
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
    WHATSAPP_ACCOUNT_ID: 'bot-a',
    APP_PORT: '3210',
    APP_BASE_URL: 'http://localhost:3210',
    TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_SECRET_FILE: '',
    PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE: '',
    WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE: '',
    SECRET_ENCRYPTION_KEY: 'test-secret-key-material',
    LOG_LEVEL: 'silent'
  };
}
