import { access, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import type { AuditLogger } from '../src/platform/audit/auditLog';
import {
  I18nService,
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

    await expect(i18n.uninstallLanguagePack({
      locale: 'pt',
      scope: { kind: 'GLOBAL', subjectId: 'global' },
      actorIdentityId: ADMIN_IDENTITY_ID
    })).resolves.toEqual({
      kind: 'updated',
      locale: 'pt',
      scope: { kind: 'GLOBAL', subjectId: 'global' },
      removedCount: 1,
      sourceFilesTouched: false
    });

    await expect(access(path.join(sourcePath, 'language-pack.json'))).resolves.toBeUndefined();
    await expect(i18n.listInstalledPacks()).resolves.toEqual([]);
    await expect(i18n.resolveIdentityLocale('member@c.us')).resolves.toMatchObject({
      locale: 'en',
      source: 'DEFAULT'
    });
    await expect(i18n.setLocalePreference('GLOBAL', 'global', 'pt')).rejects.toThrow(
      'Choose a Bot Profile for the reply language.'
    );
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'language.uninstalled',
      targetJson: expect.objectContaining({
        locale: 'pt',
        scopeKind: 'GLOBAL',
        subjectId: 'global',
        removedCount: 1,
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
    scopeKind: 'GLOBAL' | 'PROFILE' | 'GROUP' | 'IDENTITY';
    subjectId: string;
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
    subjectKind: 'GLOBAL' | 'PROFILE' | 'GROUP' | 'IDENTITY';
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
          const key = where.whatsAppAccountId_scopeKind_subjectId_packId_version_locale ?? where.scopeKind_subjectId_packId_version_locale;
          const existing = packs.find((pack) =>
            pack.scopeKind === key.scopeKind &&
            pack.subjectId === key.subjectId &&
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
            scopeKind?: 'GLOBAL' | 'PROFILE' | 'GROUP' | 'IDENTITY';
            subjectId?: string;
            locale?: string;
            source?: { not?: null };
          };
          orderBy?: unknown;
        } = {}) => {
          const rows = packs.filter((pack) =>
            (where?.whatsAppAccountId === undefined || pack.whatsAppAccountId === where.whatsAppAccountId) &&
            (where?.enabled === undefined || pack.enabled === where.enabled) &&
            (where?.scopeKind === undefined || pack.scopeKind === where.scopeKind) &&
            (where?.subjectId === undefined || pack.subjectId === where.subjectId) &&
            (where?.locale === undefined || pack.locale === where.locale) &&
            (where?.source?.not === undefined || pack.source != null)
          );
          const sorted = orderBy
            ? [...rows].sort((left, right) =>
              left.scopeKind.localeCompare(right.scopeKind) ||
              left.subjectId.localeCompare(right.subjectId) ||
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
            scopeKind: 'GLOBAL' | 'PROFILE' | 'GROUP' | 'IDENTITY';
            subjectId: string;
            locale: string;
          };
          data: { enabled: boolean };
        }) => {
          let count = 0;
          for (const pack of packs) {
            if (pack.scopeKind === where.scopeKind && pack.subjectId === where.subjectId && pack.locale === where.locale) {
              pack.enabled = data.enabled;
              count += 1;
            }
          }
          return { count };
        }),
        deleteMany: vi.fn(async ({ where }: {
          where: {
            scopeKind: 'GLOBAL' | 'PROFILE' | 'GROUP' | 'IDENTITY';
            subjectId: string;
            locale: string;
          };
        }) => {
          const before = packs.length;
          for (let index = packs.length - 1; index >= 0; index -= 1) {
            const pack = packs[index]!;
            if (pack.scopeKind === where.scopeKind && pack.subjectId === where.subjectId && pack.locale === where.locale) {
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
