import { describe, expect, it, vi } from 'vitest';
import {
  AssistantAccountsExhaustedError,
  AssistantProviderRequestError,
  AssistantSubscriptionError,
  FailoverAssistantModel,
  anthropicModelTakesEffort,
  assistantAccountModelFactory,
  assistantFailureDetail,
  assistantFailureUpdate,
  createExternalAssistantModel,
  createSubscriptionAssistantModel,
  listAssistantAccountModels,
  classifyAssistantFailure,
  orderAssistantAttempts,
  type AssistantAccountRecord,
  type AssistantAccountRouteStore,
  type AssistantModel,
  type AssistantModelInput
} from '../src/platform/nlAssistant';
import { assistantConfigSchema } from '../src/platform/nlAssistant/config';
import { logger } from '../src/platform/logging/logger';
import { SecretStore } from '../src/platform/security/secretStore';

const NOW = new Date('2026-11-03T12:00:00Z');
const input = { question: 'q', context: {}, tools: [], history: [] } as unknown as AssistantModelInput;

function account(id: string, position: number, overrides: Partial<AssistantAccountRecord> = {}): AssistantAccountRecord {
  return { id, label: id, provider: 'openai', accessType: 'api', model: 'm', endpoint: null, enabled: true, position,
    encryptedCredential: 'x', health: 'ready', consecutiveFailures: 0, cooldownUntil: null, ...overrides };
}

function harness(accounts: AssistantAccountRecord[], behaviour: Record<string, AssistantModel['decide']>, attemptTimeoutMs = 1000) {
  const store: AssistantAccountRouteStore & { failures: Array<[string, string]>; successes: string[] } = {
    failures: [], successes: [],
    listActive: async () => accounts,
    recordSuccess: async (entry) => { store.successes.push(entry.id); },
    recordFailure: async (entry, failure) => { store.failures.push([entry.id, failure.code]); }
  };
  const model = new FailoverAssistantModel({
    store, attemptTimeoutMs, now: () => NOW,
    createModel: (entry) => ({ decide: behaviour[entry.id]! })
  });
  return { store, model };
}

describe('assistant account ordering', () => {
  it('follows preference order, drops inactive and signed-out accounts, and keeps cooling accounts as a last resort', () => {
    const ordered = orderAssistantAttempts([
      account('c', 2),
      account('a', 0, { cooldownUntil: new Date(NOW.getTime() + 1000) }),
      account('off', 1, { enabled: false }),
      account('signedout', 3, { health: 'needs_sign_in' }),
      account('b', 4),
      account('expired', 5, { cooldownUntil: new Date(NOW.getTime() - 1000) })
    ], NOW);
    expect(ordered.map((entry) => entry.id)).toEqual(['c', 'b', 'expired', 'a']);
  });
});

