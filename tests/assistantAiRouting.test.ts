import { describe, expect, it } from 'vitest';
import {
  AssistantAccountsExhaustedError,
  AssistantProviderRequestError,
  DEFAULT_ASSISTANT_ENDPOINT_BY_PROVIDER,
  DEFAULT_OLLAMA_CHAT_ENDPOINT,
  FailoverAssistantModel,
  assistantAccountLocality,
  assistantErrorModelUsage,
  estimatePromptTokens,
  planAssistantRoute,
  providerTokenUsage,
  resolveAssistantModelProviderFromSettings,
  summarizeAssistantModelCalls,
  type AssistantAccountRecord,
  type AssistantAccountRouteStore,
  type AssistantBudgetSnapshot,
  type AssistantBudgetStore,
  type AssistantModel,
  type AssistantModelInput
} from '../src/platform/nlAssistant';
import { assistantConfigSchema } from '../src/platform/nlAssistant/config';
import { eligibleHumourAccount } from '../src/platform/nlAssistant/palhacoteCoreSemanticProvider';

const NOW = new Date('2026-11-29T12:00:00Z');
const input = { question: 'q', context: {}, tools: [], history: [] } as unknown as AssistantModelInput;

function account(id: string, position: number, overrides: Partial<AssistantAccountRecord> = {}): AssistantAccountRecord {
  return { id, label: id, provider: 'openai', accessType: 'api', model: 'm', endpoint: null, enabled: true, position,
    encryptedCredential: 'x', health: 'ready', consecutiveFailures: 0, cooldownUntil: null, ...overrides };
}

function local(id: string, position: number, overrides: Partial<AssistantAccountRecord> = {}): AssistantAccountRecord {
  return account(id, position, { provider: 'ollama', model: 'qwen2.5:0.5b', endpoint: 'http://wabp-ollama:11434/api/chat', ...overrides });
}

function store(accounts: AssistantAccountRecord[]): AssistantAccountRouteStore {
  return { listActive: async () => accounts, recordSuccess: async () => undefined, recordFailure: async () => undefined };
}

function budget(options: { blocked?: Record<string, 'installation' | 'account'>; snapshot?: Partial<AssistantBudgetSnapshot> } = {}) {
  const reserved: string[] = [];
  const recorded: Array<{ accountId: string; pluginId: string; failed: boolean; inputTokens: number; outputTokens: number }> = [];
  const value: AssistantBudgetStore = {
    snapshot: async () => ({
      periodKey: '2026-11', resetsAt: new Date('2026-12-01T00:00:00Z'),
      installation: { limits: { monthlyCallLimit: null, monthlyTokenLimit: null }, usage: { calls: 0, failedCalls: 0, inputTokens: 0, outputTokens: 0 } },
      accounts: new Map(),
      ...options.snapshot
    }),
    reserveCall: async ({ account: entry }) => {
      reserved.push(entry.id);
      const subject = options.blocked?.[entry.id];
      return subject ? { kind: 'blocked', subject } : { kind: 'reserved' };
    },
    recordCall: async (call) => { recorded.push({ accountId: call.accountId, pluginId: call.pluginId, failed: call.failed,
      inputTokens: call.inputTokens, outputTokens: call.outputTokens }); }
  };
  return { value, reserved, recorded };
}

function failover(accounts: AssistantAccountRecord[], behaviour: Record<string, AssistantModel['decide']>,
  options: Partial<ConstructorParameters<typeof FailoverAssistantModel>[0]> = {}) {
  return new FailoverAssistantModel({
    store: store(accounts), attemptTimeoutMs: 1000, now: () => NOW,
    createModel: (entry) => ({ decide: behaviour[entry.id] ?? (async () => { throw new Error(`unexpected ${entry.id}`); }) }),
    ...options
  });
}

const final = { kind: 'final', text: 'ok' };

