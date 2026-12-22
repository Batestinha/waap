import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { I18nService } from '../src/platform/i18n/i18nService';
import type { TranslationProviderInput } from '../src/platform/i18n/languagePackTranslation';
import { PluginRuntimeLoader } from '../src/platform/pluginRuntime/manager/pluginRuntimeLoader';
import { officialPluginInstallation } from './officialPluginInstallationsFixture';
import { eventsManifest } from '../.cache/official-plugin-tests/community-events/src/manifest';

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
function harness() {
  // The archived plugin supplies the translation schema. Loader policy is tested separately.
  vi.spyOn(PluginRuntimeLoader.prototype, 'loadInstallation').mockResolvedValue({ plugin: { manifest: eventsManifest } } as never);
  vi.stubEnv('DATABASE_URL', 'postgresql://fixture:fixture@127.0.0.1:1/fixture');
  vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:1');
  vi.stubEnv('SECRET_ENCRYPTION_KEY', '0'.repeat(64));
  let stored = { id: 'config-1', botProfileId: 'scope-1', pluginId: 'official.community-events', updatedAt: new Date('2026-10-15'), configJson: eventsManifest.configSchema.parse({}) };
  const provider = { name: 'test', translateBatch: vi.fn(async (input: TranslationProviderInput) => input.entries.map(entry => ({
    namespace: entry.namespace, key: entry.key, translated: entry.source, warnings: []
  }))) };
  const db = {
    pluginInstallation: { findFirst: vi.fn(async () => officialPluginInstallation('official.community-events')) },
    pluginInstance: {
      findMany: vi.fn(async () => [stored]),
      updateMany: vi.fn(async ({ data }: { data: { configJson: typeof stored.configJson } }) => { stored = { ...stored, ...data }; return { count: 1 }; })
    },
    localePreference: { upsert: vi.fn(async () => ({})) },
    $transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run(db))
  };
  const i18n = new I18nService({ db: db as unknown as PrismaClient, whatsAppAccountId: 'account-1', translationProvider: provider });
  i18n.registerCatalog('fr', 'core', { test: 'Texte' });
  return { db, provider, i18n, stored: () => stored };
}
describe('saved text when changing scope language', () => {
  it('stores and validates missing translations with the language preference, then reuses them', async () => {
    const h = harness();
    await h.i18n.setLocalePreference('PROFILE', 'scope-1', 'fr');
    expect(h.db.pluginInstance.findMany).toHaveBeenCalledWith({ where: { botProfile: { whatsAppAccountId: 'account-1' }, botProfileId: 'scope-1' } });
    expect(h.db.$transaction).toHaveBeenCalledTimes(1);
    expect(h.db.pluginInstance.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'config-1', updatedAt: new Date('2026-10-15') } }));
    expect(h.db.localePreference.upsert).toHaveBeenCalledTimes(1);
    const config = h.stored().configJson as { messages: { catalogs: Record<string, Record<string, string>> } };
    expect(config.messages.catalogs.fr!['official.community-events.location.select']).toContain('{displayPlace}');
    h.provider.translateBatch.mockClear();
    await h.i18n.setLocalePreference('PROFILE', 'scope-1', 'fr');
    expect(h.provider.translateBatch).not.toHaveBeenCalled();
    expect(h.db.$transaction).toHaveBeenCalledTimes(1);
  });
  it('does not switch language when translation fails', async () => {
    const h = harness(); const before = structuredClone(h.stored());
    h.provider.translateBatch.mockRejectedValueOnce(new Error('offline'));
    await expect(h.i18n.setLocalePreference('PROFILE', 'scope-1', 'fr')).rejects.toThrow('Nothing was saved');
    expect(h.db.localePreference.upsert).not.toHaveBeenCalled();
    expect(h.db.pluginInstance.updateMany).not.toHaveBeenCalled();
    expect(h.stored()).toEqual(before);
  });
  it('does not switch language or overwrite a source edited during translation', async () => {
    const h = harness();
    h.db.pluginInstance.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(h.i18n.setLocalePreference('PROFILE', 'scope-1', 'fr')).rejects.toThrow('Messages changed while translating');
    expect(h.db.localePreference.upsert).not.toHaveBeenCalled();
  });
});
