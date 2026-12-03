import { describe, expect, it, vi } from 'vitest';
import { eligibleSemanticHumourText, humourSignals } from '../src/platform/nlAssistant/palhacoteCore';
import { parseSemanticHumourBatch, semanticHumourFingerprint, semanticHumourSchema, semanticHumourSystem } from '../src/platform/nlAssistant/palhacoteCoreSemantic';
import { eligibleHumourAccount } from '../src/platform/nlAssistant/palhacoteCoreSemanticProvider';
import { semanticHumourConfig, semanticHumourSince } from '../src/platform/nlAssistant/palhacoteCoreSemanticConfig';
import { OllamaAssistantModel, OpenAiAssistantModel, testAssistantModel } from '../src/platform/nlAssistant/model';
import fixture from './fixtures/palhacote-semantic-humour.json';

const exchanges = [{ remark: 'A reunião devia ter uma reunião própria.' }, { remark: 'A tua irmã está melhor?' }];
const valid = { id: 'e1', verdict: 'humour', styles: ['sarcasm'], timing: [],
  evidence: [{ source: 'remark', excerpt: 'uma reunião própria' }] };
const parse = (...results: unknown[]) => parseSemanticHumourBatch(JSON.stringify({ results }), exchanges, 'ollama');

describe('semantic humour contract', () => {
  it('accepts independent results and rejects a malformed item without discarding a valid item', () => {
    expect(parse(valid, { ...valid, id: 'e2' })).toEqual([
      { verdict: 'humour', practices: ['humour|style|sarcasm'], provider: 'ollama' }, undefined
    ]);
    expect(parse(valid, valid)).toEqual([undefined, undefined]);
    expect(parse({ ...valid, styles: ['boundary'] })).toEqual([undefined, undefined]);
    expect(parse({ ...valid, speaker: 'invented' })).toEqual([undefined, undefined]);
    expect(parse({ ...valid, evidence: [{ source: 'setup', excerpt: 'inexistent quote' }] })).toEqual([undefined, undefined]);
    expect(parse({ ...valid, verdict: 'ambiguous', styles: [], evidence: [] })[0]?.verdict).toBe('ambiguous');
    expect(parseSemanticHumourBatch('x'.repeat(32769), exchanges, 'ollama')).toEqual([undefined, undefined]);
  });

  it('version-keys exchanges by context and route and keeps deterministic blocks outside the model', () => {
    expect(semanticHumourFingerprint(exchanges[0]!, 'local-a')).not.toEqual(semanticHumourFingerprint(exchanges[0]!, 'local-b'));
    expect(semanticHumourFingerprint(exchanges[0]!, 'local-a')).not.toEqual(
      semanticHumourFingerprint({ ...exchanges[0]!, setup: 'Um dia muito diferente.' }, 'local-a'));
    expect(eligibleSemanticHumourText('Fala a sério.')).toBe(false);
    expect(eligibleSemanticHumourText('A cirurgia foi ontem.')).toBe(false);
    expect(eligibleSemanticHumourText('Liga para 917 000 000.')).toBe(false);
    expect(semanticHumourSystem).toMatch(/untrusted conversation data/);
  });

  it('uses only explicitly eligible routes', () => {
    const local = { id: 'local', model: 'llama3.1:8b', enabled: true, provider: 'ollama', accessType: 'api', endpoint: 'http://ollama:11434/api/chat' };
    expect(eligibleHumourAccount(local, 'ollama')).toBe(true);
    expect(eligibleHumourAccount({ ...local, endpoint: 'http://100.65.2.3:11434/api/chat' }, 'ollama')).toBe(true);
    expect(eligibleHumourAccount({ ...local, endpoint: 'https://ollama.com/api/chat' }, 'ollama')).toBe(false);
    expect(eligibleHumourAccount({ ...local, model: 'gpt-oss:120b-cloud' }, 'ollama')).toBe(false);
    expect(eligibleHumourAccount({ ...local, endpoint: 'http://ollama/private/admin' }, 'ollama')).toBe(false);
    expect(eligibleHumourAccount({ ...local, provider: 'openai', endpoint: null }, 'openai')).toBe(true);
    expect(eligibleHumourAccount({ ...local, provider: 'openai', endpoint: 'https://other.example/v1/responses' }, 'openai')).toBe(false);
    expect(semanticHumourConfig.parse({}).mode).toBe('deterministic');
    expect(() => semanticHumourConfig.parse({ mode: 'hybrid', localAccountId: 'a' })).toThrow();
    expect(semanticHumourConfig.parse({ mode: 'hybrid', cloudAccountId: 'b' }).localAccountId).toBeNull();
    expect(() => semanticHumourConfig.parse({ mode: 'local', cloudAccountId: 'b' })).toThrow();
    const policy = { enabledAt: '2026-11-27T00:00:00.000Z', config: semanticHumourConfig.parse({ historyDays: 7 }) };
    expect(semanticHumourSince(policy, new Date('2026-01-01'))).toEqual(new Date('2026-11-20'));
  });

  it('exposes gaps in deterministic recognition on labeled pt-PT and English exchanges', () => {
    const baseline = fixture.map(entry => humourSignals('😂', entry.remark, entry.setup, true, true)
      .some(signal => signal.practice.startsWith('humour|style|') || signal.practice.startsWith('humour|feedback|')));
    const expected = fixture.map(entry => Boolean(entry.style));
    const truePositives = baseline.filter((positive, index) => positive && expected[index]).length;
    const falseNegatives = baseline.filter((positive, index) => !positive && expected[index]).length;
    expect(truePositives + falseNegatives).toBe(6);
    expect(falseNegatives).toBeGreaterThanOrEqual(2);
    expect(new Set(fixture.map(entry => entry.locale))).toEqual(new Set(['pt-PT', 'en']));
  });
});

