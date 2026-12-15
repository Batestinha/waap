import { describe, expect, it, vi } from 'vitest';
import { I18nService } from '../src/platform/i18n/i18nService';
import { preserveLocalizedTextTree, resolveLocalizedTextTree } from '../packages/plugin-sdk/src/configuration';
import type { PrismaClient } from '@prisma/client';

describe('community-owned wording', () => {
  it('serves fresh persisted text across replies, help and job translators, without package fallback', async () => {
    const messages = { version: 1, namespace: 'example.events', defaultLocale: 'en', catalogs: {
      en: { 'example.events.reply': 'Hello {name}', 'example.events.help': 'Saved help' },
      'pt-PT': { 'example.events.reply': 'Olá {name}' }
    } };
    const db = { pluginInstance: { findMany: vi.fn(async () => [
      { botProfileId: 'community', pluginId: 'example.events', configJson: { messages } },
      { botProfileId: 'community', pluginId: 'example.polls', configJson: { messages: { templateVersion: 2, invitation: 'Existing plugin template' } } }
    ]) },
      localePreference: { findUnique: vi.fn(async () => null) }
    } as unknown as PrismaClient;
    const i18n = new I18nService({ db, whatsAppAccountId: 'account' });
    i18n.registerDefaultCatalog('en', 'example.events', { 'example.events.reply': 'Bundled', 'example.events.missing': 'Should never leak' });
    const t = await i18n.translatorForScope('community');
    expect(t('example.events.reply', { name: 'Ana' })).toBe('Hello Ana');
    expect(t('example.events.missing')).toBe('example.events.missing');
    const locale = await i18n.resolveScopeLocale('community');
    expect(i18n.translator('pt-PT', locale.languagePackScopes)('example.events.help')).toBe('Saved help');
    i18n.registerDefaultCatalog('en', 'example.events', { 'example.events.reply': 'New package' });
    messages.catalogs.en['example.events.reply'] = 'Edited {name}';
    expect((await i18n.translatorForIdentity('organizer', 'community'))('example.events.reply', { name: 'Ana' })).toBe('Edited Ana');
  });

  it('keeps variants attached to stable array identifiers during structural edits', () => {
    const a = { $text: { en: 'A', 'pt-PT': 'Um' }, defaultLocale: 'en' };
    const b = { $text: { en: 'B', 'pt-PT': 'Dois' }, defaultLocale: 'en' };
    const previous = { profiles: [{ id: 'a', label: a }, { id: 'b', label: b }] };
    const resolved = resolveLocalizedTextTree(previous, 'pt-PT') as { profiles: unknown[] };
    resolved.profiles.reverse();
    expect(preserveLocalizedTextTree(resolved, previous)).toEqual({ profiles: [{ id: 'b', label: b }, { id: 'a', label: a }] });
    const edited = preserveLocalizedTextTree({ label: 'My wording' }, { label: a });
    expect(resolveLocalizedTextTree(edited, 'pt-PT')).toEqual({ label: 'My wording' });
    expect(resolveLocalizedTextTree({ label: a }, 'pt-BR', ['pt-PT', 'en'])).toEqual({ label: 'Um' });
  });
});