describe('account locality', () => {
  it('counts only a self-hosted Ollama API on this host or a private network as local', () => {
    expect(assistantAccountLocality(local('a', 0))).toBe('local');
    expect(assistantAccountLocality(local('a', 0, { endpoint: null }))).toBe('local');
    expect(assistantAccountLocality(local('a', 0, { endpoint: 'http://192.168.1.20:11434/api/chat' }))).toBe('local');
    expect(assistantAccountLocality(local('a', 0, { endpoint: 'http://10.0.0.5:11434/api/chat' }))).toBe('local');
    expect(assistantAccountLocality(local('a', 0, { endpoint: 'https://ollama.com/api/chat' }))).toBe('cloud');
    expect(assistantAccountLocality(local('a', 0, { endpoint: 'http://8.8.8.8:11434/api/chat' }))).toBe('cloud');
    expect(assistantAccountLocality(local('a', 0, { model: 'gpt-oss:120b-cloud' }))).toBe('cloud');
    expect(assistantAccountLocality(local('a', 0, { endpoint: 'http://user:secret@localhost:11434/api/chat' }))).toBe('cloud');
    expect(assistantAccountLocality(account('a', 0))).toBe('cloud');
    expect(assistantAccountLocality(account('a', 0, { provider: 'anthropic', accessType: 'subscription' }))).toBe('cloud');
  });

  it('keeps its default Ollama endpoint equal to the model layer\'s', () => {
    expect(DEFAULT_OLLAMA_CHAT_ENDPOINT).toBe(DEFAULT_ASSISTANT_ENDPOINT_BY_PROVIDER.ollama);
  });

  it('lets humour recognition use the bundled wabp-ollama service', () => {
    const entry = { id: 'o', enabled: true, provider: 'ollama', accessType: 'api', model: 'qwen2.5:0.5b', endpoint: 'http://wabp-ollama:11434/api/chat' };
    expect(eligibleHumourAccount(entry, 'ollama')).toBe(true);
    expect(eligibleHumourAccount({ ...entry, endpoint: 'https://ollama.com/api/chat' }, 'ollama')).toBe(false);
  });
});

describe('route planning', () => {
  const accounts = [local('l1', 0), account('c1', 1), local('l2', 2), account('c2', 3)];
  const plan = (overrides: Partial<Parameters<typeof planAssistantRoute>[0]> = {}) => planAssistantRoute({
    accounts, now: NOW, task: 'cloud-required', scope: 'any', promptTokens: 0, outputTokens: 0, ...overrides
  });

  it('keeps a cloud-required task off local accounts and a local-only task off cloud accounts', () => {
    expect(plan().attempts.map((entry) => entry.id)).toEqual(['c1', 'c2']);
    expect(plan({ task: 'local-only' }).attempts.map((entry) => entry.id)).toEqual(['l1', 'l2']);
    expect(plan().skipped).toEqual([{ accountId: 'l1', code: 'locality' }, { accountId: 'l2', code: 'locality' }]);
  });

  it('lets a scope that keeps AI local override the task', () => {
    const result = plan({ scope: 'local-only' });
    expect(result.locality).toBe('local-only');
    expect(result.attempts.map((entry) => entry.id)).toEqual(['l1', 'l2']);
  });

  it('tries every local account before escalating a local-first task', () => {
    expect(plan({ task: 'local-first' }).attempts.map((entry) => entry.id)).toEqual(['l1', 'l2', 'c1', 'c2']);
  });

  it('skips accounts whose context cannot take the prompt and accounts over a monthly limit', () => {
    const result = planAssistantRoute({
      accounts: [local('small', 0), local('big', 1, { contextTokens: 32_000 }), account('limited', 2, { monthlyCallLimit: 10 }),
        account('tokens', 3, { monthlyTokenLimit: 1000 }), account('free', 4)],
      now: NOW, task: 'local-first', scope: 'any', promptTokens: 5000, outputTokens: 1024,
      usage: (id) => ({ limited: { calls: 10, tokens: 0 }, tokens: { calls: 1, tokens: 1000 } } as Record<string, { calls: number; tokens: number }>)[id]
    });
    expect(result.attempts.map((entry) => entry.id)).toEqual(['big', 'free']);
    expect(result.skipped).toEqual([{ accountId: 'small', code: 'context' }, { accountId: 'limited', code: 'budget' },
      { accountId: 'tokens', code: 'budget' }]);
  });

  it('tries ready cloud accounts before retrying cooling local accounts', () => {
    const cooling = { cooldownUntil: new Date(NOW.getTime() + 60_000) };
    const result = planAssistantRoute({
      accounts: [local('l1', 0, cooling), local('l2', 1), account('c1', 2, cooling), account('c2', 3)],
      now: NOW, task: 'local-first', scope: 'any', promptTokens: 0, outputTokens: 0
    });
    expect(result.attempts.map((entry) => entry.id)).toEqual(['l2', 'c2', 'l1', 'c1']);
  });

  it('starts on cloud when no local accounts are usable and keeps local-only scopes off it', () => {
    const accounts = [local('disabled', 0, { enabled: false }), local('auth', 1, { health: 'needs_sign_in' }), account('cloud', 2)];
    expect(plan({ accounts, task: 'local-first' }).attempts.map(entry => entry.id)).toEqual(['cloud']);
    expect(plan({ accounts, task: 'local-first', scope: 'local-only' }).attempts).toEqual([]);
  });

  it('overestimates prompt tokens', () => {
    expect(estimatePromptTokens(12_600)).toBe(4200);
    expect(estimatePromptTokens(-5)).toBe(0);
  });
});

