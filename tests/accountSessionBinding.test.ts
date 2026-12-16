import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type PrismaClient } from '@prisma/client';
import type { AppConfig } from '../src/platform/config/runtimeConfig';
import type { AuditLogger, AuditRecordInput } from '../src/platform/audit/auditLog';
import { AccountSessionBinding } from '../src/platform/governance/accounts/accountSessionBinding';
import { IdentityAddressService } from '../src/platform/identity/identityAddressService';

const NOW = new Date('2026-06-09T12:00:00.000Z');

interface FakeIdentity {
  id: string;
  wid: string;
  displayName: string | null;
  firstSeenAt: Date;
  lastSeenAt: Date;
}

interface FakeIdentityAlias {
  id: string;
  identityId: string;
  wid: string;
  kind: string | null;
  source: string | null;
  firstSeenAt: Date;
  lastSeenAt: Date;
}

interface FakeWhatsAppSession {
  id: string;
  wid: string | null;
  createdAt: Date;
  firstSeenAt: Date | null;
  lastReadyAt: Date | null;
}

interface FakeWhatsAppAccount {
  id: string;
  whatsAppSessionId: string;
  createdAt: Date;
  firstSeenAt: Date | null;
  lastReadyAt: Date | null;
}

interface FakeRuntimeBinding {
  id: string;
  whatsAppSessionId: string;
  whatsAppAccountId: string;
  createdAt: Date;
  lastReadyAt?: Date | null;
}

