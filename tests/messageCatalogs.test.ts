import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { MessageCatalogService, messageCatalogSettingKey, sourceMessageCatalogSettingKey, messageTextDefinitions, seedMessageCatalog, refreshUntouchedMessageCatalog } from '../src/platform/i18n/messageCatalogs';
import { I18nService } from '../src/platform/i18n/i18nService';
import type { TranslationProviderInput } from '../src/platform/i18n/languagePackTranslation';
import { translatePendingConfiguredText } from '../src/platform/i18n/configuredTextTranslation';
import type { ConfiguredMessages } from '../packages/plugin-sdk/src/configuration';
import { CORE_EN_MESSAGES } from '../src/platform/i18n/defaultCatalog';

const seeds = { en: { 'example.plugin.reply': 'Hello {name}', 'example.plugin.other': 'Other reply' },
  'pt-PT': { 'example.plugin.reply': 'Olá {name}', 'example.plugin.other': 'Outra resposta' } };
function harness() {
  type Row = { id: string; whatsAppAccountId: string; key: string; valueJson: unknown; updatedAt: Date };
  const rows: Row[] = [];
  const provider = { name: 'test', translateBatch: vi.fn(async (input: TranslationProviderInput) => input.entries.map(entry => ({
    namespace: entry.namespace, key: entry.key, translated: `[${input.targetLocale}] ${entry.source}`, warnings: []
  }))) };
  const runtimeSetting = {
    findUnique: vi.fn(async ({ where }: { where: { whatsAppAccountId_key: { whatsAppAccountId: string; key: string } } }) =>
      structuredClone(rows.find(row => row.whatsAppAccountId === where.whatsAppAccountId_key.whatsAppAccountId && row.key === where.whatsAppAccountId_key.key) ?? null)),
    findMany: vi.fn(async ({ where }: { where: { whatsAppAccountId: string; OR?: Array<{ key: { startsWith: string } }>; key?: { startsWith: string } } }) =>
      structuredClone(rows.filter(row => row.whatsAppAccountId === where.whatsAppAccountId &&
        (where.OR?.some(item => row.key.startsWith(item.key.startsWith)) ?? row.key.startsWith(where.key!.startsWith))))),
    create: vi.fn(async ({ data }: { data: Omit<Row, 'id' | 'updatedAt'> }) => {
      if (rows.some(row => row.whatsAppAccountId === data.whatsAppAccountId && row.key === data.key)) throw { code: 'P2002' };
      const row = { ...structuredClone(data), id: `row-${rows.length}`, updatedAt: new Date() }; rows.push(row); return row;
    }),
    updateMany: vi.fn(async ({ where, data }: { where: Pick<Row, 'id' | 'whatsAppAccountId' | 'updatedAt'>; data: { valueJson: unknown } }) => {
      const row = rows.find(row => row.id === where.id && row.whatsAppAccountId === where.whatsAppAccountId && row.updatedAt.getTime() === where.updatedAt.getTime());
      if (!row) return { count: 0 };
      row.valueJson = structuredClone(data.valueJson); row.updatedAt = new Date(row.updatedAt.getTime() + 1); return { count: 1 };
    })
  };
  const db = { runtimeSetting, localePreference: { findUnique: vi.fn(async () => null), upsert: vi.fn(async () => ({})) }, pluginInstance: { findMany: vi.fn(async () => []) },
    $transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run(db)) };
  const prisma = db as unknown as PrismaClient;
  const service = new MessageCatalogService(prisma, 'account-a');
  const edit = { namespace: 'example.plugin', seeds, scopeId: 'scope-a', fieldPath: ['catalogs', 'en', 'example.plugin.reply'],
    expectedValue: 'Hello {name}', value: 'Welcome {name}', scopeLocale: 'pt-PT' };
  /** What the console's background queue does once editing pauses. */
  const translate = async (fieldIds: string[], scopeId: string | undefined = 'scope-a') => {
    const copy = { messages: (await service.read(edit.namespace, seeds, scopeId)).messages } as Record<string, unknown>;
    await translatePendingConfiguredText({ config: copy, namespace: edit.namespace, scopeLocale: 'pt-PT', fieldIds, provider: async () => provider });
    return { copy, apply: () => service.applyTranslations({ namespace: edit.namespace, seeds, scopeId, translated: copy.messages as ConfiguredMessages, fieldIds }) };
  };
  return { rows, db, prisma, service, edit, provider, translate };
}

