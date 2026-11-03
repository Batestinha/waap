import { describe, expect, it, vi } from 'vitest';
import {
  AssistantAccountsExhaustedError,
  AssistantProviderRequestError,
  AssistantSubscriptionError,
  FailoverAssistantModel,
  assistantFailureUpdate,
  classifyAssistantFailure,
  orderAssistantAttempts,
  type AssistantAccountRecord,
  type AssistantAccountRouteStore,
  type AssistantModel,
  type AssistantModelInput
} from '../src/platform/nlAssistant';
import { assistantConfigSchema } from '../src/platform/nlAssistant/config';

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