describe('Account session binding', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('binds the reported authoritative transport account', async () => {
    const fixture = createBotReadyFixture();

    await fixture.manager.handleBotReady('351999000101@c.us');

    expect(fixture.runtimeBindings.find((row) => row.id === 'test-bot')).toMatchObject({
      id: 'test-bot',
      whatsAppSessionId: 'test-bot',
      whatsAppAccountId: 'test-bot'
    });
    expect(fixture.runtimeEvents[0]).toBe('runtimeBinding.upsert:test-bot');
    expect(fixture.whatsAppSessions.find((row) => row.id === 'test-bot')).toMatchObject({
      id: 'test-bot',
      wid: '351999000101@c.us',
      firstSeenAt: null,
      readyAt: NOW,
      state: 'READY'
    });
    expect(fixture.whatsAppAccounts.find((row) => row.id === 'test-bot')).toMatchObject({
      id: 'test-bot',
      firstSeenAt: null,
      lastReadyAt: NOW
    });
    expect(fixture.auditRecords.some((row) => row.action === 'account.session.bound')).toBe(true);
  });

  it('rejects live WhatsApp startup without a runtime binding', async () => {
    const fixture = createBotReadyFixture({
      config: {
        RUNTIME_BINDING_ID: ''
      }
    });

    await expect(fixture.manager.handleBotReady('351999000101@c.us')).rejects.toThrow('RUNTIME_BINDING_ID');
  });

  it('does not keep a runtime path for replacing obsolete mock owner bindings', async () => {
    const fixture = createBotReadyFixture({
      whatsAppSession: {
        id: 'test-bot',
        wid: 'bot@mock',
        createdAt: NOW,
        firstSeenAt: NOW,
        lastReadyAt: NOW
      },
      whatsAppAccount: {
        id: 'test-bot',
        whatsAppSessionId: 'test-bot',
        createdAt: NOW,
        firstSeenAt: NOW,
        lastReadyAt: NOW
      }
    });

    await expect(fixture.manager.handleBotReady('351999000101@c.us')).rejects.toThrow(
      'WhatsApp session is bound to bot@mock'
    );
    expect(fixture.whatsAppSessions[0]?.wid).toBe('bot@mock');
    expect(fixture.auditRecords).toEqual([]);
  });

  it('rebinds the session when the transport reports another address for the same authoritative identity', async () => {
    const fixture = createBotReadyFixture({
      whatsAppSession: {
        id: 'test-bot',
        wid: '351999000101@c.us',
        createdAt: NOW,
        firstSeenAt: NOW,
        lastReadyAt: NOW
      },
      whatsAppAccount: {
        id: 'test-bot',
        whatsAppSessionId: 'test-bot',
        createdAt: NOW,
        firstSeenAt: NOW,
        lastReadyAt: NOW
      }
    });
    await fixture.manager.handleBotReady('351999000101@c.us');
    const botIdentity = fixture.identities.find((identity) => identity.wid === '351999000101@c.us');
    if (!botIdentity) throw new Error('expected bot identity fixture');
    fixture.identityAliases.push({
      id: 'alias-lid',
      identityId: botIdentity.id,
      wid: '100000000000001@lid',
      kind: 'lid',
      source: 'whatsmeow',
      firstSeenAt: NOW,
      lastSeenAt: NOW
    });

    await expect(fixture.manager.handleBotReady('100000000000001@lid')).resolves.toBeUndefined();

    expect(fixture.whatsAppSessions[0]?.wid).toBe('100000000000001@lid');
    expect(fixture.auditRecords).toContainEqual(expect.objectContaining({
      action: 'account.session.rebound.identity_alias',
      targetJson: {
        previousWid: '351999000101@c.us',
        botWid: '100000000000001@lid'
      }
    }));
  });

  it('allows a live WhatsApp binding already claimed by another account', async () => {
    const fixture = createBotReadyFixture();
    fixture.whatsAppSessions.push({
      id: 'other-bot',
      wid: '351999000101@c.us',
      createdAt: NOW,
      firstSeenAt: NOW,
      lastReadyAt: NOW
    });

    await expect(fixture.manager.handleBotReady('351999000101@c.us')).resolves.toBeUndefined();
    expect(fixture.whatsAppSessions.find((row) => row.id === 'test-bot')).toMatchObject({
      id: 'test-bot',
      wid: '351999000101@c.us',
      state: 'READY'
    });
    expect(fixture.whatsAppSessions.find((row) => row.id === 'other-bot')?.wid).toBe('351999000101@c.us');
  });

  it('clears the account binding when unpairing', async () => {
    const fixture = createBotReadyFixture({
      whatsAppSession: {
        id: 'test-bot',
        wid: '351999000101@c.us',
        createdAt: NOW,
        firstSeenAt: NOW,
        lastReadyAt: NOW
      },
      whatsAppAccount: {
        id: 'test-bot',
        whatsAppSessionId: 'test-bot',
        createdAt: NOW,
        firstSeenAt: NOW,
        lastReadyAt: NOW
      }
    });

    await expect(fixture.manager.clearWhatsAppSessionBinding('operator-console@system')).resolves.toBe('351999000101@c.us');

    expect(fixture.whatsAppSessions[0]?.wid).toBeNull();
    expect(fixture.auditRecords).toEqual([
      expect.objectContaining({
        action: 'account.session.unbound',
        targetJson: { previousWid: '351999000101@c.us' },
        metadataJson: {
          whatsAppSessionId: 'test-bot',
          whatsAppAccountId: 'test-bot',
          actorWid: 'operator-console@system'
        }
      })
    ]);
  });
});

