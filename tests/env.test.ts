import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ConfigRestartRequirement } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadRuntimeEnv, resolveBotEnvPath } from '../src/platform/config/env';
import {
  assertExplicitAccountRuntimeIdentity,
  loadConfig,
  resolveRuntimeAdminTokenForStartup,
  resetConfigForTests
} from '../src/platform/config/runtimeConfig';
import {
  CHAT_ARCHIVE_POLICY_SETTING_KEY,
  GROUP_CONTROL_GOVERNOR_SETTING_KEY,
  RuntimeConfigService,
  loadConfigWithDbOverrides
} from '../src/platform/config/configModel';
import { DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY } from '../src/platform/transport/groupControlGovernor';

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
        'WHATSAPP_ACCOUNT_ID=bot-a',
        'APP_PORT=3210',
        'APP_BASE_URL=http://localhost:3210',
        'TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_SECRET_FILE=',
        'PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE=',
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

  it('defaults the primary WhatsApp socket provider to whatsmeow', () => {
    const config = loadConfig(baseEnv());

    expect(config.WA_PRIMARY_TRANSPORT_PROVIDER).toBe('whatsmeow');
    expect(config.WA_WEB_FEATURE_IDLE_TIMEOUT_MS).toBe(300000);
  });

  it('accepts a custom primary WhatsApp socket provider id', () => {
    const config = loadConfig({
      ...baseEnv(),
      WA_PRIMARY_TRANSPORT_PROVIDER: 'wppconnect'
    });

    expect(config.WA_PRIMARY_TRANSPORT_PROVIDER).toBe('wppconnect');
  });

  it('rejects WhatsApp Web as the primary socket provider', () => {
    expect(() => loadConfig({
      ...baseEnv(),
      WA_PRIMARY_TRANSPORT_PROVIDER: 'web'
    })).toThrow();
  });

  it('loads the WhatsApp Web feature idle timeout from env', () => {
    const config = loadConfig({
      ...baseEnv(),
      WA_WEB_FEATURE_IDLE_TIMEOUT_MS: '60000'
    });

    expect(config.WA_WEB_FEATURE_IDLE_TIMEOUT_MS).toBe(60000);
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

    const enabledConfig = loadConfig(loadRuntimeEnv({ NODE_ENV: 'test' }, dir).env);
    expect(enabledConfig.CHAT_ARCHIVE_RETENTION_DAYS).toBe(90);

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
    expect(defaultConfig.CHAT_ARCHIVE_RETENTION_DAYS).toBe(90);
  });

  it('ignores plugin runtime policy in env and keeps code defaults', () => {
    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, '.env'),
      [
        'DATABASE_URL=postgresql://user:pass@localhost:5432/bot_a',
        'REDIS_URL=redis://localhost:6379/2',
        'WHATSAPP_ACCOUNT_ID=bot-a',
        'SECRET_ENCRYPTION_KEY=test-secret-key-material',
        'PLUGIN_REGISTRY_INDEX_PATHS=./registry-a.json, https://registry.example.test/index.json',
        'PLUGIN_ALLOW_LOCAL_DEV=true'
      ].join('\n')
    );

    const config = loadConfig(loadRuntimeEnv({ NODE_ENV: 'test' }, dir).env);
    expect(config.PLUGIN_INSTALL_DIR).toBe('/app/data/plugin-installations');
    expect(config.PLUGIN_DATABASE_DIR).toBe('/app/data/plugin-databases');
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
        'WHATSAPP_ACCOUNT_ID=bot-a',
        'SECRET_ENCRYPTION_KEY=test-secret-key-material',
        'PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium',
        'PUPPETEER_ARGS=--no-sandbox, --disable-setuid-sandbox'
      ].join('\n')
    );

    const config = loadConfig(loadRuntimeEnv({ NODE_ENV: 'test' }, dir).env);
    expect(config.PUPPETEER_EXECUTABLE_PATH).toBe('/usr/bin/chromium');
    expect(config.PUPPETEER_ARGS).toEqual(['--no-sandbox', '--disable-setuid-sandbox']);
  });

  it('loads isolated Gallery service and calendar secrets from strict deployment files', () => {
    const dir = makeTempDir();
    const serviceSecretPath = path.join(dir, 'gallery-service-secret');
    const calendarSecretPath = path.join(dir, 'calendar-publication-secret');
    writeFileSync(serviceSecretPath, 'gallery-service-secret-from-file\n');
    writeFileSync(calendarSecretPath, 'calendar-publication-secret-from-file-20260824\n');
    chmodSync(serviceSecretPath, 0o440);
    chmodSync(calendarSecretPath, 0o440);
    writeFileSync(
      path.join(dir, '.env'),
      [
        'DATABASE_URL=postgresql://user:pass@localhost:5432/bot_a',
        'REDIS_URL=redis://localhost:6379/2',
        'WHATSAPP_ACCOUNT_ID=bot-a',
        'SECRET_ENCRYPTION_KEY=test-secret-key-material',
        `PIWIGO_WABP_CONFIG_GID=${process.getgid?.() ?? 0}`,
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
    expect(config.piwigoCalendarPublicationSecret).toBe('calendar-publication-secret-from-file-20260824');
  });

  it('rejects a world-readable Gallery service secret file', () => {
    const dir = makeTempDir();
    const secretPath = path.join(dir, 'gallery-service-secret');
    writeFileSync(secretPath, 'gallery-service-secret-from-file\n');
    chmodSync(secretPath, 0o644);

    expect(() => loadConfig({
      ...baseEnv(),
      PIWIGO_WABP_CONFIG_GID: String(process.getgid?.() ?? 0),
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
      PIWIGO_WABP_CONFIG_GID: String(process.getgid?.() ?? 0),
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
        'WHATSAPP_ACCOUNT_ID=bot-a',
        'SECRET_ENCRYPTION_KEY=test-secret-key-material',
        'BOT_INTERNAL_ADMIN_TOKEN=',
        `BOT_INTERNAL_ADMIN_TOKEN_FILE=${tokenPath}`
      ].join('\n')
    );

    const config = loadConfig(loadRuntimeEnv({ NODE_ENV: 'test' }, dir).env);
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
            scopeIds: ['scope-global'],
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
    expect(config.CHAT_ARCHIVE_RETENTION_DAYS).toBe(14);
  });

  it('fails startup when database overrides silently disable a release-configured MFA receiver', async () => {
    const dir = makeTempDir();
    const bearerFile = path.join(dir, 'mfa-bearer-token');
    const fingerprintFile = path.join(dir, 'mfa-fingerprint-key');
    writeFileSync(bearerFile, 'dedicated-receiver-token-with-entropy-1234\n', { mode: 0o440 });
    writeFileSync(fingerprintFile, 'stable_fingerprint_key_abcdefghijklmnopqrstuvwxyz\n', { mode: 0o440 });
    chmodSync(bearerFile, 0o440);
    chmodSync(fingerprintFile, 0o440);

    const db = {
      runtimeBindingConfig: {
        findUnique: vi.fn(async () => ({
          configJson: {
            TOPOMARE_MFA_WHATSAPP_CONFIG_GID: '',
            TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: '',
            TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: '',
            TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: '',
            TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT: 5,
            TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT: 60,
            TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS: 600,
            TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS: 2_500
          }
        }))
      },
      runtimeSetting: {
        findUnique: vi.fn(),
        findFirst: vi.fn()
      }
    };

    await expect(loadConfigWithDbOverrides({
      ...baseEnv(),
      TOPOMARE_MFA_WHATSAPP_CONFIG_GID: String(process.getgid?.() ?? 1_000),
      TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: bearerFile,
      TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: fingerprintFile,
      TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: path.join(dir, 'runtime-release-receipt.json')
    }, db as never)).rejects.toThrow(
      'Database-backed Topomare MFA runtime configuration does not match the release environment for: '
      + 'TOPOMARE_MFA_WHATSAPP_CONFIG_GID, TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE, '
      + 'TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE, TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE. '
      + 'Run the audited Topomare MFA runtime-binding config sync before restarting.'
    );
  });

  it('accepts database-backed MFA settings only when they match the release environment', async () => {
    const dir = makeTempDir();
    const bearerFile = path.join(dir, 'mfa-bearer-token');
    const fingerprintFile = path.join(dir, 'mfa-fingerprint-key');
    const receiptFile = path.join(dir, 'runtime-release-receipt.json');
    const configGid = process.getgid?.() ?? 1_000;
    writeFileSync(bearerFile, 'dedicated-receiver-token-with-entropy-1234\n', { mode: 0o440 });
    writeFileSync(fingerprintFile, 'stable_fingerprint_key_abcdefghijklmnopqrstuvwxyz\n', { mode: 0o440 });
    chmodSync(bearerFile, 0o440);
    chmodSync(fingerprintFile, 0o440);

    const mfaConfig = {
      TOPOMARE_MFA_WHATSAPP_CONFIG_GID: configGid,
      TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: bearerFile,
      TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: fingerprintFile,
      TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: receiptFile,
      TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT: 5,
      TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT: 60,
      TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS: 600,
      TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS: 2_500
    };
    const db = {
      runtimeBindingConfig: {
        findUnique: vi.fn(async () => ({ configJson: mfaConfig }))
      },
      runtimeSetting: {
        findUnique: vi.fn(),
        findFirst: vi.fn()
      }
    };

    const config = await loadConfigWithDbOverrides({
      ...baseEnv(),
      ...Object.fromEntries(Object.entries(mfaConfig).map(([key, value]) => [key, String(value)]))
    }, db as never);

    expect(config.TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE).toBe(bearerFile);
    expect(config.TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE).toBe(receiptFile);
  });

  it('loads chat archive include policy from scopePolicies only', async () => {
    const service = new RuntimeConfigService({
      runtimeSetting: {
        findUnique: vi.fn(async () => ({
          valueJson: {
            scopeIds: ['scope-global'],
            scopePolicies: {
              'scope-global': {
                includePrivateChats: true,
                includeBotMessages: false,
                includeCommands: true,
                communityMemberAccess: true
              }
            }
          }
        })),
        findFirst: vi.fn()
      }
    } as never, 'bot-a');

    await expect(service.chatArchivePolicy(loadConfig(baseEnv()))).resolves.toMatchObject({
      scopeIds: ['scope-global'],
      scopePolicies: {
        'scope-global': {
          includePrivateChats: true,
          includeBotMessages: false,
          includeCommands: true,
          communityMemberAccess: true
        }
      }
    });
  });

  it('treats stored chat archive policy without retention days as indefinite retention', async () => {
    const service = new RuntimeConfigService({
      runtimeSetting: {
        findUnique: vi.fn(async () => ({
          valueJson: {
            archiveAllManagedGroups: false,
            communityMemberAccess: false,
            scopeIds: []
          }
        })),
        findFirst: vi.fn()
      }
    } as never, 'bot-a');

    await expect(service.chatArchivePolicy(loadConfig(baseEnv()))).resolves.toEqual({
      archiveAllManagedGroups: false,
      archivePrivateChats: true,
      communityMemberAccess: false,
      scopeIds: [],
      scopePolicies: {}
    });
  });

  it('caches chat archive policy for hot runtime reads and expires it by ttl', async () => {
    let now = 1_000;
    let retentionDays = 14;
    const runtimeSetting = {
      findUnique: vi.fn(async () => ({
        valueJson: {
          retentionDays
        }
      })),
      findFirst: vi.fn()
    };
    const service = new RuntimeConfigService({ runtimeSetting } as never, 'bot-a', undefined, {
      hotCacheTtlMs: 1_000,
      now: () => now
    });

    await expect(service.cachedChatArchivePolicy(loadConfig(baseEnv()))).resolves.toMatchObject({ retentionDays: 14 });
    retentionDays = 30;
    await expect(service.cachedChatArchivePolicy(loadConfig(baseEnv()))).resolves.toMatchObject({ retentionDays: 14 });
    expect(runtimeSetting.findUnique).toHaveBeenCalledTimes(1);

    now = 2_001;
    await expect(service.cachedChatArchivePolicy(loadConfig(baseEnv()))).resolves.toMatchObject({ retentionDays: 30 });
    expect(runtimeSetting.findUnique).toHaveBeenCalledTimes(2);
  });

  it('merges bounded account group-control policy with safe defaults', async () => {
    const runtimeSetting = {
      findUnique: vi.fn(async (input: { where: { whatsAppAccountId_key: { key: string } } }) => (
        input.where.whatsAppAccountId_key.key === GROUP_CONTROL_GOVERNOR_SETTING_KEY
          ? {
              valueJson: {
                mutationSpacingMs: 3_000,
                maxEligibilityWaitMs: 5_000
              }
            }
          : null
      )),
      findFirst: vi.fn()
    };
    const service = new RuntimeConfigService({ runtimeSetting } as never, 'bot-a');

    await expect(service.groupControlGovernorPolicy()).resolves.toEqual({
      ...DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY,
      mutationSpacingMs: 3_000,
      maxEligibilityWaitMs: 5_000
    });
  });

  it('caches account group-control policy for hot transport reads', async () => {
    let now = 1_000;
    let mutationSpacingMs = 2_500;
    const runtimeSetting = {
      findUnique: vi.fn(async () => ({ valueJson: { mutationSpacingMs } })),
      findFirst: vi.fn()
    };
    const service = new RuntimeConfigService({ runtimeSetting } as never, 'bot-a', undefined, {
      hotCacheTtlMs: 1_000,
      now: () => now
    });

    await expect(service.cachedGroupControlGovernorPolicy()).resolves.toMatchObject({ mutationSpacingMs: 2_500 });
    mutationSpacingMs = 4_000;
    await expect(service.cachedGroupControlGovernorPolicy()).resolves.toMatchObject({ mutationSpacingMs: 2_500 });
    expect(runtimeSetting.findUnique).toHaveBeenCalledTimes(1);

    now = 2_001;
    await expect(service.cachedGroupControlGovernorPolicy()).resolves.toMatchObject({ mutationSpacingMs: 4_000 });
    expect(runtimeSetting.findUnique).toHaveBeenCalledTimes(2);
  });

  it('rejects account group-control policy that disables preventive mutation spacing', async () => {
    const service = new RuntimeConfigService({
      runtimeSetting: {
        findUnique: vi.fn(async () => ({ valueJson: { mutationSpacingMs: 0 } })),
        findFirst: vi.fn()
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

  it('stores chat archive policy as a no-restart runtime setting', async () => {
    const runtimeSetting = {
      upsert: vi.fn(async (_input: unknown) => ({}))
    };
    const service = new RuntimeConfigService({ runtimeSetting } as never, 'bot-a');

    await service.setChatArchivePolicy({
      scopeIds: ['scope-global'],
      scopePolicies: {
        'scope-global': {
          includePrivateChats: false,
          includeBotMessages: true,
          includeCommands: false,
          communityMemberAccess: true
        }
      },
      retentionDays: 30
    });

    const upsertInput = runtimeSetting.upsert.mock.calls[0]?.[0] as {
      create: { valueJson: Record<string, unknown> };
      update: { valueJson: Record<string, unknown> };
    } | undefined;
    expect(upsertInput?.create.valueJson).toMatchObject({
      archivePrivateChats: true,
      scopeIds: ['scope-global'],
      scopePolicies: {
        'scope-global': {
          includePrivateChats: false,
          includeBotMessages: true,
          includeCommands: false,
          communityMemberAccess: true
        }
      },
      retentionDays: 30
    });
    expect(upsertInput?.create.valueJson).not.toHaveProperty('enabled');
    expect(upsertInput?.create.valueJson).not.toHaveProperty('includeCommands');
    expect(upsertInput?.create.valueJson).not.toHaveProperty('requireScope');
    expect(upsertInput?.update.valueJson).toEqual(upsertInput?.create.valueJson);
    expect(runtimeSetting.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        whatsAppAccountId_key: {
          whatsAppAccountId: 'bot-a',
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

  it('reads the live primary transport provider from runtime binding config', async () => {
    const service = new RuntimeConfigService({
      runtimeBindingConfig: {
        findUnique: vi.fn(async () => ({
          configJson: {
            WA_PRIMARY_TRANSPORT_PROVIDER: 'baileys'
          }
        }))
      }
    } as never, 'bot-a', 'binding-a');

    await expect(service.primaryTransportProvider('whatsmeow')).resolves.toBe('baileys');
  });

  it('filters stale provider policy for fixed-owner transport methods', async () => {
    const service = new RuntimeConfigService({
      whatsAppProviderMethodPolicy: {
        findMany: vi.fn(async () => [{
          providerId: 'web',
          methodName: 'linkCommunityGroup',
          enabled: true,
          preferenceOrder: 0,
          fallbackOrder: null
        }, {
          providerId: 'web',
          methodName: 'unlinkCommunityGroup',
          enabled: false,
          preferenceOrder: null,
          fallbackOrder: null
        }, {
          providerId: 'web',
          methodName: 'pinMessage',
          enabled: true,
          preferenceOrder: 1,
          fallbackOrder: null
        }])
      }
    } as never, 'bot-a');

    await expect(service.providerMethodPolicy()).resolves.toEqual({
      disabled: {},
      preferences: {}
    });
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
    SECRET_ENCRYPTION_KEY: 'test-secret-key-material',
    TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_SECRET_FILE: '',
    PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE: '',
    PIWIGO_CALENDAR_PUBLICATION_INTERNAL_HOST: '',
    PIWIGO_WABP_CONFIG_GID: '',
    LOG_LEVEL: 'silent'
  };
}
