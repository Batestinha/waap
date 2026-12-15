import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Prisma, type PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { languageCatalogsSha256, type LanguageCatalogContribution } from '../src/platform/i18n/languagePackRefresh';
import { I18nService } from '../src/platform/i18n';
import type { LocalePreferenceSubjectKind } from '../src/platform/i18n';
import { isNaturalDateParserReadyForLocale } from '../src/platform/naturalDate/chronoLocale';
import type { NormalizedMessage } from '../src/platform/transport/transportTypes';
import { identityAddressResolution } from './identityAddressTestDouble';

const USER_IDENTITY_ID = 'identity-user';
const MEMBER_IDENTITY_ID = 'identity-member';
const temporaryPackDirectories = new Set<string>();

afterEach(async () => {
  for (const directory of temporaryPackDirectories) await rm(directory, { recursive: true, force: true });
  temporaryPackDirectories.clear();
});

describe('I18nService', () => {
  it('ships login, recovery, and registration OTP messages in both Hub locales', () => {
    const i18n = new I18nService();

    expect(i18n.translator('en')(
      'core.mfa.topomarePasswordRecoveryOtp',
      { code: '01234567' }
    )).toContain('Topomare password recovery code: 01234567');
    expect(i18n.translator('pt-PT')(
      'core.mfa.topomareLoginOtp',
      { code: '76543210' }
    )).toContain('Código de início de sessão em Topo & Maré: 76543210');
    expect(i18n.translator('pt-PT')('core.mfa.topomareRegistrationOtp', { code: '01234567' }))
      .toContain('Código de registo de Topo & Maré: 01234567');
    expect(i18n.translator('en')('core.mfa.topomareRegistrationOtp', { code: '01234567' }))
      .toContain('Topo & Maré registration code: 01234567');
  });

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

  it('resolves identity preferences before profile preferences', async () => {
    const db = createI18nDb();
    const i18n = new I18nService({ db });
    i18n.registerCatalog('pt', 'core', {
      'router.unknownCommand': 'Comando desconhecido.'
    });
    i18n.registerCatalog('es', 'core', {
      'router.unknownCommand': 'Comando desconocido.'
    });
    await i18n.setLocalePreference('SCOPE', 'scope-1', 'es');
    await i18n.setLocalePreference('IDENTITY', USER_IDENTITY_ID, 'pt');

    const resolved = await i18n.resolveLocale({
      scopeId: 'scope-1',
      message: message('user@c.us'),
      actor: actor('user@c.us', USER_IDENTITY_ID)
    });

    expect(resolved).toMatchObject({
      locale: 'pt',
      source: 'IDENTITY',
      subjectId: USER_IDENTITY_ID
    });
  });

  it('uses the group language pack and preference for all group members', async () => {
    const db = createI18nDb();
    const i18n = new I18nService({ db });
    const sourcePath = await createLanguagePack({
      packId: 'community.pt',
      locale: 'pt',
      displayName: 'Portuguese',
      catalog: {
        'router.unknownCommand': 'Comando desconhecido.'
      }
    });

    await i18n.installFromDirectory(sourcePath, { kind: 'GROUP', subjectId: 'group@g.us' });
    await i18n.setLocalePreference('GROUP', 'group@g.us', 'pt');

    const resolved = await i18n.resolveLocale({
      message: message('member@c.us', 'group@g.us', 'group')
    });

    expect(resolved).toMatchObject({
      locale: 'pt',
      source: 'GROUP',
      subjectId: 'group@g.us'
    });
    expect(i18n.translate(resolved.locale, 'core.router.unknownCommand', {}, resolved.languagePackScopes))
      .toBe('Comando desconhecido.');
  });

  it('readies the natural-date parser after a scope locale preference changes', async () => {
    const db = createI18nDb();
    const i18n = new I18nService({ db });
    i18n.registerCatalog('de', 'core', {
      'router.unknownCommand': 'Unbekannter Befehl.'
    });

    await i18n.setLocalePreference('SCOPE', 'scope-1', 'de');

    expect(isNaturalDateParserReadyForLocale('de')).toBe(true);
  });

  it('uses a scope locale for private identity translators when a scope is provided', async () => {
    const db = createI18nDb();
    const i18n = new I18nService({ db });
    const sourcePath = await createLanguagePack({
      packId: 'community.pt',
      locale: 'pt',
      displayName: 'Portuguese',
      catalog: {
        'router.unknownCommand': 'Comando desconhecido.'
      }
    });

    await i18n.installFromDirectory(sourcePath, { kind: 'SCOPE', subjectId: 'scope-1' });
    await i18n.setLocalePreference('SCOPE', 'scope-1', 'pt');

    const t = await i18n.translatorForIdentity(MEMBER_IDENTITY_ID, 'scope-1');
    expect(t('core.router.unknownCommand')).toBe('Comando desconhecido.');
  });

  it('resolves scope-only translators without an identity or synthetic message', async () => {
    const db = createI18nDb();
    const i18n = new I18nService({ db });
    const sourcePath = await createLanguagePack({
      packId: 'community.pt',
      locale: 'pt',
      displayName: 'Portuguese',
      catalog: {
        'router.unknownCommand': 'Comando desconhecido.'
      }
    });

    await i18n.installFromDirectory(sourcePath, { kind: 'SCOPE', subjectId: 'scope-1' });
    await i18n.setLocalePreference('SCOPE', 'scope-1', 'pt');

    const resolved = await i18n.resolveScopeLocale('scope-1');
    const t = await i18n.translatorForScope('scope-1');
    expect(resolved).toMatchObject({ locale: 'pt', source: 'SCOPE', subjectId: 'scope-1' });
    expect(t('core.router.unknownCommand')).toBe('Comando desconhecido.');
  });

  it('refreshes source-backed language pack rows before runtime reload', async () => {
    const db = createI18nDb();
    const sourcePath = await createLanguagePack({
      packId: 'community.pt',
      locale: 'pt',
      displayName: 'Portuguese',
      catalog: {
        'router.unknownCommand': 'Comando antigo.'
      }
    });
    const i18n = new I18nService({ db, audit: { record: vi.fn() } as never });

    await i18n.installFromDirectory(sourcePath);
    expect(i18n.translate('pt', 'core.router.unknownCommand')).toBe('Comando antigo.');

    await writeFile(path.join(sourcePath, 'core.json'), JSON.stringify({
      'router.unknownCommand': 'Comando atualizado.'
    }), 'utf8');

    await expect(i18n.reloadLanguagePacks()).resolves.toMatchObject({ kind: 'reloaded' });
    expect(i18n.translate('pt', 'core.router.unknownCommand')).toBe('Comando atualizado.');
  });

  it('refreshes source-backed rows before a fresh runtime loads installed packs', async () => {
    const db = createI18nDb();
    const sourcePath = await createLanguagePack({
      packId: 'community.pt',
      locale: 'pt',
      displayName: 'Portuguese',
      catalog: {
        'router.unknownCommand': 'Comando antigo.'
      }
    });
    const installer = new I18nService({ db });

    await installer.installFromDirectory(sourcePath);
    await writeFile(path.join(sourcePath, 'core.json'), JSON.stringify({
      'router.unknownCommand': 'Comando atualizado.',
      'mfa.topomareRegistrationOtp': 'Código de registo: {code}',
      'archive.webNotice': 'Abre o Arquivo de Conversas: {archiveUrl}'
    }), 'utf8');

    const runtime = new I18nService({ db });
    await runtime.refreshSourceBackedLanguagePacks();
    await runtime.loadInstalledLanguagePacks();

    expect(runtime.translate('pt', 'core.router.unknownCommand')).toBe('Comando atualizado.');
    expect(runtime.translate('pt', 'core.mfa.topomareRegistrationOtp', { code: '01234567' })).toBe('Código de registo: 01234567');
    expect(runtime.translate('pt', 'core.archive.webNotice', { archiveUrl: 'https://chatarchive.topomare.de' }))
      .toBe('Abre o Arquivo de Conversas: https://chatarchive.topomare.de');
  });

  it('can refresh source-backed language pack rows across accounts during startup', async () => {
    const db = createI18nDb();
    const sourcePath = await createLanguagePack({
      packId: 'community.pt',
      locale: 'pt',
      displayName: 'Portuguese',
      catalog: {
        'router.unknownCommand': 'Comando antigo.'
      }
    });
    const currentInstaller = new I18nService({ db, whatsAppAccountId: 'current-profile' });
    const otherInstaller = new I18nService({ db, whatsAppAccountId: 'other-profile' });

    await currentInstaller.installFromDirectory(sourcePath);
    await otherInstaller.installFromDirectory(sourcePath);
    await writeFile(path.join(sourcePath, 'core.json'), JSON.stringify({
      'router.unknownCommand': 'Comando atualizado.'
    }), 'utf8');

    const startup = new I18nService({ db, whatsAppAccountId: 'current-profile' });
    await startup.refreshSourceBackedLanguagePacks({ allAccounts: true });
    const otherRuntime = new I18nService({ db, whatsAppAccountId: 'other-profile' });
    await otherRuntime.loadInstalledLanguagePacks();

    expect(otherRuntime.translate('pt', 'core.router.unknownCommand')).toBe('Comando atualizado.');
  });

  it('does not rewrite unchanged catalogs, including JSONB key reordering', async () => {
    const db = createI18nDb();
    const sourcePath = await createLanguagePack({ packId: 'community.pt', locale: 'pt', displayName: 'Portuguese',
      catalog: { 'router.unknownCommand': 'Unknown', 'router.commandFailed': 'Failed' } });
    const i18n = new I18nService({ db });
    await i18n.installFromDirectory(sourcePath);
    await i18n.refreshSourceBackedLanguagePacks();
    const [pack] = await db.languagePackInstallation.findMany();
    const manifest = pack!.manifestJson as Record<string, Prisma.JsonValue>;
    await db.languagePackInstallation.update({ where: { id: pack!.id }, data: {
      manifestJson: Object.fromEntries(Object.entries(manifest).reverse()),
      catalogsJson: { core: { 'router.commandFailed': 'Failed', 'router.unknownCommand': 'Unknown' } }
    } });
    const before = await db.languagePackInstallation.findMany();
    vi.mocked(db.languagePackInstallation.update).mockClear();
    await i18n.refreshSourceBackedLanguagePacks();
    await i18n.refreshSourceBackedLanguagePacks();
    expect(db.languagePackInstallation.update).not.toHaveBeenCalled();
    expect(await db.languagePackInstallation.findMany()).toEqual(before);
  });

  it('accepts an identical refresh committed by another starting process', async () => {
    const db = createI18nDb();
    const sourcePath = await createLanguagePack({ packId: 'community.pt', locale: 'pt', displayName: 'Portuguese',
      catalog: { 'router.unknownCommand': 'Old' } });
    await new I18nService({ db }).installFromDirectory(sourcePath);
    await writeFile(path.join(sourcePath, 'core.json'), JSON.stringify({ 'router.unknownCommand': 'New' }), 'utf8');
    let release!: () => void;
    const bothRead = new Promise<void>(resolve => { release = resolve; });
    let arrivals = 0;
    const catalogSources = async () => {
      if (++arrivals === 2) release();
      await bothRead;
      return [];
    };
    const bot = new I18nService({ db, catalogSources });
    const worker = new I18nService({ db, catalogSources });
    await Promise.all([bot.refreshSourceBackedLanguagePacks(), worker.refreshSourceBackedLanguagePacks()]);
    expect(db.languagePackInstallation.findFirst).toHaveBeenCalledTimes(1);
    await bot.loadInstalledLanguagePacks();
    await worker.loadInstalledLanguagePacks();
    expect(bot.translate('pt', 'core.router.unknownCommand')).toBe('New');
    expect(worker.translate('pt', 'core.router.unknownCommand')).toBe('New');
  });

  it('preserves custom text and disabled state when source defaults advance, including reinstall', async () => {
    const db = createI18nDb();
    const sourcePath = await createLanguagePack({ packId: 'community.pt', locale: 'pt', displayName: 'Portuguese',
      catalog: { 'router.unknownCommand': 'Old', 'router.commandFailed': 'Old failure' } });
    const i18n = new I18nService({ db });
    await i18n.installFromDirectory(sourcePath);
    const [pack] = await db.languagePackInstallation.findMany();
    await db.languagePackInstallation.update({ where: { id: pack!.id }, data: {
      enabled: false, catalogsJson: { core: { 'router.unknownCommand': 'Custom', 'router.commandFailed': 'Old failure' } }
    } });
    await writeFile(path.join(sourcePath, 'core.json'), JSON.stringify({ 'router.unknownCommand': 'New', 'router.commandFailed': 'New failure' }), 'utf8');
    await i18n.refreshSourceBackedLanguagePacks();
    expect(await i18n.listInstalledPacks()).toMatchObject([{ enabled: false, sourceBaselineKnown: true,
      refreshConflicts: [{ namespace: 'core', key: 'router.unknownCommand', reason: 'customized' }] }]);
    await i18n.installFromDirectory(sourcePath);
    expect(i18n.translate('pt', 'core.router.unknownCommand')).toBe('Custom');
    expect(i18n.translate('pt', 'core.router.commandFailed')).toBe('New failure');
  });

  it('retains plugin catalogs and provenance after their source is no longer installed', async () => {
    const db = createI18nDb();
    const sourcePath = await createLanguagePack({ packId: 'community.pt', locale: 'pt', displayName: 'Portuguese', catalog: { 'router.unknownCommand': 'Core' } });
    let contributions: LanguageCatalogContribution[] = [{ namespace: 'official.fixture', locale: 'pt', catalog: { greeting: 'Hello' }, provenance: {
      kind: 'plugin', source: 'official.fixture', version: '1.0.0', packageSha256: 'a'.repeat(64), catalogSha256: languageCatalogsSha256({ 'official.fixture': { greeting: 'Hello' } })
    } }];
    const catalogSources = vi.fn(async () => contributions);
    const i18n = new I18nService({ db, whatsAppAccountId: 'tenant-a', catalogSources });
    await i18n.installFromDirectory(sourcePath);
    expect(catalogSources).toHaveBeenCalledWith('tenant-a', 'pt', new Set(['core']));
    contributions = [];
    await i18n.refreshSourceBackedLanguagePacks();
    await i18n.loadInstalledLanguagePacks();
    expect(i18n.translate('pt', 'official.fixture.greeting')).toBe('Hello');
    const [pack] = await db.languagePackInstallation.findMany();
    expect(pack?.manifestJson).toMatchObject({ namespaces: ['core', 'official.fixture'] });
    expect(pack?.sourceProvenanceJson).toMatchObject({ 'official.fixture': { packageSha256: 'a'.repeat(64) } });
  });

  it('rejects a mismatched plugin catalog digest before overwriting stored catalogs', async () => {
    const db = createI18nDb();
    const sourcePath = await createLanguagePack({ packId: 'community.pt', locale: 'pt', displayName: 'Portuguese', catalog: { 'router.unknownCommand': 'Core' } });
    await new I18nService({ db }).installFromDirectory(sourcePath);
    const i18n = new I18nService({ db, catalogSources: async () => [{ namespace: 'official.fixture', locale: 'pt', catalog: { greeting: 'Changed' }, provenance: {
      kind: 'plugin', source: 'official.fixture', version: '1.0.0', packageSha256: 'a'.repeat(64), catalogSha256: 'b'.repeat(64)
    } }] });
    const before = await db.languagePackInstallation.findMany();
    await expect(i18n.refreshSourceBackedLanguagePacks()).rejects.toThrow('digest mismatch');
    expect(await db.languagePackInstallation.findMany()).toEqual(before);
  });

  it('rejects a stale refresh without losing a concurrent edit', async () => {
    const db = createI18nDb();
    const sourcePath = await createLanguagePack({ packId: 'community.pt', locale: 'pt', displayName: 'Portuguese', catalog: { 'router.unknownCommand': 'Old' } });
    await new I18nService({ db }).installFromDirectory(sourcePath);
    await writeFile(path.join(sourcePath, 'core.json'), JSON.stringify({ 'router.unknownCommand': 'New' }), 'utf8');
    const i18n = new I18nService({ db, catalogSources: async () => {
      const [pack] = await db.languagePackInstallation.findMany();
      await db.languagePackInstallation.update({ where: { id: pack!.id }, data: { catalogsJson: { core: { 'router.unknownCommand': 'Concurrent edit' } } } });
      return [];
    } });
    await expect(i18n.refreshSourceBackedLanguagePacks()).rejects.toThrow('Missing or changed language pack');
    expect((await db.languagePackInstallation.findMany())[0]?.catalogsJson).toEqual({ core: { 'router.unknownCommand': 'Concurrent edit' } });
  });

  it('ignores identity language packs and preferences in groups', async () => {
    const db = createI18nDb();
    const i18n = new I18nService({ db });
    const identityPackPath = await createLanguagePack({
      packId: 'community.pt',
      locale: 'pt',
      displayName: 'Portuguese',
      catalog: {
        'router.unknownCommand': 'Comando desconhecido.'
      }
    });
    const groupPackPath = await createLanguagePack({
      packId: 'community.es',
      locale: 'es',
      displayName: 'Spanish',
      catalog: {
        'router.unknownCommand': 'Comando desconocido.'
      }
    });

    await i18n.installFromDirectory(identityPackPath, { kind: 'IDENTITY', subjectId: MEMBER_IDENTITY_ID });
    await i18n.installFromDirectory(groupPackPath, { kind: 'GROUP', subjectId: 'group@g.us' });
    await i18n.setLocalePreference('IDENTITY', MEMBER_IDENTITY_ID, 'pt');
    await i18n.setLocalePreference('GROUP', 'group@g.us', 'es');

    const privateLocale = await i18n.resolveLocale({
      message: message('member@c.us'),
      actor: actor('member@c.us', MEMBER_IDENTITY_ID)
    });
    const groupLocale = await i18n.resolveLocale({
      message: message('member@c.us', 'group@g.us', 'group'),
      actor: actor('member@c.us', MEMBER_IDENTITY_ID)
    });

    expect(privateLocale).toMatchObject({
      locale: 'pt',
      source: 'IDENTITY'
    });
    expect(i18n.translate(privateLocale.locale, 'core.router.unknownCommand', {}, privateLocale.languagePackScopes))
      .toBe('Comando desconhecido.');
    expect(groupLocale).toMatchObject({
      locale: 'es',
      source: 'GROUP',
      subjectId: 'group@g.us'
    });
    expect(i18n.translate(groupLocale.locale, 'core.router.unknownCommand', {}, groupLocale.languagePackScopes))
      .toBe('Comando desconocido.');
  });

  it('rejects WhatsApp addresses as identity locale subjects', async () => {
    const i18n = new I18nService({ db: createI18nDb() });
    i18n.registerCatalog('pt', 'core', { 'router.unknownCommand': 'Comando desconhecido.' });

    await expect(i18n.setLocalePreference('IDENTITY', 'member@c.us', 'pt')).rejects.toThrow(
      'Authoritative identity member@c.us is unavailable.'
    );
  });
});