function createBotReadyFixture(input: {
  config?: Partial<AppConfig>;
  whatsAppSession?: FakeWhatsAppSession;
  whatsAppAccount?: FakeWhatsAppAccount;
} = {}) {
  const identities: FakeIdentity[] = [];
  const identityAliases: FakeIdentityAlias[] = [];
  const whatsAppSessions: FakeWhatsAppSession[] = input.whatsAppSession ? [{ ...input.whatsAppSession }] : [];
  const whatsAppAccounts: FakeWhatsAppAccount[] = input.whatsAppAccount ? [{ ...input.whatsAppAccount }] : [];
  const runtimeBindings: FakeRuntimeBinding[] = [];
  const runtimeEvents: string[] = [];
  const accessRecords: any[] = [];
  const auditRecords: AuditRecordInput[] = [];
  let identitySequence = 1;
  let accessRecordSequence = 1;

  function ensureIdentity(wid: string, displayName?: string | null): FakeIdentity {
    const existing = identities.find((identity) => identity.wid === wid);
    if (existing) {
      existing.lastSeenAt = new Date();
      if (displayName) {
        existing.displayName = displayName;
      }
      return existing;
    }
    const identity = {
      id: `identity-${identitySequence}`,
      wid,
      displayName: displayName ?? null,
      firstSeenAt: new Date(),
      lastSeenAt: new Date()
    };
    identitySequence += 1;
    identities.push(identity);
    return identity;
  }

  const db: any = {
    $executeRaw: async () => 1,
    waIdentity: {
      upsert: async (args: any) => ensureIdentity(args.where.wid, args.create.displayName),
      create: async (args: any) => ensureIdentity(args.data.wid, args.data.displayName),
      update: async (args: any) => {
        const identity = identities.find((row) => row.id === args.where.id);
        if (!identity) {
          throw new Error(`Missing fake identity ${args.where.id}`);
        }
        Object.assign(identity, args.data);
        return identity;
      },
      findFirst: async (args: any) => {
        const inWids = args.where?.wid?.in;
        return identities.find((row) => Array.isArray(inWids) ? inWids.includes(row.wid) : row.wid === args.where?.wid) ?? null;
      },
      findUnique: async (args: any) => identities.find((row) => row.wid === args.where.wid || row.id === args.where.id) ?? null,
      findMany: async (args: any) => identities.filter((row) => (args.where?.wid?.in ?? []).includes(row.wid))
    },
    waIdentityAlias: {
      findMany: async (args: any) => identityAliases.filter((row) => (args.where?.wid?.in ?? []).includes(row.wid)),
      findUnique: async (args: any) => {
        const alias = identityAliases.find((row) => row.wid === args.where.wid);
        const identity = alias ? identities.find((row) => row.id === alias.identityId) : null;
        return alias ? { ...alias, ...(args.include?.identity && identity ? { identity } : {}) } : null;
      },
      findFirst: async (args: any) => {
        const inWids = args.where?.wid?.in;
        const alias = identityAliases.find((row) => Array.isArray(inWids) ? inWids.includes(row.wid) : row.wid === args.where?.wid);
        const identity = alias ? identities.find((row) => row.id === alias.identityId) : null;
        return alias ? { ...alias, ...(args.include?.identity && identity ? { identity } : {}) } : null;
      },
      upsert: async (args: any) => {
        const existing = identityAliases.find((row) => row.wid === args.where.wid);
        if (existing) {
          Object.assign(existing, args.update);
          return existing;
        }
        const alias = {
          id: `alias-${identityAliases.length + 1}`,
          identityId: args.create.identityId,
          wid: args.create.wid,
          kind: args.create.kind ?? null,
          source: args.create.source ?? null,
          firstSeenAt: args.create.firstSeenAt,
          lastSeenAt: args.create.lastSeenAt
        };
        identityAliases.push(alias);
        return alias;
      },
      create: async (args: any) => {
        const alias = {
          id: `alias-${identityAliases.length + 1}`,
          ...args.data
        };
        identityAliases.push(alias);
        return alias;
      },
      update: async (args: any) => {
        const alias = identityAliases.find((row) => row.id === args.where.id);
        if (!alias) throw new Error(`Missing fake alias ${args.where.id}`);
        Object.assign(alias, args.data);
        return alias;
      }
    },
    identityAccessRecord: {
      findFirst: async () => null,
      create: async (args: any) => {
        if (!runtimeBindings.some((row) => row.id === args.data.runtimeBindingId)) {
          throw new Error(`Missing fake runtime binding ${args.data.runtimeBindingId}`);
        }
        runtimeEvents.push(`access.create:${args.data.runtimeBindingId}`);
        const record = {
          id: `access-${accessRecordSequence}`,
          ...args.data
        };
        accessRecordSequence += 1;
        accessRecords.push(record);
        return record;
      },
      update: async () => {
        throw new Error('Unexpected fake access record update');
      }
    },
    whatsAppSession: {
      findUnique: async (args: any) => whatsAppSessions.find((row) => row.id === args.where.id) ?? null,
      findFirst: async (args: any) => {
        const wid = args.where?.wid;
        const excludedId = args.where?.id?.not;
        return whatsAppSessions.find((row) =>
          row.wid === wid &&
          (!excludedId || row.id !== excludedId)
        ) ?? null;
      },
      findUniqueOrThrow: async (args: any) => {
        const account = whatsAppSessions.find((row) => row.id === args.where.id);
        if (!account) throw new Error(`Missing fake WhatsApp session ${args.where.id}`);
        return account;
      },
      upsert: async (args: any) => {
        let account = whatsAppSessions.find((row) => row.id === args.where.id);
        if (!account) {
          account = {
            id: args.create.id,
            wid: args.create.wid ?? null,
            createdAt: new Date(),
            firstSeenAt: args.create.firstSeenAt ?? null,
            lastReadyAt: args.create.lastReadyAt ?? null
          };
          whatsAppSessions.push(account);
        }
        Object.assign(account, args.update ?? {});
        return account;
      },
      update: async (args: any) => {
        const account = whatsAppSessions.find((row) => row.id === args.where.id);
        if (!account) throw new Error(`Missing fake WhatsApp session ${args.where.id}`);
        Object.assign(account, args.data);
        return account;
      }
    },
    whatsAppAccount: {
      findUnique: async (args: any) => whatsAppAccounts.find((row) => row.id === args.where.id) ?? null,
      upsert: async (args: any) => {
        let instance = whatsAppAccounts.find((row) => row.id === args.where.id);
        if (!instance) {
          instance = {
            id: args.create.id,
            whatsAppSessionId: args.create.whatsAppSessionId,
            createdAt: new Date(),
            firstSeenAt: args.create.firstSeenAt ?? null,
            lastReadyAt: args.create.lastReadyAt ?? null
          };
          whatsAppAccounts.push(instance);
        }
        Object.assign(instance, args.update ?? {});
        return instance;
      },
      create: async (args: any) => {
        const instance = {
          id: args.data.id,
          whatsAppSessionId: args.data.whatsAppSessionId,
          createdAt: new Date(),
          firstSeenAt: args.data.firstSeenAt ?? null,
          lastReadyAt: args.data.lastReadyAt ?? null
        };
        whatsAppAccounts.push(instance);
        return instance;
      },
      update: async (args: any) => {
        const instance = whatsAppAccounts.find((row) => row.id === args.where.id);
        if (!instance) {
          throw new Error(`Missing fake account ${args.where.id}`);
        }
        Object.assign(instance, args.data);
        return instance;
      }
    },
    runtimeBinding: {
      findUnique: async (args: any) => runtimeBindings.find((row) => row.id === args.where.id) ?? null,
      upsert: async (args: any) => {
        runtimeEvents.push(`runtimeBinding.upsert:${args.where.id}`);
        let binding = runtimeBindings.find((row) => row.id === args.where.id);
        if (!binding) {
          binding = {
            id: args.create.id,
            whatsAppSessionId: args.create.whatsAppSessionId,
            whatsAppAccountId: args.create.whatsAppAccountId,
            createdAt: new Date(),
            lastReadyAt: null
          };
          runtimeBindings.push(binding);
        }
        Object.assign(binding, args.update ?? {});
        return binding;
      },
      update: async (args: any) => {
        const binding = runtimeBindings.find((row) => row.id === args.where.id);
        if (!binding) {
          throw new Error(`Missing fake runtime binding ${args.where.id}`);
        }
        Object.assign(binding, args.data);
        return binding;
      }
    },
    $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback(db)
  };

  const audit: AuditLogger = {
    record: async (record) => {
      auditRecords.push(record);
    }
  };
  const identityAddresses = providerBackedIdentityService(db as PrismaClient);
  const manager = new AccountSessionBinding(
    { ...testConfig(), ...input.config },
    db as PrismaClient,
    audit,
    identityAddresses
  );

  return {
    manager,
    identities,
    identityAliases,
    whatsAppSessions,
    whatsAppAccounts,
    runtimeBindings,
    runtimeEvents,
    accessRecords,
    auditRecords
  };
}

