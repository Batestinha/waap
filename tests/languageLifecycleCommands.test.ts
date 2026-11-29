import { access, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import type { AuditLogger } from '../src/platform/audit/auditLog';
import {
  I18nService,
  registerLanguageCommands,
  type LanguagePackReloadResult,
  type LanguagePackUninstallResult
} from '../src/platform/i18n';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { buildHelpMessages } from '../src/adminBot/router/help';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { testMessageActor } from './identityAddressTestDouble';

const ADMIN_IDENTITY_ID = 'identity-admin';

describe('language lifecycle commands', () => {
  it('registers lifecycle help entries only for eligible bot-admin callers', () => {
    const router = new CommandRouter();
    registerLanguageCommands(router, {} as never);

    const adminHelp = buildHelpMessages(router.listCommands(), {
      knownType: 'bot_admin',
      accessPlanes: ['bot_admin']
    }, new I18nService().translator('en')).join('\n');
    const contactHelp = buildHelpMessages(router.listCommands(), {
      knownType: 'bot_contact',
      accessPlanes: []
    }, new I18nService().translator('en')).join('\n');

    expect(adminHelp).toContain('/language uninstall locale [global|group|me|scope] [scopeId] - Remove an installed custom language pack from a target scope without deleting repository files. [dangerous]');
    expect(adminHelp).toContain('/language reload [locale] - Reload runtime language catalogs without restarting the bot process.');
    expect(contactHelp).not.toContain('/language uninstall');
    expect(contactHelp).not.toContain('/language reload');
  });

  it('does not execute lifecycle handlers when central authorization denies access', async () => {
    const uninstallLanguagePack = vi.fn();
    const router = new CommandRouter({
      authorize: async () => ({ allowed: false, reason: 'denied' })
    } as never);
    registerLanguageCommands(router, { uninstallLanguagePack } as never);

    await expect(route(router, '/language uninstall pt')).resolves.toMatchObject({
      handled: true,
      response: { kind: 'text', text: 'denied' }
    });
    expect(uninstallLanguagePack).not.toHaveBeenCalled();
  });

  it('validates and formats uninstall outcomes', async () => {
    const uninstallLanguagePack = vi.fn(async (): Promise<LanguagePackUninstallResult> => ({
      kind: 'updated',
      locale: 'pt',
      scope: { kind: 'GLOBAL', subjectId: 'global' },
      removedCount: 1,
      sourceFilesTouched: false
    }));
    const router = languageRouter({ uninstallLanguagePack });

    await expect(route(router, '/language uninstall')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Usage: /language uninstall locale [global|group|me|scope] [scopeId]' }
    });
    await expect(route(router, '/language uninstall !!!')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Invalid locale: !!!' }
    });

    uninstallLanguagePack.mockResolvedValueOnce({
      kind: 'not-installed',
      locale: 'pt',
      scope: { kind: 'GLOBAL', subjectId: 'global' }
    });
    await expect(route(router, '/language uninstall pt')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Locale pt is not installed in GLOBAL:global.' }
    });

    uninstallLanguagePack.mockResolvedValueOnce({
      kind: 'non-removable',
      locale: 'en',
      scope: { kind: 'GLOBAL', subjectId: 'global' },
      reason: 'default-locale'
    });
    await expect(route(router, '/language uninstall en')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Locale en is the built-in default locale and cannot be uninstalled.' }
    });

    uninstallLanguagePack.mockResolvedValueOnce({
      kind: 'non-removable',
      locale: 'pt-PT',
      scope: { kind: 'GLOBAL', subjectId: 'global' },
      reason: 'built-in'
    });
    await expect(route(router, '/language uninstall pt-PT')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'Locale pt-PT in GLOBAL:global is marked built-in or non-removable and cannot be uninstalled.'
      }
    });

    uninstallLanguagePack.mockResolvedValueOnce({
      kind: 'updated',
      locale: 'pt',
      scope: { kind: 'GROUP', subjectId: 'group@g.us' },
      removedCount: 2,
      fallbackLocale: 'en',
      sourceFilesTouched: false
    });
    await expect(route(router, '/language uninstall pt group', groupMessage())).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'Removed 2 installed language pack record(s) for pt in GROUP:group@g.us. Active locale now falls back to en. Source files were left untouched.'
      }
    });

    await expect(route(router, '/language uninstall pt')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'Removed 1 installed language pack record(s) for pt in GLOBAL:global. Source files were left untouched.'
      }
    });
    expect(uninstallLanguagePack).toHaveBeenLastCalledWith({
      locale: 'pt',
      scope: { kind: 'GLOBAL', subjectId: 'global' },
      actorIdentityId: ADMIN_IDENTITY_ID
    });
  });

  it('validates and formats reload outcomes', async () => {
    const reloadLanguagePacks = vi.fn(async (): Promise<LanguagePackReloadResult> => ({
      kind: 'reloaded',
      locales: ['en', 'pt'],
      targetedReloadSupported: false
    }));
    const router = languageRouter({ reloadLanguagePacks });

    await expect(route(router, '/language reload !!!')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Invalid locale: !!!' }
    });

    reloadLanguagePacks.mockResolvedValueOnce({ kind: 'not-found', locale: 'pt' });
    await expect(route(router, '/language reload pt')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Locale pt is not installed or built-in, so there is nothing to reload.' }
    });

    reloadLanguagePacks.mockResolvedValueOnce({
      kind: 'failed',
      reason: 'Invalid input: expected object, received string',
      preservedPreviousCatalogs: true
    });
    await expect(route(router, '/language reload')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'Language catalog reload failed: Invalid input: expected object, received string. Previous runtime catalogs were preserved.'
      }
    });

    reloadLanguagePacks.mockResolvedValueOnce({
      kind: 'reloaded',
      locales: ['en', 'pt'],
      requestedLocale: 'pt',
      targetedReloadSupported: false
    });
    await expect(route(router, '/language reload pt')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'Reloaded all runtime language catalogs. Locale-specific reload for pt is not supported; active locales: en, pt.'
      }
    });

    await expect(route(router, '/language reload')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Reloaded runtime language catalogs for locales: en, pt.' }
    });
    expect(reloadLanguagePacks).toHaveBeenLastCalledWith({ actorIdentityId: ADMIN_IDENTITY_ID });
  });

  it('uninstalls a custom locale, preserves source files, applies safe fallback, and audits', async () => {
    const { db } = createI18nDb();
    const audit = { record: vi.fn(async () => undefined) };
    const sourcePath = await createLanguagePack({
      packId: 'community.pt',
      locale: 'pt',
      displayName: 'Portuguese',
      catalog: {
        'router.unknownCommand': 'Comando desconhecido.'
      }
    });
    const i18n = new I18nService({ db: db as unknown as PrismaClient, audit: audit as AuditLogger });

    await i18n.installFromDirectory(sourcePath);
    await i18n.setLocalePreference('GLOBAL', 'global', 'pt');

    await expect(i18n.uninstallLanguagePack({
      locale: 'pt',
      scope: { kind: 'GLOBAL', subjectId: 'global' },
      actorIdentityId: ADMIN_IDENTITY_ID
    })).resolves.toEqual({
      kind: 'updated',
      locale: 'pt',
      scope: { kind: 'GLOBAL', subjectId: 'global' },
      removedCount: 1,
      fallbackLocale: 'en',
      sourceFilesTouched: false
    });

    await expect(access(path.join(sourcePath, 'language-pack.json'))).resolves.toBeUndefined();
    await expect(i18n.listInstalledPacks()).resolves.toEqual([]);
    await expect(i18n.resolveIdentityLocale('member@c.us')).resolves.toMatchObject({
      locale: 'en',
      source: 'GLOBAL'
    });
    await expect(i18n.setLocalePreference('GLOBAL', 'global', 'pt')).rejects.toThrow(
      'Locale pt is not available for GLOBAL:global.'
    );
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'language.uninstalled',
      targetJson: expect.objectContaining({
        locale: 'pt',
        scopeKind: 'GLOBAL',
        scopeId: 'global',
        removedCount: 1,
        fallbackLocale: 'en',
        sourceFilesTouched: false
      })
    }));
  });

  it('supports scoped uninstall and does not remove the default locale', async () => {
    const { db } = createI18nDb();
    const audit = { record: vi.fn(async () => undefined) };
    const sourcePath = await createLanguagePack({
      packId: 'community.pt',
      locale: 'pt',
      displayName: 'Portuguese',
      catalog: {
        'router.unknownCommand': 'Comando desconhecido.'
      }
    });
    const i18n = new I18nService({ db: db as unknown as PrismaClient, audit: audit as AuditLogger });

    await i18n.installFromDirectory(sourcePath, { kind: 'GROUP', subjectId: 'group@g.us' });
    await i18n.setLocalePreference('GROUP', 'group@g.us', 'pt');

    await expect(i18n.uninstallLanguagePack({
      locale: 'pt',
      scope: { kind: 'GROUP', subjectId: 'group@g.us' }
    })).resolves.toMatchObject({
      kind: 'updated',
      locale: 'pt',
      scope: { kind: 'GROUP', subjectId: 'group@g.us' },
      fallbackLocale: 'en'
    });
    await expect(i18n.listInstalledPacks({ kind: 'GROUP', subjectId: 'group@g.us' })).resolves.toEqual([]);
    await expect(i18n.resolveLocale({
      message: groupMessage(),
      actor: testMessageActor('admin@c.us', ['admin@c.us'], { identityId: ADMIN_IDENTITY_ID })
    })).resolves.toMatchObject({
      locale: 'en',
      source: 'GROUP'
    });

    await expect(i18n.uninstallLanguagePack({
      locale: 'en',
      scope: { kind: 'GLOBAL', subjectId: 'global' }
    })).resolves.toEqual({
      kind: 'non-removable',
      locale: 'en',
      scope: { kind: 'GLOBAL', subjectId: 'global' },
      reason: 'default-locale'
    });
  });

  it('reloads active catalogs from persisted state, falls back to full reload for locale requests, and preserves previous catalogs on failure', async () => {
    const { db, packs } = createI18nDb();
    const audit = { record: vi.fn(async () => undefined) };
    const sourcePath = await createLanguagePack({
      packId: 'community.pt',
      locale: 'pt',
      displayName: 'Portuguese',
      catalog: {
        'router.unknownCommand': 'Comando desconhecido.'
      }
    });
    const i18n = new I18nService({ db: db as unknown as PrismaClient, audit: audit as AuditLogger });

    await i18n.installFromDirectory(sourcePath);
    await writeFile(path.join(sourcePath, 'core.json'), JSON.stringify({
      'router.unknownCommand': 'Comando atualizado.'
    }), 'utf8');

    await expect(i18n.reloadLanguagePacks({ locale: 'pt', actorIdentityId: ADMIN_IDENTITY_ID })).resolves.toEqual({
      kind: 'reloaded',
      locales: ['en', 'pt', 'pt-PT'],
      requestedLocale: 'pt',
      targetedReloadSupported: false
    });
    expect(i18n.translate('pt', 'core.router.unknownCommand')).toBe('Comando atualizado.');
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'language.reloaded',
      targetJson: expect.objectContaining({
        requestedLocale: 'pt',
        locales: ['en', 'pt', 'pt-PT'],
        targetedReloadSupported: false
      })
    }));

    await writeFile(path.join(sourcePath, 'language-pack.json'), '{', 'utf8');
    await expect(i18n.reloadLanguagePacks({ actorIdentityId: ADMIN_IDENTITY_ID })).resolves.toMatchObject({
      kind: 'failed',
      preservedPreviousCatalogs: true
    });
    expect(i18n.translate('pt', 'core.router.unknownCommand')).toBe('Comando atualizado.');
  });
});