describe('provider token usage', () => {
  it('reads each provider\'s token fields and leaves unreported counts out', () => {
    expect(providerTokenUsage({ usage: { input_tokens: 120, output_tokens: 30 } }, 'usage', ['input_tokens'], ['output_tokens']))
      .toEqual({ inputTokens: 120, outputTokens: 30 });
    expect(providerTokenUsage({ usage: { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 7 } },
      'usage', ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'], ['output_tokens'])).toEqual({ inputTokens: 115, outputTokens: 7 });
    expect(providerTokenUsage({ usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 9, thoughtsTokenCount: 11 } },
      'usageMetadata', ['promptTokenCount'], ['candidatesTokenCount', 'thoughtsTokenCount'])).toEqual({ inputTokens: 50, outputTokens: 20 });
    expect(providerTokenUsage({ prompt_eval_count: 600, eval_count: 40 }, undefined, ['prompt_eval_count'], ['eval_count']))
      .toEqual({ inputTokens: 600, outputTokens: 40 });
    expect(providerTokenUsage({ usage: { prompt_tokens: 'x' } }, 'usage', ['prompt_tokens'], ['completion_tokens'])).toEqual({});
    expect(providerTokenUsage(undefined, 'usage', ['input_tokens'], ['output_tokens'])).toEqual({});
  });
});

describe('failover with routing and budgets', () => {
  it('cools down a missing local model and immediately tries cloud', async () => {
    const accounts = [local('local', 0, { contextTokens: 32_000 }), account('cloud', 1)];
    const failureCodes: string[] = [];
    const model = failover(accounts, {
      local: async () => { throw new AssistantProviderRequestError('Ollama', 404, undefined, 'model missing'); },
      cloud: async () => final
    }, {
      store: { ...store(accounts), recordFailure: async (_, failure) => { failureCodes.push(failure.code); } },
      task: { pluginId: 'official.example', locality: 'local-first' }
    });
    await expect(model.decide(input)).resolves.toEqual(final);
    expect(failureCodes).toEqual(['local_model_unavailable']);
  });

  it('moves to cloud when creating a local client hits its deadline', async () => {
    const accounts = [local('local', 0, { contextTokens: 32_000 }), account('cloud', 1)];
    const model = failover(accounts, {}, {
      task: { pluginId: 'official.example', locality: 'local-first' },
      attemptTimeoutMs: 20,
      createModel: entry => entry.id === 'local' ? new Promise<AssistantModel>(() => {}) : { decide: async () => final }
    });
    await expect(model.decide(input)).resolves.toEqual(final);
    expect(model.usageSummary()?.accounts.map(entry => [entry.accountId, entry.failedCalls])).toEqual([['local', 1], ['cloud', 0]]);
  });

  it('records each call with its account, model and reported tokens', async () => {
    const counters = budget();
    const model = failover([account('a', 0), account('b', 1, { model: 'other' })], {
      a: async () => { throw new AssistantProviderRequestError('OpenAI', 503, undefined, ''); },
      b: async (turn) => { turn.onUsage?.({ inputTokens: 900, outputTokens: 60 }); return final; }
    }, { budget: counters.value });
    await expect(model.decide(input)).resolves.toEqual(final);
    expect(counters.reserved).toEqual(['a', 'b']);
    expect(counters.recorded).toEqual([
      { accountId: 'a', pluginId: 'official.nl-assistant', failed: true, inputTokens: 0, outputTokens: 0 },
      { accountId: 'b', pluginId: 'official.nl-assistant', failed: false, inputTokens: 900, outputTokens: 60 }
    ]);
    expect(model.usageSummary()).toMatchObject({ calls: 2, failedCalls: 1, inputTokens: 900, outputTokens: 60, unreportedCalls: 0,
      accounts: [
        { accountId: 'a', provider: 'openai', model: 'm', locality: 'cloud', calls: 1, failedCalls: 1 },
        { accountId: 'b', provider: 'openai', model: 'other', locality: 'cloud', calls: 1, failedCalls: 0, inputTokens: 900, outputTokens: 60 }
      ] });
  });

  it('never sends a conversation turn to a local account', async () => {
    let called = false;
    const model = failover([local('l', 0)], { l: async () => { called = true; return final; } });
    const error = await model.decide(input).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(AssistantAccountsExhaustedError);
    expect((error as AssistantAccountsExhaustedError).failures).toEqual([{ accountId: 'l', code: 'locality_cloud_required' }]);
    expect(called).toBe(false);
    expect(assistantErrorModelUsage(error)).toMatchObject({ calls: 0, skipped: [{ accountId: 'l', code: 'locality' }] });
  });

  it('stops instead of using the cloud when the scope keeps AI local', async () => {
    let called = false;
    const model = failover([account('c', 0)], { c: async () => { called = true; return final; } },
      { scopeLocality: async () => 'local-only' });
    const error = await model.decide(input).catch((reason: unknown) => reason) as AssistantAccountsExhaustedError;
    expect(error.failures).toEqual([{ accountId: 'c', code: 'locality_local_only' }]);
    expect(called).toBe(false);
  });

  it('fails closed when the scope rule cannot be read', async () => {
    let called = false;
    const model = failover([account('c', 0)], { c: async () => { called = true; return final; } },
      { scopeLocality: async () => { throw new Error('database unavailable'); } });
    await expect(model.decide(input)).rejects.toThrow('database unavailable');
    expect(called).toBe(false);
  });

  it('skips an account that reached its limit and stops at the installation limit', async () => {
    const accountLimit = budget({ blocked: { a: 'account' } });
    const model = failover([account('a', 0), account('b', 1)], { b: async () => final }, { budget: accountLimit.value });
    await expect(model.decide(input)).resolves.toEqual(final);
    expect(accountLimit.reserved).toEqual(['a', 'b']);

    const installationLimit = budget({ blocked: { a: 'installation' } });
    const stopped = failover([account('a', 0), account('b', 1)], { b: async () => final }, { budget: installationLimit.value });
    const error = await stopped.decide(input).catch((reason: unknown) => reason) as AssistantAccountsExhaustedError;
    expect(error.failures).toEqual([{ accountId: 'a', code: 'installation_budget' }]);
    expect(installationLimit.reserved).toEqual(['a']);
  });

  it('calls nothing once this month\'s installation usage is at its limit', async () => {
    const counters = budget({ snapshot: { installation: { limits: { monthlyCallLimit: 5, monthlyTokenLimit: null },
      usage: { calls: 5, failedCalls: 0, inputTokens: 0, outputTokens: 0 } } } });
    const model = failover([account('a', 0)], { a: async () => final }, { budget: counters.value });
    const error = await model.decide(input).catch((reason: unknown) => reason) as AssistantAccountsExhaustedError;
    expect(error.failures).toEqual([{ accountId: 'installation', code: 'installation_budget' }]);
    expect(counters.reserved).toEqual([]);
  });

  it('skips accounts whose snapshot usage already reached their own limit', async () => {
    const counters = budget({ snapshot: { accounts: new Map([['a', { calls: 3, failedCalls: 0, inputTokens: 0, outputTokens: 0 }]]) } });
    const model = failover([account('a', 0, { monthlyCallLimit: 3 }), account('b', 1)], { b: async () => final }, { budget: counters.value });
    await expect(model.decide(input)).resolves.toEqual(final);
    expect(counters.reserved).toEqual(['b']);
    expect(model.usageSummary()?.skipped).toEqual([{ accountId: 'a', code: 'budget' }]);
  });

  it('keeps conversations on the deterministic path when only local accounts are active', async () => {
    const config = assistantConfigSchema.parse({ model: { provider: 'accounts' } });
    await expect(resolveAssistantModelProviderFromSettings(config, store([local('l', 0)]))).resolves.toBe('deterministic');
    await expect(resolveAssistantModelProviderFromSettings(config, store([local('l', 0), account('c', 1)]))).resolves.toBe('accounts');
  });
});

describe('usage summaries', () => {
  it('groups calls by account and model and counts unreported tokens', () => {
    expect(summarizeAssistantModelCalls([])).toBeUndefined();
    expect(summarizeAssistantModelCalls([
      { accountId: 'a', provider: 'openai', model: 'm', locality: 'cloud', ok: true, inputTokens: 10, outputTokens: 2, durationMs: 5 },
      { accountId: 'a', provider: 'openai', model: 'm', locality: 'cloud', ok: true, durationMs: 5 },
      { accountId: 'a', provider: 'openai', model: 'm', locality: 'cloud', ok: false, code: 'http_503', durationMs: 5 }
    ], [{ accountId: 'l', code: 'locality' }, { accountId: 'l', code: 'locality' }])).toEqual({
      calls: 3, failedCalls: 1, inputTokens: 10, outputTokens: 2, unreportedCalls: 1,
      accounts: [{ accountId: 'a', provider: 'openai', model: 'm', locality: 'cloud', calls: 3, failedCalls: 1, inputTokens: 10, outputTokens: 2 }],
      skipped: [{ accountId: 'l', code: 'locality' }]
    });
  });
});

describe('task pass usage audit', () => {
  const pending = { actorIdentityId: 'requester', scopeId: 'scope-1', chatSurface: 'private', invocation: 'direct', message: { id: 'msg-1' } };
  it('records the accounts, models and tokens one worker pass used, and nothing when it called no model', async () => {
    const { recordAssistantTaskPassUsage } = await import('../.cache/official-plugin-tests/legacy-assistant/commands');
    const records: unknown[] = [];
    const audit = { record: async (entry: unknown) => { records.push(entry); } };
    const usage = summarizeAssistantModelCalls([{ accountId: 'a', provider: 'openai', model: 'm', locality: 'cloud', ok: true,
      inputTokens: 21460, outputTokens: 38, durationMs: 900 }])!;
    await recordAssistantTaskPassUsage({ audit, model: { decide: async () => final, usageSummary: () => usage }, outcome: 'final', workflowId: 'wf-1', pending });
    await recordAssistantTaskPassUsage({ audit, model: { decide: async () => final, usageSummary: () => undefined }, outcome: 'final', workflowId: 'wf-1', pending });
    const exhausted = new AssistantAccountsExhaustedError([{ accountId: 'c', code: 'locality_local_only' }],
      summarizeAssistantModelCalls([], [{ accountId: 'c', code: 'locality' }]));
    await recordAssistantTaskPassUsage({ audit, model: undefined, error: exhausted, outcome: 'failed', workflowId: 'wf-2', pending });
    expect(records).toEqual([
      { action: 'assistant.task.model', actorIdentityId: 'requester', scopeId: 'scope-1', targetJson: { workflowId: 'wf-1', inputMessageId: 'msg-1' },
        metadataJson: { outcome: 'final', chatSurface: 'private', invocation: 'direct', model: usage } },
      { action: 'assistant.task.model', actorIdentityId: 'requester', scopeId: 'scope-1', targetJson: { workflowId: 'wf-2', inputMessageId: 'msg-1' },
        metadataJson: { outcome: 'failed', chatSurface: 'private', invocation: 'direct', model: expect.objectContaining({ calls: 0, skipped: [{ accountId: 'c', code: 'locality' }] }) } }
    ]);
  });

  it('never fails the pass when the audit write fails', async () => {
    const { recordAssistantTaskPassUsage } = await import('../.cache/official-plugin-tests/legacy-assistant/commands');
    const usage = summarizeAssistantModelCalls([{ accountId: 'a', provider: 'openai', model: 'm', locality: 'cloud', ok: true, durationMs: 1 }])!;
    await expect(recordAssistantTaskPassUsage({ audit: { record: async () => { throw new Error('db down'); } },
      model: { decide: async () => final, usageSummary: () => usage }, outcome: 'final', workflowId: 'wf-3', pending })).resolves.toBeUndefined();
  });
});