function providerBackedIdentityService(db: PrismaClient): IdentityAddressService {
  const identityAddresses = new IdentityAddressService(db);
  identityAddresses.bindSource({
    getContactAliases: async (wid) => [wid]
  });
  return identityAddresses;
}

function testConfig(): AppConfig {
  return {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    WHATSAPP_SESSION_ID: 'test-bot',
    RUNTIME_BINDING_ID: 'test-bot',
    WHATSAPP_ACCOUNT_ID: 'test-bot',
    WA_AUTH_STRATEGY: 'local',
    WA_LOCAL_AUTH_PATH: '/app/data/wwebjs_auth',
    WA_LINK_METHOD: 'pairing_code',
    WA_PAIRING_PHONE_NUMBER: '',
    WA_PAIRING_CODE_SHOW_NOTIFICATION: true,
    WA_PAIRING_CODE_INTERVAL_MS: 180000,
    WA_WHATSMEOW_DAEMON_URL: 'http://127.0.0.1:32145',
    WA_WHATSMEOW_DAEMON_COMMAND: '/usr/local/bin/wabp-whatsmeow-daemon',
    WA_WHATSMEOW_STORE_DSN: '',
    WA_WHATSMEOW_RESET_AUTH_ON_START: false,
    WA_WEB_FEATURE_IDLE_TIMEOUT_MS: 300000,
    WA_WEB_FEATURE_START_TIMEOUT_MS: 120000,
    WA_TRANSPORT_RAW_ERROR_LOG: 'off',
    WA_TRANSPORT_RAW_ERROR_LOG_MAX_BYTES: 20000,
    WA_REMOTE_AUTH_STORE_MODULE: '',
    WA_REMOTE_AUTH_BACKUP_INTERVAL_MS: 300000,
    APP_HOST: '127.0.0.1',
    APP_PORT: 3000,
    APP_BASE_URL: 'http://localhost:3000',
    PIWIGO_GALLERY_DEFAULT_BASE_URL: '',
    TOPOMARE_OIDC_ISSUER: '',
    TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_ID: '',
    TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_SECRET_FILE: '',
    TOPOMARE_WABP_PROVIDER_NAMESPACE: '',
    TOPOMARE_PIWIGO_PROVIDER_NAMESPACE: '',
    PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE: '',
    TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: '',
    TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: '',
    TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: '',
    TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT: 5,
    TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT: 60,
    TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS: 600,
    TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS: 2500,
    topomareWabpGalleryServiceOidcClientSecret: '',
    piwigoCalendarPublicationSecret: '',
    topomareMfaWhatsappBearerToken: '',
    topomareMfaWhatsappFingerprintKey: '',
    BOT_INTERNAL_ADMIN_TOKEN: '',
    BOT_INTERNAL_ADMIN_TOKEN_FILE: '',
    SECRET_ENCRYPTION_KEY: 'test-secret-key-material',
    MEDIA_STORAGE_DIR: '/app/data/media-storage',
    PLUGIN_INSTALL_DIR: '/app/data/plugin-installations',
    PLUGIN_DATABASE_DIR: '/app/data/plugin-databases',
    WAAPS_INDEX_URL: '',
    WAAPS_DISABLED: false,
    PLUGIN_SOURCE_INDEX_PATHS: [],
    PLUGIN_ALLOW_SIDELOAD: false,
    PLUGIN_ALLOW_LOCAL_DEV: false,
    PLUGIN_ALLOW_UNVERIFIED_LOAD: false,
    PLUGIN_MAX_PACKAGE_BYTES: 52428800,
    CHAT_ARCHIVE_RETENTION_DAYS: 90,
    WABP_ARCHIVE_PUBLIC_URL: '',
    WABP_DEFAULT_SEARXNG_URL: '',
    LOG_LEVEL: 'silent'
  };
}