async function createLanguagePack(input: {
  packId: string;
  locale: string;
  displayName: string;
  catalog: Record<string, string>;
}): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wa-language-pack-'));
  temporaryPackDirectories.add(dir);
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
    id: string;
    whatsAppAccountId?: string | undefined;
    scopeKind: LocalePreferenceSubjectKind;
    scopeId: string;
    packId: string;
    version: string;
    locale: string;
    displayName: string;
    source?: string | null | undefined;
    enabled: boolean;
    manifestJson: unknown;
    catalogsJson: unknown;
    updatedAt: Date;
  }> = [];
  const preferences: Array<{
    subjectKind: LocalePreferenceSubjectKind;
    subjectId: string;
    locale: string;
  }> = [];
  const identities = new Map([
    [USER_IDENTITY_ID, { id: USER_IDENTITY_ID, wid: 'user@c.us', displayName: 'User' }],
    [MEMBER_IDENTITY_ID, { id: MEMBER_IDENTITY_ID, wid: 'member@c.us', displayName: 'Member' }]
  ]);

  return {
    $transaction<T>(this: PrismaClient, work: (tx: PrismaClient) => Promise<T>) { return work(this); },
    pluginInstance: { findMany: vi.fn(async () => []) },
    pluginInstallation: { findMany: vi.fn(async () => []) },
    languagePackInstallation: {
      upsert: vi.fn(async ({ where, create, update }) => {
        const key = where.whatsAppAccountId_scopeKind_scopeId_packId_version_locale ?? where.scopeKind_scopeId_packId_version_locale;
        const existing = packs.find((pack) =>
          (key.whatsAppAccountId === undefined || pack.whatsAppAccountId === key.whatsAppAccountId) &&
          pack.scopeKind === key.scopeKind &&
          pack.scopeId === key.scopeId &&
          pack.packId === key.packId &&
          pack.version === key.version &&
          pack.locale === key.locale
        );
        if (existing) {
          Object.assign(existing, update);
          existing.updatedAt = new Date(existing.updatedAt.getTime() + 1);
          return structuredClone(existing);
        }
        const row = { id: `pack-${packs.length + 1}`, updatedAt: new Date(), ...create };
        packs.push(row);
        return structuredClone(row);
      }),
      findMany: vi.fn(async ({ where, orderBy }: {
        where?: {
          whatsAppAccountId?: string;
          enabled?: boolean;
          locale?: string;
          scopeKind?: LocalePreferenceSubjectKind;
          scopeId?: string;
          source?: { not?: null };
        };
        orderBy?: unknown;
      } = {}) => {
        const rows = packs.filter((pack) =>
          (where?.whatsAppAccountId === undefined || pack.whatsAppAccountId === where.whatsAppAccountId) &&
          (where?.enabled === undefined || pack.enabled === where.enabled) &&
          (where?.locale === undefined || pack.locale === where.locale) &&
          (where?.scopeKind === undefined || pack.scopeKind === where.scopeKind) &&
          (where?.scopeId === undefined || pack.scopeId === where.scopeId) &&
          (where?.source?.not === undefined || pack.source != null)
        );
        return structuredClone(orderBy ? [...rows].sort((left, right) => left.locale.localeCompare(right.locale)) : rows);
      }),
      findFirst: vi.fn(async ({ where }: { where: { id: string; whatsAppAccountId: string } }) =>
        structuredClone(packs.find(pack => pack.id === where.id && pack.whatsAppAccountId === where.whatsAppAccountId) ?? null)),
      update: vi.fn(async ({ where, data }: {
        where: { id: string; whatsAppAccountId?: string; updatedAt?: Date };
        data: Partial<{
          displayName: string;
          source: string | null;
          manifestJson: unknown;
          catalogsJson: unknown;
        }>;
      }) => {
        const existing = packs.find((pack) => pack.id === where.id &&
          (where.whatsAppAccountId === undefined || pack.whatsAppAccountId === where.whatsAppAccountId) &&
          (where.updatedAt === undefined || pack.updatedAt.getTime() === where.updatedAt.getTime()));
        if (!existing) {
          throw new Prisma.PrismaClientKnownRequestError(`Missing or changed language pack ${where.id}`, {
            code: 'P2025', clientVersion: 'test'
          });
        }
        Object.assign(existing, data);
        existing.updatedAt = new Date(existing.updatedAt.getTime() + 1);
        return structuredClone(existing);
      }),
      updateMany: vi.fn(async ({ where, data }: {
        where: { scopeKind: LocalePreferenceSubjectKind; scopeId: string; locale: string };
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
        const key = where.whatsAppAccountId_subjectKind_subjectId ?? where.subjectKind_subjectId;
        return preferences.find((preference) =>
          preference.subjectKind === key.subjectKind &&
          preference.subjectId === key.subjectId
        ) ?? null;
      })
    },
    waIdentity: {
      findUnique: vi.fn(async ({ where }: { where: { id?: string; wid?: string } }) => {
        const identity = where.id
          ? identities.get(where.id)
          : [...identities.values()].find((candidate) => candidate.wid === where.wid);
        return identity ? { ...identity, aliases: [] } : null;
      })
    }
  } as unknown as PrismaClient;
}

function actor(wid: string, identityId: string) {
  return {
    wid,
    aliases: [wid],
    identityAddress: identityAddressResolution(wid, [wid], wid, undefined, identityId),
    fromMe: false
  };
}

function message(senderWid: string, chatId = senderWid, context: 'private' | 'group' = 'private'): NormalizedMessage {
  return {
    id: 'message-1',
    chatId,
    authorWid: senderWid,
    senderWid,
    fromMe: false,
    timestamp: new Date('2026-06-10T00:00:00.000Z'),
    type: 'chat',
    body: '/help',
    hasMedia: false,
    links: [],
    mentions: [],
    context
  };
}
