import { describe, expect, it, vi } from 'vitest';
import { OpenAiTranslationProvider } from '../src/platform/i18n/openAiTranslationProvider';
import { buildTranslationEntry } from '../src/platform/i18n/languagePackTranslation';

describe('translation provider language register', () => {
  it.each(['pt', 'pt-PT', 'pt-BR'])('requests informal tu address for %s without changing protected source text', async targetLocale => {
    const entry = buildTranslationEntry({ namespace: 'example.events', key: 'location',
      source: 'You can choose {place}.\nReply /cancel to cancel.' });
    const translated = 'Podes escolher {place}.\nResponde /cancel para cancelar.';
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      output_text: JSON.stringify({ translations: [{ namespace: entry.namespace, key: entry.key, translated, warnings: [] }] })
    }), { status: 200 }));
    const provider = new OpenAiTranslationProvider({ apiKey: 'fixture-key', fetchFn });
    const results = await provider.translateBatch({ sourceLocale: 'en', targetLocale, entries: [entry] });
    const request = JSON.parse(String(fetchFn.mock.calls[0]![1]!.body));
    const instructions = request.input.find((message: { role: string }) => message.role === 'developer').content;
    expect(instructions).toContain('informal tu');
    expect(instructions).toContain('second-person singular verb forms');
    expect(instructions).toContain('Do not address the recipient as você');
    expect(instructions).toContain('third-person references to other people or things');
    expect(instructions).toContain('pt-PT uses European Portuguese');
    const payload = JSON.parse(request.input.find((message: { role: string }) => message.role === 'user').content);
    expect(payload.targetLocale).toBe(targetLocale);
    expect(payload.entries[0].source).toBe(entry.source);
    expect(payload.entries[0].placeholders).toEqual(['{place}']);
    expect(results[0]!.translated).toBe(translated);
  });

  it('does not impose Portuguese address forms on other languages', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ output_text: '{"translations":[]}' }), { status: 200 }));
    const provider = new OpenAiTranslationProvider({ apiKey: 'fixture-key', fetchFn });
    await provider.translateBatch({ sourceLocale: 'en', targetLocale: 'de', entries: [
      buildTranslationEntry({ namespace: 'example.events', key: 'location', source: 'Choose a place.' })
    ] });
    const request = JSON.parse(String(fetchFn.mock.calls[0]![1]!.body));
    expect(request.input.find((message: { role: string }) => message.role === 'developer').content).not.toContain('informal tu');
  });
});