describe('failure classification', () => {
  it.each([
    [new AssistantProviderRequestError('X', 429, 90, ''), 'rate_limited', 'http_429'],
    [new AssistantProviderRequestError('X', 503, undefined, ''), 'unavailable', 'http_503'],
    [new AssistantProviderRequestError('X', 401, undefined, ''), 'auth', 'http_401'],
    [new AssistantProviderRequestError('X', 403, undefined, ''), 'auth', 'http_403'],
    [new AssistantProviderRequestError('X', 400, undefined, ''), 'rejected', 'http_400'],
    [new TypeError('fetch failed'), 'unavailable', 'network'],
    [new Error('Unexpected token'), 'rejected', 'invalid_response'],
    [new AssistantSubscriptionError('auth', 'signed_out'), 'auth', 'signed_out']
  ])('%s', (error, kind, code) => {
    expect(classifyAssistantFailure(error)).toMatchObject({ kind, code });
  });

  it('honours a reported reset, otherwise backs off exponentially up to an hour', () => {
    expect(assistantFailureUpdate({ consecutiveFailures: 0 }, { kind: 'rate_limited', code: 'x', retryAfterSeconds: 90 }, NOW).cooldownUntil)
      .toEqual(new Date(NOW.getTime() + 90_000));
    expect(assistantFailureUpdate({ consecutiveFailures: 2 }, { kind: 'unavailable', code: 'x' }, NOW).cooldownUntil)
      .toEqual(new Date(NOW.getTime() + 120_000));
    expect(assistantFailureUpdate({ consecutiveFailures: 40 }, { kind: 'unavailable', code: 'x' }, NOW).cooldownUntil)
      .toEqual(new Date(NOW.getTime() + 3_600_000));
    expect(assistantFailureUpdate({ consecutiveFailures: 0 }, { kind: 'auth', code: 'x' }, NOW))
      .toMatchObject({ health: 'needs_sign_in', cooldownUntil: null });
    expect(assistantFailureUpdate({ consecutiveFailures: 0 }, { kind: 'rejected', code: 'x' }, NOW))
      .toMatchObject({ health: 'error', cooldownUntil: null });
  });

  it('keeps a key out of the recorded failure code', () => {
    const failure = classifyAssistantFailure(new AssistantProviderRequestError('X', 401, undefined, 'bad key sk-secret'));
    expect(JSON.stringify(failure)).not.toContain('sk-secret');
  });
});

describe('FailoverAssistantModel', () => {
  it('answers from the first account and does not touch later ones', async () => {
    const second = vi.fn();
    const { model, store } = harness([account('a', 0), account('b', 1)], { a: async () => 'A', b: second });
    await expect(model.decide(input)).resolves.toBe('A');
    expect(second).not.toHaveBeenCalled();
    expect(store.successes).toEqual(['a']);
  });

  it('logs which account answered, with no credential', async () => {
    const info = vi.spyOn(logger, 'info');
    const { model } = harness([account('a', 0), account('b', 1, { model: 'm-b', reasoningEffort: 'max' })], {
      a: async () => { throw new AssistantProviderRequestError('X', 503, undefined, ''); },
      b: async () => 'B'
    });
    await model.decide(input);
    const [fields, message] = info.mock.calls.find((call) => call[1] === 'Assistant account answered')!;
    expect(message).toBe('Assistant account answered');
    expect(fields).toEqual({ accountId: 'b', provider: 'openai', accessType: 'api', model: 'm-b', reasoningEffort: 'max', failedAttempts: 1,
      inputTokens: null, outputTokens: null });
    info.mockRestore();
  });

  it('moves to the next account and records why', async () => {
    const { model, store } = harness([account('a', 0), account('b', 1)], {
      a: async () => { throw new AssistantProviderRequestError('X', 429, 60, ''); },
      b: async () => 'B'
    });
    await expect(model.decide(input)).resolves.toBe('B');
    expect(store.failures).toEqual([['a', 'http_429']]);
    expect(store.successes).toEqual(['b']);
  });

  it('times out a hung account, including one that ignores its signal, and moves on', async () => {
    const { model, store } = harness([account('a', 0), account('b', 1)], {
      a: () => new Promise(() => undefined),
      b: async () => 'B'
    }, 10);
    await expect(model.decide(input)).resolves.toBe('B');
    expect(store.failures).toEqual([['a', 'timeout']]);
  });

  it('reports exhaustion instead of inventing an answer', async () => {
    const { model } = harness([account('a', 0), account('b', 1)], {
      a: async () => { throw new AssistantProviderRequestError('X', 500, undefined, ''); },
      b: async () => { throw new TypeError('fetch failed'); }
    });
    await expect(model.decide(input)).rejects.toBeInstanceOf(AssistantAccountsExhaustedError);
  });

  it('does not fail over or penalise an account when the user cancels', async () => {
    const controller = new AbortController();
    const second = vi.fn();
    const { model, store } = harness([account('a', 0), account('b', 1)], {
      a: async () => { controller.abort(new Error('cancelled')); throw new Error('cancelled'); },
      b: second
    });
    await expect(model.decide({ ...input, signal: controller.signal })).rejects.toThrow('cancelled');
    expect(second).not.toHaveBeenCalled();
    expect(store.failures).toEqual([]);
  });

  it('still answers when saving account state fails', async () => {
    const { model, store } = harness([account('a', 0)], { a: async () => 'A' });
    store.recordSuccess = async () => { throw new Error('db down'); };
    await expect(model.decide(input)).resolves.toBe('A');
  });

  it('sees a deactivation on the next turn', async () => {
    const accounts = [account('a', 0), account('b', 1)];
    const { model } = harness(accounts, { a: async () => 'A', b: async () => 'B' });
    await expect(model.decide(input)).resolves.toBe('A');
    accounts[0]!.enabled = false;
    await expect(model.decide(input)).resolves.toBe('B');
  });
});

