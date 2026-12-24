import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { compactConfiguredMessages, seedConfiguredPackMessages } from '../src/platform/i18n/messageCatalogs';
import { readLanguagePackDirectory } from '../src/platform/i18n/languagePackLoader';
import { activateShippedTranslations, scheduleLanguageRevisions, prepareLanguageRevision, rollbackLanguageRevision } from '../src/platform/i18n/languagePackRevisions';
import type { TranslationProvider } from '../src/platform/i18n/languagePackTranslation';
import type { BotJobQueue } from '../src/platform/jobs/queue';
import type { AppConfig } from '../src/platform/config/runtimeConfig';

const url = process.env.LANGUAGE_PACK_TEST_DATABASE_URL;
describe.skipIf(!url)('durable pack revisions on PostgreSQL', () => {
  it('seeds configured plugin text in ancestry order and preserves saved community wording', async () => {
    const db = new PrismaClient({ datasourceUrl: url! });
    const suffix = randomUUID(), account = 'seed-' + suffix, foreign = 'foreign-' + suffix;
    const parent = 'parent-' + suffix, child = 'child-' + suffix;
    const plugin = { configuration: { configuredMessages: true }, messageNamespace: 'fixture.seed',
      defaultMessages: { 'fixture.seed.first': 'First', 'fixture.seed.second': 'Second' } };
    try {
      await db.whatsAppAccount.createMany({ data: [{ id: account }, { id: foreign }] });
      await db.botProfile.create({ data: { id: parent, name: 'Parent', kind: 'GROUP_BUNDLE', whatsAppAccountId: account } });
      await db.botProfile.create({ data: { id: child, name: 'Child', kind: 'SINGLE_GROUP', whatsAppAccountId: account, parentProfileId: parent } });
      for (const [owner, subjectId, value] of [[account,'global','global'],[account,parent,'parent'],[account,child,'child'],[foreign,'global','foreign']] as const) {
        await db.languagePackInstallation.create({ data: { whatsAppAccountId: owner, scopeKind: subjectId === 'global' ? 'GLOBAL' : 'PROFILE', subjectId,
          packId: 'fixture', version: '1', locale: 'pt-PT', displayName: 'Português', manifestJson: {},
          catalogsJson: { 'fixture.seed': { 'fixture.seed.first': value, ...(subjectId === parent && { 'fixture.seed.second': 'inherited' }) } } } });
      }
      const defaults = await seedConfiguredPackMessages(db, account, child, plugin, {});
      expect(defaults.messages).toMatchObject({ catalogs: { 'pt-PT': { 'fixture.seed.first': 'child', 'fixture.seed.second': 'inherited' } } });
      const saved = { version: 1, namespace: 'fixture.seed', defaultLocale: 'en', catalogs: { en: plugin.defaultMessages, 'pt-PT': { 'fixture.seed.first': 'custom' } } };
      expect((await seedConfiguredPackMessages(db, account, child, plugin, { messages: saved })).messages)
        .toMatchObject({ catalogs: { 'pt-PT': { 'fixture.seed.first': 'custom', 'fixture.seed.second': 'inherited' } } });
      const edited = structuredClone(defaults.messages) as typeof saved;
      edited.catalogs['pt-PT']['fixture.seed.first'] = 'personal wording';
      const stored = compactConfiguredMessages({ messages: edited }, defaults.messages, undefined);
      await db.languagePackInstallation.updateMany({ where: { whatsAppAccountId: account, subjectId: parent },
        data: { catalogsJson: { 'fixture.seed': { 'fixture.seed.second': 'new pack wording' } } } });
      expect((await seedConfiguredPackMessages(db, account, child, plugin, stored)).messages)
        .toMatchObject({ catalogs: { 'pt-PT': { 'fixture.seed.first': 'personal wording', 'fixture.seed.second': 'new pack wording' } } });
    } finally {
      await db.whatsAppAccount.deleteMany({ where: { id: { in: [account,foreign] } } });
      await db.$disconnect();
    }
  });

  it('deduplicates work, retains the active revision on failure and rolls back without losing an edit', async () => {
    const db = new PrismaClient({ datasourceUrl: url! });
    const suffix = randomUUID();
    const accountId = 'translation-test-' + suffix, pluginId = 'fixture.translation-' + suffix;
    const queue = { add: vi.fn(async () => {}) } as unknown as BotJobQueue;
    const config = { WHATSAPP_ACCOUNT_ID: accountId } as AppConfig;
    const directory = path.resolve('language-packs/pt-PT');
    const { manifest, catalogs } = await readLanguagePackDirectory(directory);
    const key = pluginId + '.first', other = pluginId + '.second';
    try {
      await db.whatsAppAccount.create({ data: { id: accountId } });
      const pack = await db.languagePackInstallation.create({ data: { whatsAppAccountId: accountId,
        scopeKind: 'PROFILE', subjectId: 'room-' + suffix, source: directory, packId: manifest.packId, locale: manifest.locale,
        version: manifest.version, displayName: manifest.displayName, manifestJson: { ...manifest }, catalogsJson: catalogs, sourceCatalogsJson: catalogs } });
      await scheduleLanguageRevisions(db, accountId, queue);
      const baseline = await db.languagePackInstallation.findUniqueOrThrow({ where: { id: pack.id } });
      expect(baseline.activeRevisionId).toBeTruthy();
      await db.pluginInstallation.create({ data: { id: suffix, pluginId, version: '1.0', sourceKind: 'DIRECTORY', trustLevel: 'LOCAL_DEV',
        manifestJson: { messageNamespace: pluginId, defaultMessages: { [key]: 'First', [other]: 'Second' } },
        packageManifestJson: {}, compatibilityJson: {}, dependencyJson: {} } });
      await Promise.all([scheduleLanguageRevisions(db, accountId, queue), scheduleLanguageRevisions(db, accountId, queue)]);
      const pending = await db.languagePackRevision.findMany({ where: { installationId: pack.id, state: 'pending' } });
      expect(pending).toHaveLength(1);
      const id = pending[0]!.id;
      expect(pending[0]!.changedKeysJson).toHaveLength(2);
      const failed: TranslationProvider = { name: 'fixture', translateBatch: async () => { throw new Error('test outage'); } };
      await expect(prepareLanguageRevision(db, config, id, failed)).rejects.toThrow('test outage');
      expect((await db.languagePackInstallation.findUniqueOrThrow({ where: { id: pack.id } })).activeRevisionId).toBe(baseline.activeRevisionId);
      const accepted: TranslationProvider = { name: 'fixture', translateBatch: async ({ entries }) => entries.map(entry => ({
        namespace: entry.namespace, key: entry.key, translated: entry.key === key ? 'Primeiro' : 'Segundo', provider: 'fixture', model: 'reviewed'
      })) };
      await prepareLanguageRevision(db, { WHATSAPP_ACCOUNT_ID: 'another-account' } as AppConfig, id, accepted);
      expect((await db.languagePackRevision.findUniqueOrThrow({ where: { id } })).state).toBe('failed');
      await prepareLanguageRevision(db, config, id, accepted);
      const active = await db.languagePackInstallation.findUniqueOrThrow({ where: { id: pack.id } });
      expect(active.activeRevisionId).toBe(id);
      expect(active.catalogsJson).toMatchObject({ [pluginId]: { [key]: 'Primeiro', [other]: 'Segundo' } });
      await db.languagePackInstallation.update({ where: { id: pack.id }, data: { catalogsJson: {
        ...catalogs, [pluginId]: { [key]: 'Local wording', [other]: 'Segundo' }
      } } });
      await rollbackLanguageRevision(db, accountId, id);
      const restored = await db.languagePackInstallation.findUniqueOrThrow({ where: { id: pack.id } });
      expect(restored.activeRevisionId).toBe(baseline.activeRevisionId);
      expect((restored.catalogsJson as Record<string, unknown>)[pluginId]).toEqual({ [key]: 'Local wording' });
      await scheduleLanguageRevisions(db, accountId, queue);
      expect(await db.languagePackRevision.count({ where: { installationId: pack.id, state: 'pending' } })).toBe(0);
    } finally {
      await db.pluginInstallation.deleteMany({ where: { id: suffix } });
      await db.languagePackInstallation.deleteMany({ where: { whatsAppAccountId: accountId } });
      await db.whatsAppAccount.deleteMany({ where: { id: accountId } });
      await db.$disconnect();
    }
  });

  it('uses the text a plugin ships, without machine translation', async () => {
    await shippedFixture(async ({ db, accountId, config, key, ship, pack }) => {
      const queue = { add: vi.fn(async () => {}) } as unknown as BotJobQueue;
      const unused: TranslationProvider = { name: 'unused', translateBatch: vi.fn(async () => { throw new Error('No model should be asked'); }) };
      await ship('1.0.0', { [key('hint')]: 'Type a name' }, { [key('hint')]: 'Escreve um nome' });
      await scheduleLanguageRevisions(db, accountId, queue);
      const { id } = await db.languagePackRevision.findFirstOrThrow({ where: { installation: { whatsAppAccountId: accountId }, state: 'pending' } });
      expect(await prepareLanguageRevision(db, config, id, unused)).toBe('active');
      expect((await pack())[key('hint')]).toBe('Escreve um nome');
      expect(unused.translateBatch).not.toHaveBeenCalled();
    });
  });

  it('activates shipped text before a replacement worker serves, and leaves the rest to the job', async () => {
    await shippedFixture(async ({ db, accountId, config, key, ship, pack, edit }) => {
      const errors: unknown[] = [];
      const activate = () => activateShippedTranslations(db, config, error => errors.push(error));
      await ship('1.0.0', { [key('hint')]: 'Type a name' }, { [key('hint')]: 'Escreve um nome' });
      await activate();
      expect((await pack())[key('hint')]).toBe('Escreve um nome');
      // A community's own wording survives an update that changes the plugin's text.
      await edit({ [key('hint')]: 'O nosso texto' });
      await ship('1.1.0', { [key('hint')]: 'Type part of a name' }, { [key('hint')]: 'Escreve parte do nome' });
      await activate();
      expect((await pack())[key('hint')]).toBe('O nosso texto');
      // One untranslated message: nothing changes here and the queued job still finds pending work.
      await ship('1.2.0', { [key('hint')]: 'Type part of a name', [key('more')]: 'More' }, { [key('hint')]: 'Escreve parte do nome' });
      await activate();
      expect((await pack())[key('more')]).toBeUndefined();
      const add = vi.fn(async () => {});
      await scheduleLanguageRevisions(db, accountId, { add } as unknown as BotJobQueue);
      expect(add).toHaveBeenCalledOnce();
      const { id } = await db.languagePackRevision.findFirstOrThrow({ where: { installation: { whatsAppAccountId: accountId }, state: 'pending' } });
      const translateBatch = vi.fn(async ({ entries }: Parameters<TranslationProvider['translateBatch']>[0]) =>
        entries.map(entry => ({ namespace: entry.namespace, key: entry.key, translated: 'Mais', provider: 'fixture' })));
      await prepareLanguageRevision(db, config, id, { name: 'fixture', translateBatch });
      expect(translateBatch.mock.calls.flatMap(([input]) => input.entries.map(entry => entry.key))).toEqual([key('more')]);
      expect(await pack()).toMatchObject({ [key('hint')]: 'O nosso texto', [key('more')]: 'Mais' });
      expect(errors).toEqual([]);
      // A broken package is reported, never thrown at the worker, and stays pending.
      await ship('1.3.0', { [key('hint')]: 'New' }, { 'core.foreign': 'Não' });
      await activate();
      expect(errors).toHaveLength(1);
      expect(await db.languagePackRevision.count({ where: { installation: { whatsAppAccountId: accountId }, state: 'pending' } })).toBe(1);
    });
  });
});

