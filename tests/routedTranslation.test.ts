import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { FailoverAssistantModel, type AssistantAccountRecord } from '../src/platform/nlAssistant/accounts';
import { resolveAssistantScopeLocality } from '../src/platform/nlAssistant/aiRouting';
import { protectTemplateSyntax } from '../src/platform/i18n/protectedTranslationText';
import { buildTranslationEntry, validateTranslatedValue } from '../src/platform/i18n/languagePackTranslation';
import { qualificationEvidence, translationCorpus } from '../src/platform/i18n/translationQualification';
import { qualificationFingerprint, RoutedTranslationProvider } from '../src/platform/i18n/routedTranslation';
import { applyGeneratedCatalogs, changedLanguageKeys, sourceHashes } from '../src/platform/i18n/languagePackRevisions';
import { I18nService } from '../src/platform/i18n/i18nService';
import type { AppConfig } from '../src/platform/config/runtimeConfig';

const local: AssistantAccountRecord = { id: 'local', label: 'Local', provider: 'ollama', accessType: 'api', model: 'test',
  endpoint: 'http://localhost:11434/api/chat', position: 2, encryptedCredential: null, enabled: true, health: 'ready', cooldownUntil: null, consecutiveFailures: 0 };
const cloud: AssistantAccountRecord = { ...local, id: 'cloud', provider: 'openai', position: 1, endpoint: null };
const request = { system: 'translate', data: '[]', schema: { type: 'object' }, inputBytes: 1024, outputTokens: 64 };
function router(scope: () => Promise<'any' | 'local-only'>, reservations: string[]) {
  return new FailoverAssistantModel({ store: { listActive: async () => [cloud, local], recordFailure: vi.fn(async () => {}), recordSuccess: vi.fn(async () => {}) },
    task: { pluginId: 'official.example', locality: 'local-first' }, scopeLocality: scope, attemptTimeoutMs: 2000,
    createModel: account => ({ decide: async () => { throw new Error('conversation'); },
      classify: async () => { reservations.push(account.id); return { text: account.id === 'local' ? 'bad' : '{"value":1}', inputTokens: 3 }; } }) });
}
describe('routed translation', () => {
  it('tries local first and charges malformed structured output before failing over', async () => {
    const calls: string[] = [];
    const execution = router(async () => 'any', calls);
    expect(await execution.structured(request, () => true, (text, account) => [JSON.parse(text), account.provider])).toEqual([{ value: 1 }, 'openai']);
    expect(calls).toEqual(['local','cloud']);
    expect(execution.usageSummary()).toMatchObject({ calls: 2, failedCalls: 1, inputTokens: 6 });
  });
  it('rechecks the current scope before a cloud fallback', async () => {
    let reads = 0;
    const calls: string[] = [];
    const execution = router(async () => ++reads === 1 ? 'any' : 'local-only', calls);
    await expect(execution.structured(request, () => true, text => JSON.parse(text))).rejects.toThrow();
    expect(calls).toEqual(['local']);
  });
  it('fails closed across account boundaries and walks inherited locality', async () => {
    const findUnique = vi.fn().mockResolvedValueOnce({ parentScopeId: 'parent' }).mockResolvedValueOnce({ assistantAiPolicy: { locality: 'local-only' } }).mockResolvedValue(null);
    const db = { botProfile: { findUnique } } as unknown as PrismaClient;
    expect(await resolveAssistantScopeLocality(db, 'child', 'account')).toBe('local-only');
    expect(findUnique.mock.calls.every(([arg]) => arg.where.whatsAppAccountId === 'account')).toBe(true);
    await expect(resolveAssistantScopeLocality(db, 'foreign', 'account')).rejects.toThrow('unavailable');
    await expect(resolveAssistantScopeLocality(db, 'missing')).rejects.toThrow('unavailable');
    findUnique.mockResolvedValue({ parentScopeId: 'cycle' });
    await expect(resolveAssistantScopeLocality(db, 'cycle')).rejects.toThrow('hierarchy');
  });
  it('requires complete reviewed evidence, and restricts candidate traffic to the fixed public corpus', async () => {
    expect(translationCorpus('en','pt-PT')).toHaveLength(40);
    expect(translationCorpus('en','pt-PT')[0]?.source).toBe(translationCorpus('pt-PT','en')[0]?.reference);
    expect(qualificationEvidence.safeParse(true).success).toBe(false);
    expect(qualificationFingerprint(local)).not.toBe(qualificationFingerprint({ ...local, model: 'other' }));
    const provider = new RoutedTranslationProvider({} as PrismaClient, {} as AppConfig, { feature: 'benchmark' });
    await expect(provider.evaluate({ sourceLocale: 'en', targetLocale: 'pt-PT',
      entries: [buildTranslationEntry({ namespace: 'benchmark', key: '1', source: 'unreviewed' })] }, 'local')).rejects.toThrow('public benchmark');
  });
  it('presents the model opaque syntax and rejects moved conditional branches and missing slots', () => {
    const source = '{{#if ready}}Ask @123456789 at https://example.org/help about {event}.{{else}}Wait.{{/if}}';
    const protectedText = protectTemplateSyntax(source);
    expect(protectedText.text).not.toContain('example.org');
    expect(protectedText.restore(protectedText.text)).toBe(source);
    const slots = protectedText.text.match(/\{WABP_KEEP_[^}]+\}/g)!;
    expect(() => protectedText.restore(protectedText.text.replace(slots[0]!, slots.at(-1)!))).toThrow();
    expect(validateTranslatedValue(buildTranslationEntry({ namespace: 'test', key: 'a', source: protectedText.text }),
      protectedText.text.replace(slots[1]!, ''))).not.toEqual([]);
  });
  it('preserves a command with its subcommand and lets the prose following a URL change language', () => {
    const source = 'Use /language install. Visit https://example.org/help to read more.';
    const entry = buildTranslationEntry({ namespace: 'sample', key: 'help', source });
    expect(entry.slashCommands).toEqual(['/language install']);
    expect(validateTranslatedValue(entry, 'Usa /language install. Visita https://example.org/help para saberes mais.')).toEqual([]);
    expect(protectTemplateSyntax(source).text).not.toContain('install');
  });
  it('leaves time and conditions after slash commands available for translation', () => {
    const source = 'Type /agenda before choosing a day.';
    const target = 'Escreve /agenda antes de escolheres um dia.';
    const entry = buildTranslationEntry({ namespace: 'sample', key: 'agenda', source });
    expect(entry.slashCommands).toEqual(['/agenda']);
    expect(validateTranslatedValue(entry, target)).toEqual([]);
    for (const [text, prose] of [[source, 'before choosing'], [target, 'antes de escolheres'], ['Usa /agenda até amanhã.', 'até amanhã']] as const) {
      const protectedText = protectTemplateSyntax(text);
      expect(protectedText.text).toContain(prose);
      expect(protectedText.restore(protectedText.text)).toBe(text);
    }
    const subcommand = buildTranslationEntry({ namespace: 'sample', key: 'agenda', source: 'Use /agenda afterparty.' });
    expect(subcommand.slashCommands).toEqual(['/agenda afterparty']);
  });
  it('allows same-locale dynamic content offline and respects cancellation and input bounds', async () => {
    const service = new I18nService();
    const input = { text: 'a', sourceLocale: 'pt-PT', targetLocale: 'pt-PT' };
    const translate = (value: typeof input & { signal?: AbortSignal }) => service.translateText(value, { pluginId: 'sample', scopeId: 'room', config: {} as AppConfig });
    expect(await service.translateText(input)).toEqual({ kind: 'unavailable', reason: 'scope' });
    expect(await translate(input)).toEqual({ kind: 'translated', text: 'a' });
    expect(await translate({ ...input, signal: AbortSignal.abort() })).toMatchObject({ reason: 'cancelled' });
    expect(await translate({ ...input, text: 'a'.repeat(16_385) })).toMatchObject({ reason: 'invalid-input' });
  });
  it('reuses unchanged keys and gives a corrected pack file precedence over a prepared value', () => {
    const before = { example: { a: 'A', b: 'B' } }, after = { example: { ...before.example, a: 'changed' } };
    expect(changedLanguageKeys(sourceHashes(before), sourceHashes(after))).toEqual([{ namespace: 'example', key: 'a' }]);
    const entry = { text: 'generated', sourceHash: 'hash', directoryHash: sourceHashes(before).example!.a, provider: 'ollama' };
    expect(applyGeneratedCatalogs(before, { example: { a: entry } }).example!.a).toBe('generated');
    expect(applyGeneratedCatalogs(after, { example: { a: entry } }).example!.a).toBe('changed');
  });
});