function languageRouter(overrides: Partial<I18nService>): CommandRouter {
  const router = new CommandRouter({
    authorize: async () => ({ allowed: true }),
    enforceRateLimit: async (_context: unknown, _metadata: unknown, decision: unknown) => decision
  } as never);
  registerLanguageCommands(router, {
    listInstalledPacks: vi.fn(async () => []),
    getDefaultLocale: vi.fn(() => 'en'),
    installFromDirectory: vi.fn(),
    validateDirectory: vi.fn(),
    setPackLocaleEnabled: vi.fn(),
    uninstallLanguagePack: vi.fn(async (): Promise<LanguagePackUninstallResult> => ({
      kind: 'updated',
      locale: 'pt',
      scope: { kind: 'GLOBAL', subjectId: 'global' },
      removedCount: 1,
      sourceFilesTouched: false
    })),
    setLocalePreference: vi.fn(),
    hasLocaleForSubject: vi.fn(() => true),
    reloadLanguagePacks: vi.fn(async (): Promise<LanguagePackReloadResult> => ({
      kind: 'reloaded',
      locales: ['en'],
      targetedReloadSupported: false
    })),
    resolveLocale: vi.fn(async () => ({
      locale: 'en',
      source: 'DEFAULT',
      languagePackScopes: []
    })),
    installedLocales: vi.fn(() => ['en']),
    ...overrides
  } as unknown as I18nService);
  return router;
}

