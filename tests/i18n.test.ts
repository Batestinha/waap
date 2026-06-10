import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { I18nService } from '../src/core/i18n';
import type { LocalePreferenceSubjectKind } from '../src/core/i18n';
import type { NormalizedMessage } from '../src/wa/transportTypes';

describe('I18nService', () => {
  it('installs a local language pack directory and uses its catalog', async () => {
    const db = createI18nDb();
    const sourcePath = await createLanguagePack({
      packId: 'community.pt',
      locale: 'pt',
      displayName: 'Portuguese',
      catalog: {
        'router.unknownCommand': 'Comando desconhecido. Use /help.'
      }
    });
    const i18n = new I18nService({ db });

    await expect(i18n.installFromDirectory(sourcePath)).resolves.toMatchObject({
      packId: 'community.pt',
      locale: 'pt'
    });

    expect(i18n.translate('pt', 'core.router.unknownCommand')).toBe('Comando desconhecido. Use /help.');
    expect(await i18n.listInstalledPacks()).toEqual([
      expect.objectContaining({
        packId: 'community.pt',
        locale: 'pt',
        enabled: true
      })
    ]);
  });

  it('falls back from regional locale to base language and then English', () => {
    const i18n = new I18nService();
    i18n.registerCatalog('pt', 'core', {
      'router.unknownCommand': 'Comando desconhecido.'
    });

    expect(i18n.translate('pt-BR', 'core.router.unknownCommand')).toBe('Comando desconhecido.');
    expect(i18n.translate('pt-BR', 'core.router.commandFailed')).toBe('Command failed. Check the bot logs for details.');
  });

  it('resolves identity preferences before global preferences', async () => {
    const db = createI18nDb();
    const i18n = new I18nService({ db });
    i18n.registerCatalog('pt', 'core', {
      'router.unknownCommand': 'Comando desconhecido.'
    });
    i18n.registerCatalog('es', 'core', {
      'router.unknownCommand': 'Comando desconocido.'
    });
    await i18n.setLocalePreference('GLOBAL', 'global', 'es');
    await i18n.setLocalePreference('IDENTITY', 'user@c.us', 'pt');

    const resolved = await i18n.resolveLocale({
      message: message('user@c.us')
    });

    expect(resolved).toMatchObject({
      locale: 'pt',
      source: 'IDENTITY',
      subjectId: 'user@c.us'
    });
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

function createI18nDb(): PrismaClient {
  const packs: Array<{
    packId: string;
    version: string;
    locale: string;
    displayName: string;
    source?: string | null | undefined;
    enabled: boolean;
    manifestJson: unknown;
    catalogsJson: unknown;
  }> = [];
  const preferences: Array<{
    subjectKind: LocalePreferenceSubjectKind;
    subjectId: string;
    locale: string;
  }> = [];

  return {
    languagePackInstallation: {
      upsert: vi.fn(async ({ where, create, update }) => {
        const key = where.packId_version_locale;
        const existing = packs.find((pack) =>
          pack.packId === key.packId &&
          pack.version === key.version &&
          pack.locale === key.locale
        );
        if (existing) {
          Object.assign(existing, update);
          return existing;
        }
        packs.push(create);
        return create;
      }),
      findMany: vi.fn(async ({ where, orderBy }: { where?: { enabled?: boolean }; orderBy?: unknown }) => {
        const rows = where?.enabled === undefined ? packs : packs.filter((pack) => pack.enabled === where.enabled);
        return orderBy ? [...rows].sort((left, right) => left.locale.localeCompare(right.locale)) : rows;
      }),
      updateMany: vi.fn(async ({ where, data }: { where: { locale: string }; data: { enabled: boolean } }) => {
        let count = 0;
        for (const pack of packs) {
          if (pack.locale === where.locale) {
            pack.enabled = data.enabled;
            count += 1;
          }
        }
        return { count };
      })
    },
    localePreference: {
      upsert: vi.fn(async ({ where, create, update }) => {
        const key = where.subjectKind_subjectId;
        const existing = preferences.find((preference) =>
          preference.subjectKind === key.subjectKind &&
          preference.subjectId === key.subjectId
        );
        if (existing) {
          Object.assign(existing, update);
          return existing;
        }
        preferences.push(create);
        return create;
      }),
      findMany: vi.fn(async ({ where }) =>
        preferences.filter((preference) =>
          preference.subjectKind === where.subjectKind &&
          where.subjectId.in.includes(preference.subjectId)
        )
      ),
      findUnique: vi.fn(async ({ where }) => {
        const key = where.subjectKind_subjectId;
        return preferences.find((preference) =>
          preference.subjectKind === key.subjectKind &&
          preference.subjectId === key.subjectId
        ) ?? null;
      })
    }
  } as unknown as PrismaClient;
}

function message(senderWid: string): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: senderWid,
    authorWid: senderWid,
    senderWid,
    fromMe: false,
    timestamp: new Date('2026-06-10T00:00:00.000Z'),
    type: 'chat',
    body: '/help',
    hasMedia: false,
    mentionedWids: [],
    context: 'private'
  };
}
