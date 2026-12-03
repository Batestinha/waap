import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { planAssistantRoute } from '../src/platform/nlAssistant/aiRouting';
import { FailoverAssistantModel, type AssistantAccountRecord } from '../src/platform/nlAssistant/accounts';
import { OpenAiAssistantModel, type AssistantModelInput } from '../src/platform/nlAssistant/model';
import type { ModelGrade } from '../src/platform/nlAssistant/modelCatalog';
import { translationApproved } from '../src/platform/i18n/routedTranslation';

const now = new Date('2026-12-03T00:00:00Z');
const grade = (effort: ModelGrade['effort'], tier: ModelGrade['tier'], latencyMs = 100): ModelGrade => ({
  model: 'test-model', source: 'benchmark', version: 'test', measuredAt: now.toISOString(), effort, tier, latencyMs
});
const account = (grades: ModelGrade[]): AssistantAccountRecord => ({ id: 'key', label: 'API', provider: 'openai', accessType: 'api', enabled: true,
  model: 'old', endpoint: null, cooldownUntil: null, position: 0, health: 'ready', encryptedCredential: 'test', consecutiveFailures: 0,
  modelInventory: { source: 'provider', models: [{ id: 'test-model', label: 'Test' }] }, modelGrades: grades });
const base = { now, scope: 'any' as const, task: 'local-first' as const, tier: 'balanced' as const, promptTokens: 10, outputTokens: 32 };
const options = { minimum: 'medium' as const, preferred: 'high' as const };

describe('qualified model and effort routing', () => {
  it('uses the lowest ready tier meeting both minima, preference, and deadline', () => {
    const key = account([grade('default', 'balanced'), grade('medium', 'balanced'), grade('high', 'balanced', 900)]);
    const plan = planAssistantRoute({ ...base, accounts: [key], selection: options, deadlineMs: 200 });
    expect(plan.attempts.map(c => c.selectedEffort)).toEqual(['medium']);
    expect(plan.skipped).toContainEqual({ accountId: key.id, code: 'deadline', preferred: true });
    expect(planAssistantRoute({ ...base, accounts: [key], selection: options }).attempts.map(c => c.selectedEffort)).toEqual(['high', 'medium']);
    expect(planAssistantRoute({ ...base, accounts: [key], selection: { minimum: 'high' }, deadlineMs: 200 }).attempts).toEqual([]);
    expect(planAssistantRoute({ ...base, tier: 'frontier', accounts: [key] }).attempts).toEqual([]);
  });

  it('promotes only to qualified configurations, uses comparable prices, and excludes unconfirmed models', () => {
    const key = account([grade('high', 'frontier'), grade('default', 'balanced')]);
    const cheaper = { ...key, id: 'second', position: 1, modelGrades: [{ ...grade('default', 'balanced'), inputPrice: 1, outputPrice: 1 }] };
    const expensive = { ...key, modelGrades: [{ ...grade('default', 'balanced'), inputPrice: 10, outputPrice: 10 }] };
    expect(planAssistantRoute({ ...base, accounts: [expensive, cheaper] }).attempts.map(c => c.id)).toEqual(['second', 'key']);
    expect(planAssistantRoute({ ...base, accounts: [key], selection: { minimum: 'high' } }).attempts[0]?.servedTier).toBe('frontier');
    const absentLocal = { ...key, id: 'missing', provider: 'ollama' as const, modelInventory: null };
    expect(planAssistantRoute({ ...base, accounts: [absentLocal, key] }).attempts.every(c => c.id === 'key')).toBe(true);
    expect(planAssistantRoute({ ...base, scope: 'local-only', accounts: [absentLocal, key] }).attempts).toEqual([]);
    const gone = { ...key, modelInventory: { source: 'provider', models: [] } };
    expect(planAssistantRoute({ ...base, accounts: [gone] }).attempts).toEqual([]);
  });

  it('sends the selected effort on every attempt, including failover after provider rejection', async () => {
    const key = account([grade('high', 'balanced'), grade('medium', 'balanced'), grade('default', 'balanced')]);
    const sent: string[] = [];
    const fetchFn: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      sent.push(body.reasoning?.effort ?? 'default');
      return body.reasoning?.effort === 'high' ? Response.json({ error: { param: 'reasoning.effort' } }, { status: 400 })
        : Response.json({ output_text: '{"text":"ok"}' });
    };
    const store = { listActive: async () => [key], recordSuccess: vi.fn(async () => {}), recordFailure: vi.fn(async () => {}) };
    const router = new FailoverAssistantModel({ store, createModel: candidate => new OpenAiAssistantModel({ apiKey: 'fixture', model: candidate.model, fetchFn }),
      task: { pluginId: 'example.notes', locality: 'local-first', tier: 'balanced', reasoning: options }, attemptTimeoutMs: 2000 });
    await expect(router.structured({ system: 'Extract', data: 'think carefully', schema: {}, inputBytes: 4096, outputTokens: 32 }, () => true, text => JSON.parse(text))).resolves.toEqual({ text: 'ok' });
    expect(sent).toEqual(['high', 'medium']);
    expect(router.usageSummary()?.accounts.map(a => a.effort)).toEqual(sent);
  });

  it('uses conversation history for auto effort without changing the minimum tier', async () => {
    const key = account([grade('low', 'fast'), grade('medium', 'balanced'), grade('high', 'balanced')]);
    const sent: string[] = [];
    const router = new FailoverAssistantModel({ store: { listActive: async () => [key], recordSuccess: vi.fn(async () => {}), recordFailure: vi.fn(async () => {}) },
      reasoningMode: 'auto', attemptTimeoutMs: 2000, createModel: () => ({ decide: async input => { sent.push(input.selectedEffort!); return {}; } }) });
    await router.decide({ question: 'Compare the options and evaluate their risks', tools: [], history: [], context: {} } as unknown as AssistantModelInput);
    expect(sent).toEqual(['high']);
  });

  it('carries v1 translation approval only to the same historical provider setting', () => {
    const model = { provider: 'openai', accessType: 'api', model: 'gpt-6.1-sol', endpoint: null };
    const old = createHash('sha256').update(JSON.stringify([model.provider, model.accessType, model.model, null])).digest('hex');
    expect(translationApproved(new Set([old]), { ...model, selectedEffort: 'default' })).toBe(true);
    expect(translationApproved(new Set([old]), { ...model, selectedEffort: 'medium' })).toBe(false);
  });
});
