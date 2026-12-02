import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { readLanguagePackDirectory } from '../src/platform/i18n/languagePackLoader';
import { scheduleLanguageRevisions, prepareLanguageRevision, rollbackLanguageRevision } from '../src/platform/i18n/languagePackRevisions';
import type { TranslationProvider } from '../src/platform/i18n/languagePackTranslation';
import type { BotJobQueue } from '../src/platform/jobs/queue';
import type { AppConfig } from '../src/platform/config/runtimeConfig';

const url = process.env.LANGUAGE_PACK_TEST_DATABASE_URL;
describe.skipIf(!url)('durable pack revisions on PostgreSQL', () => {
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
        scopeKind: 'SCOPE', scopeId: 'room-' + suffix, source: directory, packId: manifest.packId, locale: manifest.locale,
        version: manifest.version, displayName: manifest.displayName, manifestJson: manifest, catalogsJson: catalogs, sourceCatalogsJson: catalogs } });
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
});