describe('host-owned editable bot messages', () => {
  it('refreshes untouched pre-baseline core wording on the first upgrade', async () => {
    const h = harness();
    const prior = { en: { 'flow.choiceLocked': '{voter} locked choice: {choices}.' } };
    const next = { en: { 'flow.choiceLocked': '{voter} chose {choices}.' } };
    await h.db.runtimeSetting.create({ data: { whatsAppAccountId: 'account-a', key: messageCatalogSettingKey('core'),
      valueJson: { scopeId: null, messages: seedMessageCatalog('core', prior) } } });
    await h.service.initialize('core', next);
    expect((await h.service.read('core', next)).messages.catalogs.en!['core.flow.choiceLocked']).toBe('{voter} chose {choices}.');
    expect(h.rows.some((row) => row.key === sourceMessageCatalogSettingKey('core'))).toBe(true);
  });
  it('keeps an operator edit when no prior source baseline exists', async () => {
    const h = harness();
    const next = { en: { 'flow.choiceLocked': '{voter} chose {choices}.' } };
    const saved = seedMessageCatalog('core', { en: { 'flow.choiceLocked': 'Our choice: {choices}.' } });
    await h.db.runtimeSetting.create({ data: { whatsAppAccountId: 'account-a', key: messageCatalogSettingKey('core'),
      valueJson: { scopeId: null, messages: saved } } });
    await h.service.initialize('core', next);
    expect((await h.service.read('core', next)).messages.catalogs.en!['core.flow.choiceLocked']).toBe('Our choice: {choices}.');
  });
  it('refreshes source wording while keeping operator-edited text', () => {
    const saved = seedMessageCatalog('example.plugin', seeds);
    saved.catalogs.en!['example.plugin.reply'] = 'Our {name}';
    const next = { en: { 'example.plugin.reply': 'Hello again {name}', 'example.plugin.other': 'New reply' },
      'pt-PT': { 'example.plugin.reply': 'Olá outra vez {name}', 'example.plugin.other': 'Nova resposta' } };
    const refreshed = refreshUntouchedMessageCatalog('example.plugin', seeds, next, saved);
    expect(refreshed.catalogs.en!['example.plugin.reply']).toBe('Our {name}');
    expect(refreshed.catalogs.en!['example.plugin.other']).toBe('New reply');
    expect(refreshed.catalogs['pt-PT']!['example.plugin.other']).toBe('Nova resposta');
  });

  it('persists a source baseline and only updates untouched stored wording', async () => {
    const h = harness();
    await h.service.initialize('example.plugin', seeds);
    const before = h.rows.map((row) => row.updatedAt.getTime());
    await h.service.initialize('example.plugin', seeds);
    expect(h.rows.map((row) => row.updatedAt.getTime())).toEqual(before);
    const next = { en: { 'example.plugin.reply': 'Hello again {name}', 'example.plugin.other': 'New reply' },
      'pt-PT': { 'example.plugin.reply': 'Olá outra vez {name}', 'example.plugin.other': 'Nova resposta' } };
    await h.service.initialize('example.plugin', next);
    expect((await h.service.read('example.plugin', next)).messages.catalogs.en!['example.plugin.other']).toBe('New reply');
    const saved = h.rows.find((row) => row.key === messageCatalogSettingKey('example.plugin'))!;
    (saved.valueJson as { messages: { catalogs: Record<string, Record<string, string>> } }).messages.catalogs.en!['example.plugin.reply'] = 'Our {name}';
    await h.service.initialize('example.plugin', { ...next, en: { ...next.en, 'example.plugin.reply': 'Hello once more {name}' } });
    expect((await h.service.read('example.plugin', next)).messages.catalogs.en!['example.plugin.reply']).toBe('Our {name}');
  });
  it('seeds every source key and exposes only the variables that the message receives', () => {
    const definitions = messageTextDefinitions('core', CORE_EN_MESSAGES);
    expect(definitions).toHaveLength(Object.keys(CORE_EN_MESSAGES).length);
    expect(new Set(definitions.map(item => item.key)).size).toBe(definitions.length);
    expect(definitions.find(item => item.key === 'core.flow.keepChoice')?.variables).toEqual(['current']);
    const saved = seedMessageCatalog('example.plugin', seeds);
    saved.catalogs.en!['example.plugin.reply'] = 'Our {name}';
    const merged = seedMessageCatalog('example.plugin', { en: { 'example.plugin.reply': 'New default', 'example.plugin.new': 'New message' } }, saved);
    expect(merged.catalogs.en!['example.plugin.reply']).toBe('Our {name}');
    expect(merged.catalogs.en!['example.plugin.new']).toBe('New message');
    expect(merged.catalogs['pt-PT']).toEqual({ ...seeds['pt-PT'], 'example.plugin.new': 'New message' });
  });

  it('materializes current wording once, keeps scope translations and preserves edits on restart', async () => {
    const h = harness();
    const i18n = new I18nService({ db: h.prisma, whatsAppAccountId: 'account-a' });
    i18n.registerDefaultCatalog('en', h.edit.namespace, seeds.en);
    i18n.registerCatalog('pt-PT', h.edit.namespace, seeds['pt-PT']);
    i18n.registerScopedCatalog({ kind: 'SCOPE', subjectId: 'scope-a' }, 'pt-PT', h.edit.namespace, { 'example.plugin.reply': 'A nossa resposta {name}' });
    const manifests = [{ messageNamespace: h.edit.namespace }, { messageNamespace: 'events', configuration: { configuredMessages: true, permissionDeclarations: [] } }];
    await i18n.initializeMessageCatalogs(manifests);
    expect(h.provider.translateBatch).not.toHaveBeenCalled();
    expect(h.rows.map(row => row.key).sort()).toEqual([
      messageCatalogSettingKey('core'), messageCatalogSettingKey(h.edit.namespace), messageCatalogSettingKey(h.edit.namespace, 'scope-a'),
      sourceMessageCatalogSettingKey('core'), sourceMessageCatalogSettingKey(h.edit.namespace), sourceMessageCatalogSettingKey(h.edit.namespace, 'scope-a')
    ].sort());
    expect((await h.service.read(h.edit.namespace, seeds, 'scope-a')).messages.catalogs['pt-PT']!['example.plugin.reply']).toBe('A nossa resposta {name}');
    const revisions = h.rows.map(row => row.updatedAt.getTime());
    await i18n.initializeMessageCatalogs(manifests);
    expect(h.rows.map(row => row.updatedAt.getTime())).toEqual(revisions);
    await h.service.save(h.edit);
    await i18n.initializeMessageCatalogs(manifests);
    expect((await h.service.read(h.edit.namespace, seeds, 'scope-a')).messages.catalogs.en!['example.plugin.reply']).toBe('Welcome {name}');
    const core = (await h.service.read('core', {})).messages;
    expect(Object.keys(core.catalogs.en!)).toHaveLength(Object.keys(CORE_EN_MESSAGES).length);
    expect(Object.values(core.catalogs).every(catalog => Object.keys(catalog).length === Object.keys(CORE_EN_MESSAGES).length)).toBe(true);
  });

  it('stores the edited source at once, queues only its translation, and leaves plugin configuration alone', async () => {
    const h = harness();
    await h.service.read(h.edit.namespace, seeds, 'scope-a');
    expect(h.db.runtimeSetting.create).not.toHaveBeenCalled();
    const { messages: saved, pending } = await h.service.save(h.edit);
    // 12-09: the save never waits for the AI; the other language keeps its last wording until the queue runs.
    expect(h.provider.translateBatch).not.toHaveBeenCalled();
    expect(pending).toEqual(['example.plugin.reply']);
    expect(saved.catalogs.en!['example.plugin.reply']).toBe('Welcome {name}');
    expect(saved.catalogs['pt-PT']!['example.plugin.reply']).toBe('Olá {name}');
    expect(h.rows[0]!.key).toBe(messageCatalogSettingKey('example.plugin', 'scope-a'));
    const translation = await h.translate(pending);
    expect(h.provider.translateBatch).toHaveBeenCalledTimes(1);
    expect(h.provider.translateBatch.mock.calls[0]![0].entries).toHaveLength(1);
    expect(await translation.apply()).toEqual(['example.plugin.reply']);
    const stored = (await h.service.read(h.edit.namespace, seeds, 'scope-a')).messages;
    expect(stored.catalogs['pt-PT']!['example.plugin.reply']).toBe('[pt-PT] Welcome {name}');
    expect(stored.catalogs['pt-PT']!['example.plugin.other']).toBe('Outra resposta');
    expect(h.db.pluginInstance.findMany).not.toHaveBeenCalled();
  });

  it('resolves the bot default language without inventing an empty community scope', async () => {
    const h = harness();
    await h.service.initialize(h.edit.namespace, seeds);
    await h.service.save({ ...h.edit, scopeId: undefined });
    const i18n = new I18nService({ db: h.prisma, whatsAppAccountId: 'account-a' });
    const locale = await i18n.resolveGlobalLocale();
    expect(locale.languagePackScopes).toEqual([{ kind: 'GLOBAL', subjectId: 'global' }]);
    expect(i18n.translator(locale.locale, locale.languagePackScopes)('example.plugin.reply', { name: 'Sam' })).toBe('Welcome Sam');
  });

  it('rejects arbitrary keys, locales and variables, and a failed translation changes nothing', async () => {
    const h = harness();
    for (const change of [
      { fieldPath: ['catalogs', 'pt-PT', 'example.plugin.reply'] },
      { fieldPath: ['catalogs', 'en', 'core.cancel.cancelled'] },
      { fieldPath: ['catalogs', 'en', '__proto__'] },
      { value: 'Hi {secret}' }, { value: '{{if name}}Hi{{/if}}' }
    ]) await expect(h.service.save({ ...h.edit, ...change })).rejects.toThrow();
    expect(h.rows).toEqual([]);
    const { pending } = await h.service.save(h.edit);
    const before = structuredClone(h.rows);
    h.provider.translateBatch.mockRejectedValueOnce(new Error('offline'));
    await expect(h.translate(pending)).rejects.toThrow('Automatic translation to pt-PT failed');
    expect(h.rows).toEqual(before);
  });

  it('rejects stale editors, and a translation never replaces a newer edit', async () => {
    const h = harness();
    const { pending } = await h.service.save(h.edit);
    await expect(h.service.save(h.edit)).rejects.toThrow('edited elsewhere');
    const translation = await h.translate(pending);
    // The operator kept typing while the AI worked: that translation is of the old wording.
    await h.service.save({ ...h.edit, expectedValue: 'Welcome {name}', value: 'Again {name}' });
    expect(await translation.apply()).toEqual([]);
    const stored = (await h.service.read(h.edit.namespace, seeds, 'scope-a')).messages;
    expect(stored.catalogs.en!['example.plugin.reply']).toBe('Again {name}');
    expect(stored.catalogs['pt-PT']!['example.plugin.reply']).toBe('Olá {name}');
    h.rows[0]!.updatedAt = new Date(0);
    const later = await h.translate(pending);
    const row = h.rows[0]!; const original = h.db.runtimeSetting.updateMany.getMockImplementation()!;
    h.db.runtimeSetting.updateMany.mockImplementationOnce(async input => { row.updatedAt = new Date(row.updatedAt.getTime() + 5); return original(input); });
    await expect(later.apply()).rejects.toThrow('Messages changed while translating');
  });

  it('isolates accounts and scopes, inherits bot defaults and refreshes live translators after edits', async () => {
    const h = harness();
    await h.service.save({ ...h.edit, scopeId: undefined, value: 'Bot {name}' });
    expect((await h.service.read(h.edit.namespace, seeds, 'scope-a')).messages.catalogs.en!['example.plugin.reply']).toBe('Bot {name}');
    await h.service.save({ ...h.edit, expectedValue: 'Bot {name}', value: 'Community {name}' });
    const i18n = new I18nService({ db: h.prisma, whatsAppAccountId: 'account-a' });
    i18n.registerDefaultCatalog('en', h.edit.namespace, { ...seeds.en, 'example.plugin.new': 'New package key' });
    expect((await i18n.translatorForScope('scope-a'))('example.plugin.reply', { name: 'Ana' })).toBe('Community Ana');
    expect((await i18n.translatorForScope('scope-b'))('example.plugin.reply', { name: 'Ana' })).toBe('Bot Ana');
    expect((await i18n.translatorForScope('scope-a'))('example.plugin.new')).toBe('New package key');
    await h.service.save({ ...h.edit, expectedValue: 'Community {name}', value: 'Edited {name}' });
    expect((await i18n.translatorForIdentity('person', 'scope-a'))('example.plugin.reply', { name: 'Ana' })).toBe('Edited Ana');
    const other = new I18nService({ db: h.prisma, whatsAppAccountId: 'account-b' });
    other.registerDefaultCatalog('en', h.edit.namespace, seeds.en);
    expect((await other.translatorForScope('scope-a'))('example.plugin.reply', { name: 'Ana' })).toBe('Hello Ana');
  });

  it('prepares a newly selected language and commits it with the saved catalogs', async () => {
    const h = harness(); await h.service.save(h.edit);
    const i18n = new I18nService({ db: h.prisma, whatsAppAccountId: 'account-a', translationProvider: h.provider });
    i18n.registerCatalog('fr', 'core', { test: 'Texte' });
    await i18n.setLocalePreference('SCOPE', 'scope-a', 'fr');
    expect(h.db.$transaction).toHaveBeenCalledTimes(1);
    expect(h.db.localePreference.upsert).toHaveBeenCalledTimes(1);
    expect((await h.service.read(h.edit.namespace, seeds, 'scope-a')).messages.catalogs.fr!['example.plugin.reply']).toBe('[fr] Welcome {name}');
  });
});