async function route(router: CommandRouter, body: string, message: NormalizedMessage = privateMessage()) {
  const command = parseCommand(body);
  if (!command) {
    throw new Error('expected command');
  }
  return router.route({
    message: { ...message, body },
    command,
    transport: new MockTransportAdapter(),
    actor: testMessageActor(message.senderWid, [message.senderWid], {
      deliveryChatId: message.senderWid,
      identityId: ADMIN_IDENTITY_ID,
      fromMe: message.fromMe
    })
  });
}

async function createLanguagePack(input: {
  packId: string;
  locale: string;
  displayName: string;
  catalog: Record<string, string>;
}): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wa-language-pack-'));
  await writeFile(path.join(dir, 'language-pack.json'), JSON.stringify({
    packId: input.packId,
    version: '1.0.0',
    locale: input.locale,
    displayName: input.displayName,
    namespaces: ['core']
  }), 'utf8');
  await writeFile(path.join(dir, 'core.json'), JSON.stringify(input.catalog), 'utf8');
  return dir;
}

function createI18nDb(seed: {
  packs?: Array<{
    id?: string;
    whatsAppAccountId?: string;
    scopeKind: 'GLOBAL' | 'SCOPE' | 'GROUP' | 'IDENTITY';
    scopeId: string;
    packId: string;
    version: string;
    locale: string;
    displayName: string;
    source?: string | null | undefined;
    enabled: boolean;
    manifestJson: unknown;
    catalogsJson: unknown;
  }>;
  preferences?: Array<{
    subjectKind: 'GLOBAL' | 'SCOPE' | 'GROUP' | 'IDENTITY';
    subjectId: string;
    locale: string;
  }>;
} = {}) {
  const packs = seed.packs?.map((pack, index) => ({ id: pack.id ?? `pack-${index + 1}`, ...pack })) ?? [];
  const preferences = [...(seed.preferences ?? [])];

  return {
    packs,
    preferences,
    db: {
      pluginInstallation: { findMany: vi.fn(async () => []) },
      languagePackInstallation: {
        upsert: vi.fn(async ({ where, create, update }) => {
          const key = where.whatsAppAccountId_scopeKind_scopeId_packId_version_locale ?? where.scopeKind_scopeId_packId_version_locale;
          const existing = packs.find((pack) =>
            pack.scopeKind === key.scopeKind &&
            pack.scopeId === key.scopeId &&
            pack.packId === key.packId &&
            pack.version === key.version &&
            pack.locale === key.locale
          );
          if (existing) {
            Object.assign(existing, update);
            return { ...existing };
          }
          const row = { id: `pack-${packs.length + 1}`, ...create };
          packs.push(row);
          return { ...row };
        }),
        findMany: vi.fn(async ({ where, orderBy }: {
          where?: {
            whatsAppAccountId?: string;
            enabled?: boolean;
            scopeKind?: 'GLOBAL' | 'SCOPE' | 'GROUP' | 'IDENTITY';
            scopeId?: string;
            locale?: string;
            source?: { not?: null };
          };
          orderBy?: unknown;
        } = {}) => {
          const rows = packs.filter((pack) =>
            (where?.whatsAppAccountId === undefined || pack.whatsAppAccountId === where.whatsAppAccountId) &&
            (where?.enabled === undefined || pack.enabled === where.enabled) &&
            (where?.scopeKind === undefined || pack.scopeKind === where.scopeKind) &&
            (where?.scopeId === undefined || pack.scopeId === where.scopeId) &&
            (where?.locale === undefined || pack.locale === where.locale) &&
            (where?.source?.not === undefined || pack.source != null)
          );
          const sorted = orderBy
            ? [...rows].sort((left, right) =>
              left.scopeKind.localeCompare(right.scopeKind) ||
              left.scopeId.localeCompare(right.scopeId) ||
              left.locale.localeCompare(right.locale) ||
              left.packId.localeCompare(right.packId) ||
              left.version.localeCompare(right.version))
            : rows;
          return sorted.map((row) => ({ ...row }));
        }),
        update: vi.fn(async ({ where, data }: {
          where: { id: string };
          data: Partial<{
            displayName: string;
            source: string | null;
            manifestJson: unknown;
            catalogsJson: unknown;
          }>;
        }) => {
          const match = packs.find((pack) => pack.id === where.id);
          if (!match) {
            throw new Error(`missing language pack ${where.id}`);
          }
          Object.assign(match, data);
          return { ...match };
        }),
        updateMany: vi.fn(async ({ where, data }: {
          where: {
            scopeKind: 'GLOBAL' | 'SCOPE' | 'GROUP' | 'IDENTITY';
            scopeId: string;
            locale: string;
          };
          data: { enabled: boolean };
        }) => {
          let count = 0;
          for (const pack of packs) {
            if (pack.scopeKind === where.scopeKind && pack.scopeId === where.scopeId && pack.locale === where.locale) {
              pack.enabled = data.enabled;
              count += 1;
            }
          }
          return { count };
        }),
        deleteMany: vi.fn(async ({ where }: {
          where: {
            scopeKind: 'GLOBAL' | 'SCOPE' | 'GROUP' | 'IDENTITY';
            scopeId: string;
            locale: string;
          };
        }) => {
          const before = packs.length;
          for (let index = packs.length - 1; index >= 0; index -= 1) {
            const pack = packs[index]!;
            if (pack.scopeKind === where.scopeKind && pack.scopeId === where.scopeId && pack.locale === where.locale) {
              packs.splice(index, 1);
            }
          }
          return { count: before - packs.length };
        })
      },
      localePreference: {
        upsert: vi.fn(async ({ where, create, update }) => {
          const key = where.whatsAppAccountId_subjectKind_subjectId ?? where.subjectKind_subjectId;
          const existing = preferences.find((preference) =>
            preference.subjectKind === key.subjectKind &&
            preference.subjectId === key.subjectId
          );
          if (existing) {
            Object.assign(existing, update);
            return { ...existing };
          }
          preferences.push({ ...create });
          return { ...create };
        }),
        findMany: vi.fn(async ({ where }) =>
          preferences
            .filter((preference) =>
              preference.subjectKind === where.subjectKind &&
              where.subjectId.in.includes(preference.subjectId)
            )
            .map((row) => ({ ...row }))
        ),
        findUnique: vi.fn(async ({ where }) => {
          const key = where.whatsAppAccountId_subjectKind_subjectId ?? where.subjectKind_subjectId;
          const match = preferences.find((preference) =>
            preference.subjectKind === key.subjectKind &&
            preference.subjectId === key.subjectId
          );
          return match ? { ...match } : null;
        }),
        update: vi.fn(async ({ where, data }) => {
          const key = where.whatsAppAccountId_subjectKind_subjectId ?? where.subjectKind_subjectId;
          const match = preferences.find((preference) =>
            preference.subjectKind === key.subjectKind &&
            preference.subjectId === key.subjectId
          );
          if (!match) {
            throw new Error(`missing locale preference ${key.subjectKind}:${key.subjectId}`);
          }
          Object.assign(match, data);
          return { ...match };
        })
      }
    }
  };
}

function privateMessage(): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: 'admin@c.us',
    authorWid: 'admin@c.us',
    senderWid: 'admin@c.us',
    fromMe: false,
    timestamp: new Date('2026-06-11T00:00:00.000Z'),
    type: 'chat',
    body: '',
    hasMedia: false,
    links: [],
    mentions: [],
    context: 'private'
  };
}

function groupMessage(): NormalizedMessage {
  return {
    ...privateMessage(),
    chatId: 'group@g.us',
    body: '',
    context: 'group'
  };
}