/** An account with the Portuguese pack and one plugin whose package can be updated in place. */
async function shippedFixture(run: (input: {
  db: PrismaClient; accountId: string; config: AppConfig; key(name: string): string;
  ship(version: string, en: Record<string, string>, pt: Record<string, string>): Promise<void>;
  pack(): Promise<Record<string, string>>; edit(values: Record<string, string>): Promise<void>;
}) => Promise<void>) {
  const db = new PrismaClient({ datasourceUrl: url! });
  const suffix = randomUUID(), accountId = 'shipped-test-' + suffix, pluginId = 'fixture.shipped-' + suffix;
  const root = await mkdtemp(path.join(tmpdir(), 'waap-shipped-'));
  const directory = path.resolve('language-packs/pt-PT');
  const { manifest, catalogs } = await readLanguagePackDirectory(directory);
  try {
    await db.whatsAppAccount.create({ data: { id: accountId } });
    const { id } = await db.languagePackInstallation.create({ data: { whatsAppAccountId: accountId, scopeKind: 'PROFILE', subjectId: 'room-' + suffix,
      source: directory, packId: manifest.packId, locale: manifest.locale, version: manifest.version, displayName: manifest.displayName,
      manifestJson: { ...manifest }, catalogsJson: catalogs, sourceCatalogsJson: catalogs } });
    await scheduleLanguageRevisions(db, accountId, { add: async () => {} } as unknown as BotJobQueue);
    const read = async () => (await db.languagePackInstallation.findUniqueOrThrow({ where: { id } })).catalogsJson as Record<string, Record<string, string>>;
    await run({ db, accountId, config: { WHATSAPP_ACCOUNT_ID: accountId } as AppConfig, key: name => `${pluginId}.${name}`,
      pack: async () => (await read())[pluginId] ?? {},
      edit: async values => {
        const current = await read();
        await db.languagePackInstallation.update({ where: { id }, data: { catalogsJson: { ...current, [pluginId]: { ...current[pluginId], ...values } } } });
      },
      ship: async (version, en, pt) => {
        await mkdir(path.join(root, 'locales/pt-PT'), { recursive: true });
        await writeFile(path.join(root, `locales/pt-PT/${pluginId}.json`), JSON.stringify(pt));
        const row = { version, installedPath: root, manifestJson: { messageNamespace: pluginId, defaultMessages: en },
          packageManifestJson: { schemaVersion: 1, pluginId, version, kind: 'managed_group', name: 'Fixture', description: 'Ships its own Portuguese',
            coreApiRange: '^0.4.0', sdkVersion: '0.4.0', entrypoint: 'dist/index.cjs', messageNamespace: pluginId,
            descriptionKey: `${pluginId}.description`, commands: ['/fixture'], cancellation: { workflows: [] } } };
        await db.pluginInstallation.upsert({ where: { id: suffix }, update: row, create: { id: suffix, pluginId, sourceKind: 'DIRECTORY',
          trustLevel: 'LOCAL_DEV', compatibilityJson: {}, dependencyJson: {}, ...row } });
      } });
  } finally {
    await db.pluginInstallation.deleteMany({ where: { id: suffix } });
    await db.languagePackInstallation.deleteMany({ where: { whatsAppAccountId: accountId } });
    await db.whatsAppAccount.deleteMany({ where: { id: accountId } });
    await db.$disconnect();
    await rm(root, { recursive: true, force: true });
  }
}
