import { describe, expect, it } from 'vitest';
import { validatePluginAiTasks } from '../packages/plugin-sdk/src/ai';
import { modelCandidates, knownTierModel } from '../src/platform/nlAssistant/modelTiers';
import { planAssistantRoute } from '../src/platform/nlAssistant/aiRouting';

const task = { id: 'summarize', descriptionKey: 'example.notes.summary', operation: 'text', requirement: 'required', tier: 'fast' };
const now = new Date();
const cloud = { id: 'first', provider: 'openai', accessType: 'api', model: 'general', fastModel: 'quick', frontierModel: 'deep',
  position: 0, health: 'ready', enabled: true, cooldownUntil: null, endpoint: null };
const local = { ...cloud, id: 'second', provider: 'ollama', position: 1, cooldownUntil: new Date(+now + 10_000) };

describe('named plugin task routing', () => {
  it('checks declarations, duplicate IDs and localized descriptions in the owning namespace', () => {
    expect(() => validatePluginAiTasks(undefined, 'example.notes')).not.toThrow();
    expect(() => validatePluginAiTasks([task], 'example.notes')).not.toThrow();
    for (const declarations of [[task, task], [{ ...task, tier: 'largest' }], [{ ...task, descriptionKey: 'other.x' }]]) {
      expect(() => validatePluginAiTasks(declarations, 'example.notes')).toThrow();
    }
  });
  it('validates portable effort bounds and the minimum host version', () => {
    const validate = (reasoning: unknown, range: string) => validatePluginAiTasks([{ ...task, reasoning }], 'example.notes', range);
    expect(() => validate({ minimum: 'medium', preferred: 'high' }, '^0.3.60')).not.toThrow();
    for (const range of ['^0.3.59', '*', '>=0.2.0']) expect(() => validate({ minimum: 'high' }, range)).toThrow();
    for (const reasoning of [{}, { minimum: 'max' }, { minimum: 'high', preferred: 'low' }]) {
      expect(() => validate(reasoning, '^0.3.60')).toThrow();
    }
  });
  it('orders ready accounts by requested tier and tries each account and model once', () => {
    const input = { accounts: [local, cloud], now, task: 'local-first' as const, scope: 'any' as const, promptTokens: 10, outputTokens: 32 };
    expect(planAssistantRoute({ ...input, tier: 'fast' }).attempts.map(row => row.id + '/' + row.model)).toEqual([
      'first/quick', 'first/general', 'first/deep', 'second/quick', 'second/general', 'second/deep']);
    expect(planAssistantRoute({ ...input, tier: 'frontier', scope: 'local-only' }).attempts.map(row => row.model)).toEqual(['deep']);
    expect(modelCandidates({ ...cloud, fastModel: cloud.model, frontierModel: cloud.model }, 'fast')).toHaveLength(1);
    expect(modelCandidates({ ...cloud, frontierModel: '', balancedTierEnabled: false }, 'balanced')).toEqual([]);
  });
  it('filters effective models before choosing a tier and only auto-fills confirmed known IDs', () => {
    const ids = new Set(['other', 'gpt-5.4-pro']);
    expect(knownTierModel('openai', 'frontier', ids)).toBe('gpt-5.4-pro');
    expect(knownTierModel('openai', 'fast', ids)).toBeUndefined();
    const picked = planAssistantRoute({ accounts: [cloud], now, task: 'local-first', scope: 'any', tier: 'fast',
      promptTokens: 12, outputTokens: 32, eligible: a => a.model === 'general' });
    expect(picked.attempts.map(a => [a.model, a.servedTier])).toEqual([['general', 'balanced']]);
    expect(modelCandidates({ ...cloud, provider: 'google', endpoint: 'https://gemini.test/v1/models/general:generateContent' }, 'fast')[0]?.endpoint)
      .toBe('https://gemini.test/v1/models/quick:generateContent');
  });
});