describe('scope model mode', () => {
  it('reads stored single-provider scopes as using accounts, and defaults new scopes to local answers', () => {
    expect(assistantConfigSchema.parse({ model: { provider: 'openai', endpoint: '' } }).model.provider).toBe('accounts');
    expect(assistantConfigSchema.parse({ model: { provider: 'deterministic' } }).model.provider).toBe('deterministic');
    expect(assistantConfigSchema.parse({}).model.provider).toBe('deterministic');
  });
});

describe('account model lists', () => {
  const config = { SECRET_ENCRYPTION_KEY: 'test-key-test-key-test-key-test-key-00' } as never;
  const encrypted = new SecretStore(config).encryptSecret('sk-real-key-value');
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  it('lists OpenAI chat models, newest first, and only sends the key to the account origin', async () => {
    const calls: Array<[string, RequestInit]> = [];
    const catalog = await listAssistantAccountModels(account('a', 0, { encryptedCredential: encrypted, model: 'gpt-5.5' }), config, {
      fetchFn: (async (url: string, init: RequestInit) => {
        calls.push([url, init]);
        return reply({ data: [{ id: 'gpt-old', created: 1 }, { id: 'text-embedding-3', created: 9 }, { id: 'gpt-5.5', created: 5 }, { id: 'gpt-new', created: 8 }, { id: 'bad id', created: 2 }] });
      }) as never
    });
    expect(catalog.models.map((model) => model.id)).toEqual(['gpt-new', 'gpt-5.5', 'gpt-old']);
    expect(catalog.source).toBe('provider');
    expect(calls[0]![0]).toBe('https://api.openai.com/v1/models');
    expect(calls[0]![1].redirect).toBe('error');
  });

  it('follows Anthropic pages with display names, and Gemini only offers generating models', async () => {
    const urls: string[] = [];
    const anthropic = await listAssistantAccountModels(account('a', 0, { provider: 'anthropic', encryptedCredential: encrypted, model: 'claude-b' }), config, {
      fetchFn: (async (url: string) => {
        urls.push(url);
        return urls.length === 1
          ? reply({ data: [{ id: 'claude-a', display_name: 'Claude A' }], has_more: true, last_id: 'claude-a' })
          : reply({ data: [{ id: 'claude-b', display_name: 'Claude B' }], has_more: false });
      }) as never
    });
    expect(anthropic.models).toEqual([{ id: 'claude-a', label: 'Claude A' }, { id: 'claude-b', label: 'Claude B' }]);
    expect(urls[1]).toContain('after_id=claude-a');
    const google = await listAssistantAccountModels(account('g', 0, { provider: 'google', encryptedCredential: encrypted, model: 'gemini-x' }), config, {
      fetchFn: (async () => reply({ models: [
        { name: 'models/gemini-x', displayName: 'Gemini X', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/embed', supportedGenerationMethods: ['embedContent'] }
      ] })) as never
    });
    expect(google.models.map((model) => model.id)).toEqual(['gemini-x']);
  });

  it('keeps the current model selectable when the provider no longer lists it', async () => {
    const catalog = await listAssistantAccountModels(account('a', 0, { encryptedCredential: encrypted, model: 'custom-model' }), config, {
      fetchFn: (async () => reply({ data: [{ id: 'gpt-new' }] })) as never
    });
    expect(catalog.models[0]).toEqual({ id: 'custom-model', label: 'custom-model' });
  });

  it('offers known Claude models for a subscription without calling anything', async () => {
    const fetchFn = vi.fn();
    const catalog = await listAssistantAccountModels(account('a', 0, { provider: 'anthropic', accessType: 'subscription', encryptedCredential: null, model: 'claude-opus-5-5' }), config, { fetchFn: fetchFn as never });
    expect(catalog.source).toBe('suggested');
    expect(catalog.models.map((model) => model.id)).toContain('claude-sonnet-5-5');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('reports the provider\'s own reason without any key', async () => {
    const error = await listAssistantAccountModels(account('a', 0, { provider: 'anthropic', encryptedCredential: encrypted }), config, {
      fetchFn: (async () => reply({ type: 'error', error: { message: 'This API key is not scoped to a workspace. Key sk-ant-abcdefghijkl was used.' } }, 400)) as never
    }).catch((failure: unknown) => failure);
    expect(assistantFailureDetail(error)).toBe('This API key is not scoped to a workspace. Key [key] was used.');
  });

  it('sends Gemini requests to the selected model unless the endpoint is overridden', async () => {
    const urls: string[] = [];
    const fetchFn = (async (url: string) => { urls.push(url); return reply({}); }) as never;
    await createExternalAssistantModel('google', { apiKey: 'k', model: 'gemini-x', fetchFn }).decide(input).catch(() => undefined);
    await createExternalAssistantModel('google', { apiKey: 'k', model: 'gemini-x', endpoint: 'https://proxy.example/g', fetchFn }).decide(input).catch(() => undefined);
    expect(urls[0]).toContain('/models/gemini-x:generateContent');
    expect(urls[1]).toBe('https://proxy.example/g');
  });
});

describe('reasoning effort', () => {
  const config = { SECRET_ENCRYPTION_KEY: 'test-key-test-key-test-key-test-key-00' } as never;
  const encrypted = new SecretStore(config).encryptSecret('sk-real-key-value');
  const sentBody = async (provider: 'openai' | 'anthropic' | 'openrouter' | 'google', model: string, effort: 'auto' | 'minimal' | 'low' | 'max' | undefined) => {
    let body: Record<string, any> = {};
    const fetchFn = (async (_url: string, init: RequestInit) => { body = JSON.parse(String(init.body)); return new Response('{}', { status: 500 }); }) as never;
    await createExternalAssistantModel(provider, { apiKey: 'k', model, reasoningEffort: effort, fetchFn }).decide(input).catch(() => undefined);
    return body;
  };

  it('sends effort the way each provider takes it', async () => {
    expect((await sentBody('openai', 'gpt-6.1-sol', 'max')).reasoning).toEqual({ effort: 'max' });
    expect((await sentBody('anthropic', 'claude-opus-5-5', 'max')).output_config.effort).toBe('max');
    expect((await sentBody('openrouter', 'openai/gpt-5.5', 'low')).reasoning).toEqual({ effort: 'low' });
  });

  it.each([
    ['Boas, malta! 👋', 'low'], ['Quanto é 12 × 4?', 'low'], ['A que horas começa o treino?', 'low'],
    ['Translate “root cause” into Portuguese.', 'low'], ['What is a community scope?', 'medium'],
    ['Como funciona o arquivo?', 'medium'], ['Explica a diferença entre uma conta e um grupo.', 'medium'],
    ['Diagnostica a falha passo a passo.', 'high'], ['Compare the options within our budget.', 'high'],
    ['Planeia os trajetos e avalia os custos.', 'high'], ['Prove there are infinitely many primes.', 'high']
  ] as const)('requests %s with %s effort in Auto', async (question, effort) => {
    const onReasoningEffort = vi.fn();
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}', { status: 503 }));
    const model = createExternalAssistantModel('openai', { apiKey: 'k', reasoningEffort: 'auto', fetchFn });
    await expect(model.decide({ ...input, question, onReasoningEffort })).rejects.toMatchObject({ status: 503 });
    expect(JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body)).reasoning).toEqual({ effort });
    expect(onReasoningEffort).toHaveBeenCalledWith(effort);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('reassesses the same model on quoted follow-ups and tool continuations, independent of ambient chat', async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}', { status: 503 }));
    const model = createExternalAssistantModel('openrouter', { apiKey: 'k', reasoningEffort: 'auto', fetchFn: send });
    const source = { source: 'transport', text: 'Compare the options and evaluate their risks.' };
    const context = { conversation: { messages: [source, { source: 'current_message', text: 'Why?' }] },
      ambientConversation: { messages: [source] } } as unknown as AssistantModelInput['context'];
    const result = { id: 'r', name: 'lookup', status: 'ok' as const, content: 'result' };
    const step = { turn: { kind: 'tool_calls' as const, calls: [] }, results: [result] };
    for (const turn of [
      { question: 'Thanks!', history: [] }, { question: 'Why?', history: [] },
      { question: 'Where is the gym?', history: [step] },
      { question: 'Where is the gym?', history: [step, step] }, { question: 'Hi!', history: [{ ...step, results: [result, result] }] }
    ]) await model.decide({ ...input, ...turn, context }).catch(() => undefined);
    expect(send.mock.calls.map(([,init]) => JSON.parse(String(init?.body)).reasoning.effort))
      .toEqual(['low', 'high', 'low', 'high', 'high']);
  });

  it('uses the same Auto resolution for subscription accounts and Anthropic API payloads', async () => {
    const send = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify({ text: '{"kind":"final","text":"Olá"}' })));
    for (const provider of ['openai', 'anthropic'] as const) {
      const model = createSubscriptionAssistantModel({ url: 'https://example.test', token: 'fixture', fetchFn: send },
        account(provider, 0, { provider, accessType: 'subscription' }), { reasoningEffort: 'auto', timeoutMs: 1000 });
      await model.decide({ ...input, question: 'Boas!' });
      await model.decide({ ...input, question: 'Compara as alternativas e os custos.' });
    }
    expect(send.mock.calls.map(([,init]) => JSON.parse(String(init?.body)).effort)).toEqual(['low','high','low','high']);
    expect((await sentBody('anthropic', 'claude-opus-5-5', 'auto')).output_config.effort).toBe('medium');
    expect((await sentBody('anthropic', 'claude-sonnet-4-5', 'auto')).output_config.effort).toBeUndefined();
    expect((await sentBody('google', 'gemini-x', 'auto')).generationConfig).not.toHaveProperty('effort');
  });

  it('uses the model default once if the API explicitly rejects the Auto level', async () => {
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: { param: 'reasoning.effort', message: 'Unsupported value' } }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ output_text: '{"kind":"final","text":"OK"}' }));
    const onReasoningEffort = vi.fn();
    const model = createExternalAssistantModel('openai', { apiKey: 'k', reasoningEffort: 'auto', fetchFn });
    await expect(model.decide({ ...input, question: 'Thanks!', onReasoningEffort })).resolves.toMatchObject({ kind: 'final' });
    expect(fetchFn.mock.calls.map(([,init]) => JSON.parse(String(init?.body)).reasoning)).toEqual([{ effort: 'low' }, undefined]);
    expect(onReasoningEffort.mock.calls).toEqual([['low'], [undefined]]);
  });

  it('keeps unrelated request errors and explicit account settings under normal failover', async () => {
    for (const [mode, param] of [['auto','text.format'], ['high','reasoning.effort']] as const) {
      const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ error: { param, message: 'Invalid field' } }, { status: 400 }));
      const model = createExternalAssistantModel('openai', { apiKey: 'k', reasoningEffort: mode, fetchFn });
      await expect(model.decide(input)).rejects.toMatchObject({ status: 400 });
      expect(fetchFn).toHaveBeenCalledTimes(1);
    }
  });

  it('makes Claude follow the reply format, without limits its structured outputs reject', async () => {
    const format = (await sentBody('anthropic', 'claude-sonnet-5-5', undefined)).output_config.format;
    expect(format.type).toBe('json_schema');
    expect(format.schema.required).toEqual(['kind', 'text', 'question', 'deliveryJson', 'options', 'optionImages', 'questions', 'reason', 'calls']);
    expect(format.schema.properties.kind.enum).toContain('final');
    expect(JSON.stringify(format.schema)).not.toMatch(/minLength|maxLength|minItems|maxItems/);
  });

  it('adapts or omits it where a model cannot take the value', async () => {
    expect((await sentBody('anthropic', 'claude-opus-5-5', 'minimal')).output_config.effort).toBe('low');
    expect((await sentBody('anthropic', 'claude-sonnet-4-5', 'low')).output_config.effort).toBeUndefined();
    expect((await sentBody('anthropic', 'claude-opus-5-5', undefined)).output_config.effort).toBeUndefined();
    expect(JSON.stringify(await sentBody('google', 'gemini-x', 'low'))).not.toContain('effort');
  });

  it.each([
    ['claude-opus-5-5', true], ['claude-sonnet-5-5', true], ['claude-haiku-5-5', true], ['claude-fable-5-1', true], ['claude-opus-4-8', true], ['claude-opus-4-6', true],
    ['claude-sonnet-4-5', false], ['claude-haiku-4-5', false], ['claude-opus-4-5', false], ['claude-sonnet-4-5-20250929', false], ['claude-3-5-sonnet', false], ['claude-opus-4', false]
  ])('%s takes effort: %s', (model, expected) => {
    expect(anthropicModelTakesEffort(model)).toBe(expected);
  });

  it('lets an account override its scope, and follows the scope when unset', async () => {
    const seen: unknown[] = [];
    const fetchFn = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init: RequestInit) => { seen.push(JSON.parse(String(init.body)).reasoning.effort); return new Response('{}', { status: 500 }); }) as never;
    try {
      const create = assistantAccountModelFactory(config, { reasoningEffort: 'high' });
      await (await create(account('a', 0, { encryptedCredential: encrypted, reasoningEffort: 'max' }))).decide(input).catch(() => undefined);
      await (await create(account('b', 0, { encryptedCredential: encrypted, reasoningEffort: null }))).decide(input).catch(() => undefined);
      const auto = assistantAccountModelFactory(config, { reasoningEffort: 'auto' });
      await (await auto(account('c', 0, { encryptedCredential: encrypted, reasoningEffort: 'max' }))).decide({ ...input, question: 'Boas!' }).catch(() => undefined);
      await (await auto(account('d', 0, { encryptedCredential: encrypted, reasoningEffort: null }))).decide({ ...input, question: 'Boas!' }).catch(() => undefined);
    } finally {
      globalThis.fetch = fetchFn;
    }
    expect(seen).toEqual(['max', 'high', 'max', 'low']);
  });

  it('reads each model\'s levels from Anthropic', async () => {
    const catalog = await listAssistantAccountModels(account('a', 0, { provider: 'anthropic', encryptedCredential: encrypted, model: 'claude-a' }), config, {
      fetchFn: (async () => new Response(JSON.stringify({ data: [
        { id: 'claude-a', capabilities: { effort: { supported: true, low: { supported: true }, max: { supported: true }, xhigh: { supported: false } } } },
        { id: 'claude-old', capabilities: { effort: { supported: false } } },
        { id: 'claude-unknown' }
      ] }))) as never
    });
    expect(catalog.models).toEqual([
      { id: 'claude-a', label: 'claude-a', efforts: ['low', 'max'] },
      { id: 'claude-old', label: 'claude-old', efforts: [] },
      { id: 'claude-unknown', label: 'claude-unknown' }
    ]);
  });
});
