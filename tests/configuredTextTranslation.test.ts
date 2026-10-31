import { describe, expect, it, vi } from 'vitest';
import { translateChangedConfiguredText, translateConfiguredText, translateMissingConfiguredLocale } from '../src/platform/i18n/configuredTextTranslation';
import type { TranslationProvider, TranslationProviderInput } from '../src/platform/i18n/languagePackTranslation';

const namespace = 'example.events';
const key = `${namespace}.location`;
function fixture() {
  return { messages: { version: 1, namespace, defaultLocale: 'en', catalogs: {
    en: { [key]: 'Choose {place}\nReply /cancel.' }, 'pt-PT': { [key]: 'Texto anterior {place}\nResponde /cancel.' }
  } }, profiles: [{ id: 'one', prompt: { defaultLocale: 'en', $text: { en: 'Choose {place}', 'pt-PT': 'Escolhe {place}' } } }] };
}
function translator(transform: (source: string, locale: string) => string = (source, locale) => `${locale}: ${source}`) {
  const translateBatch = vi.fn(async (input: TranslationProviderInput) => input.entries.map(entry => ({ namespace: entry.namespace, key: entry.key, translated: transform(entry.source, input.targetLocale), warnings: [] as string[] })));
  const provider: TranslationProvider = { name: 'fixture', translateBatch };
  return { translateBatch, provider: vi.fn(async () => provider) };
}

describe('automatic configured text translation', () => {
  it('updates the scope locale and stored variants from the only editable source', async () => {
    const config = fixture(); const t = translator();
    await translateConfiguredText({ config, namespace, fieldPath: ['messages', 'catalogs', 'en', key], scopeLocale: 'fr', provider: t.provider });
    expect(config.messages.catalogs['pt-PT'][key]).toBe('pt-PT: Choose {place}\nReply /cancel.');
    expect((config.messages.catalogs as Record<string, Record<string, string>>).fr![key]).toBe('fr: Choose {place}\nReply /cancel.');
    expect(config.messages.catalogs.en[key]).toBe('Choose {place}\nReply /cancel.');
    await expect(translateConfiguredText({ config, namespace, fieldPath: ['messages', 'catalogs', 'pt-PT', key], scopeLocale: 'pt-PT', provider: t.provider })).rejects.toThrow('Edit the source');
  });
  it('keeps complex conditions, mentions, repeated tokens, commands and URLs intact', async () => {
    const config = fixture();
    const source = '{{#if {"token":"place","op":"eq","value":"cliff }} \\\"x\\\""}}}Hello {place} {place} {{mention {"kind":"person","id":"id1","label":"Ana"}}} https://example.test/a?q=x /cancel{{else}}Later{{/if}}';
    config.profiles[0]!.prompt.$text.en = source;
    const t = translator(source => source.replace('Hello', 'Olá').replace('Later', 'Depois'));
    await translateConfiguredText({ config, namespace, fieldPath: ['profiles', 0, 'prompt', '$text', 'en'], scopeLocale: 'pt-PT', provider: t.provider });
    expect(config.profiles[0]!.prompt.$text['pt-PT']).toBe(source.replace('Hello', 'Olá').replace('Later', 'Depois'));
    expect(t.translateBatch.mock.calls[0]![0].entries[0]!.source).not.toContain('id1');
  });
  it.each(['missing-token', 'duplicate-token', 'newline', 'warning', 'missing-result', 'reordered-directives', 'provider-error'])('fails atomically for %s', async failure => {
    const config = fixture(); const before = structuredClone(config);
    config.profiles[0]!.prompt.$text.en = '{{#if ready}}Choose {place}{{else}}Wait{{/if}}';
    const t = translator();
    t.translateBatch.mockImplementation(async input => {
      if (input.targetLocale === 'pt-PT') return input.entries.map(entry => ({ namespace, key: entry.key, translated: entry.source, warnings: [] }));
      if (failure === 'provider-error') throw new Error('Provider secret details must not leak');
      if (failure === 'missing-result') return [];
      return input.entries.map(entry => {
        let text = entry.source;
        const tokens = text.match(/\{WABP_KEEP_[^}]+\}/gu)!;
        if (failure === 'missing-token') text = text.replace(tokens[0]!, '');
        if (failure === 'duplicate-token') text += tokens[0];
        if (failure === 'newline') text += '\n';
        if (failure === 'reordered-directives') text = text.replace(tokens[0]!, 'SWAP').replace(tokens.at(-1)!, tokens[0]!).replace('SWAP', tokens.at(-1)!);
        return { namespace, key: entry.key, translated: text, warnings: failure === 'warning' ? ['Cannot translate safely'] : [] };
      });
    });
    await expect(translateConfiguredText({ config, namespace, fieldPath: ['profiles', 0, 'prompt', '$text', 'en'], scopeLocale: 'fr', provider: t.provider })).rejects.toThrow('Nothing was saved');
    expect(config.profiles[0]!.prompt.$text['pt-PT']).toBe(before.profiles[0]!.prompt.$text['pt-PT']);
    expect(config.profiles[0]!.prompt.$text).not.toHaveProperty('fr');
  });
  it('copies empty and token-only wording without calling a provider', async () => {
    const config = fixture(); const t = translator();
    for (const source of ['', '{place}', '{{mention {"kind":"all"}}}']) {
      config.profiles[0]!.prompt.$text.en = source;
      await translateConfiguredText({ config, namespace, fieldPath: ['profiles', 0, 'prompt', '$text', 'en'], scopeLocale: 'pt-PT', provider: t.provider });
      expect(config.profiles[0]!.prompt.$text['pt-PT']).toBe(source);
    }
    expect(t.provider).not.toHaveBeenCalled();
  });
  it('translates new scope languages in batches and reuses the saved copies', async () => {
    const config = fixture(); const t = translator();
    expect(await translateMissingConfiguredLocale({ config, namespace, locale: 'fr', provider: t.provider })).toBe(true);
    expect(t.translateBatch).toHaveBeenCalledTimes(1);
    expect(t.translateBatch.mock.calls[0]![0].entries).toHaveLength(2);
    expect(await translateMissingConfiguredLocale({ config, namespace, locale: 'fr', provider: t.provider })).toBe(false);
    expect(t.translateBatch).toHaveBeenCalledTimes(1);
  });
  it('does not translate reordered profiles or accept manually overwritten generated text', async () => {
    const previous = fixture(); previous.profiles.push({ id: 'two', prompt: { defaultLocale: 'en', $text: { en: 'Second', 'pt-PT': 'Segundo' } } });
    const config = structuredClone(previous); config.profiles.reverse(); config.profiles[0]!.prompt.$text['pt-PT'] = 'Stale legacy builder';
    const t = translator();
    expect(await translateChangedConfiguredText({ config, previous, namespace, scopeLocale: 'pt-PT', provider: t.provider })).toBe(false);
    expect(config.profiles[0]!.prompt.$text['pt-PT']).toBe('Segundo');
    expect(t.provider).not.toHaveBeenCalled();
    config.profiles[1]!.prompt.$text.en = 'New source';
    expect(await translateChangedConfiguredText({ config, previous, namespace, scopeLocale: 'pt-PT', provider: t.provider })).toBe(true);
    expect(t.translateBatch.mock.calls[0]![0].entries).toHaveLength(1);
    expect(config.profiles[1]!.prompt.$text['pt-PT']).toBe('pt-PT: New source');
  });
});