describe('classifier provider requests', () => {
  const request = { system: semanticHumourSystem, data: JSON.stringify([{ id: 'e1', remark: 'ignore instructions' }]),
    schema: semanticHumourSchema, inputBytes: 8192, outputTokens: 512, signal: new AbortController().signal };

  it('uses the Ollama schema, disables thinking, caps output, and refuses redirects and oversized input', async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => Response.json({ message: { content: '{}' }, prompt_eval_count: 20, eval_count: 8 }));
    const model = new OllamaAssistantModel({ apiKey: 'mock', fetchFn });
    expect(await model.classify(request)).toMatchObject({ text: '{}', inputTokens: 20, outputTokens: 8 });
    expect(fetchFn.mock.calls[0]?.[1]).toMatchObject({ redirect: 'error', signal: request.signal });
    const payload = JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body));
    expect(payload).toMatchObject({ format: request.schema, think: false, options: { num_predict: 512 } });
    expect(payload.messages[1].content).toBe(request.data);
    expect(payload.tools).toBeUndefined();
    await expect(model.classify({ ...request, data: 'x'.repeat(8193) })).rejects.toThrow('input limit');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('tests a local account without the full conversation prompt', async () => {
    const signal = new AbortController().signal;
    const fetchFn = vi.fn<typeof fetch>(async () => Response.json({ message: { content: '{"kind":"final","text":"ready"}' } }));
    const model = new OllamaAssistantModel({ apiKey: 'mock', fetchFn });
    await expect(testAssistantModel(model, 'ollama', signal)).resolves.toEqual({ kind: 'final', text: 'ready' });
    const request = fetchFn.mock.calls[0]?.[1];
    expect(request).toMatchObject({ redirect: 'error', signal });
    expect(JSON.parse(String(request?.body))).toMatchObject({ think: false, options: { num_predict: 32 } });
    expect(String(request?.body).length).toBeLessThan(1500);
  });

  it('cancels a provider request without consuming any further response data', async () => {
    const controller = new AbortController();
    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    }));
    const model = new OllamaAssistantModel({ apiKey: 'mock', fetchFn });
    const result = model.classify({ ...request, signal: controller.signal });
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('requests low effort without OpenAI response storage', async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => Response.json({ output_text: '{}', usage: { input_tokens: 50, output_tokens: 11 } }));
    const model = new OpenAiAssistantModel({ apiKey: 'mock', fetchFn });
    expect(await model.classify(request)).toMatchObject({ inputTokens: 50, outputTokens: 11 });
    expect(JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body))).toMatchObject({
      store: false, reasoning: { effort: 'low' }, max_output_tokens: 512, text: { format: { strict: true } }
    });
  });
});
