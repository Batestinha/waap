import { AI_MODEL_TIERS, type AiModelTier, type PluginAiTask } from '../../../packages/plugin-sdk/src/ai';

export const conversationTask = { id: 'reply', operation: 'text', requirement: 'optional', tier: 'balanced',
  descriptionKey: 'official.nl-assistant.help.ask.summary' } as const satisfies PluginAiTask;
export const humourTask = { id: 'classify-humour', operation: 'structured', requirement: 'optional', tier: 'fast',
  descriptionKey: 'official.nl-assistant.ai.humour' } as const satisfies PluginAiTask;
export const translationTask = { id: 'translate', operation: 'translation', requirement: 'optional', tier: 'fast',
  descriptionKey: 'core.ai.translate' } as const satisfies PluginAiTask;

export interface TierModels {
  model: string;
  fastModel?: string | null | undefined;
  frontierModel?: string | null | undefined;
  balancedTierEnabled?: boolean | undefined;
  baseModel?: string | undefined;
  modelCooldowns?: unknown;
  cooldownUntil?: Date | null | undefined;
}

export function tierModels(account: TierModels): Record<AiModelTier, string | null> {
  return { fast: account.fastModel || null, balanced: account.balancedTierEnabled === false ? null : account.model,
    frontier: account.frontierModel || null };
}

export function modelCandidates<T extends TierModels>(account: T, minimum: AiModelTier) {
  const models = tierModels(account);
  const seen = new Set<string>();
  const result: Array<T & { servedTier: AiModelTier }> = [];
  for (const tier of AI_MODEL_TIERS.slice(AI_MODEL_TIERS.indexOf(minimum))) {
    const model = models[tier];
    if (!model || seen.has(model)) continue;
    seen.add(model);
    const candidate = { ...account, model, baseModel: account.model, servedTier: tier };
    const cooldowns = account.modelCooldowns;
    if (cooldowns && typeof cooldowns === 'object' && Object.hasOwn(cooldowns, model)) {
      const ms = Date.parse(String((cooldowns as Record<string, unknown>)[model]));
      if (ms > (account.cooldownUntil?.getTime() ?? 0)) candidate.cooldownUntil = new Date(ms);
    }
    // Gemini's explicit generateContent URL carries the selected model in its path.
    if (model !== account.model && 'provider' in candidate && candidate.provider === 'google' &&
      'endpoint' in candidate && typeof candidate.endpoint === 'string') {
      candidate.endpoint = candidate.endpoint.replace(/(\/models\/)[^/?#:]+(:generateContent)(?=[?#]|$)/, '$1' + encodeURIComponent(model) + '$2');
    }
    result.push(candidate);
  }
  return result;
}

// Preference lists are matched against the authenticated account catalog. Unknown IDs remain selectable manually.
const known: Record<string, { fast: string[]; frontier: string[] }> = {
  openai: { fast: ['gpt-6.2-luna', 'gpt-6-luna', 'gpt-5.4-mini', 'gpt-5-mini', 'gpt-4.1-mini'],
    frontier: ['gpt-6.2-astra', 'gpt-6-astra', 'gpt-5.5-pro', 'gpt-5.4-pro'] },
  anthropic: { fast: ['claude-haiku-5-5', 'claude-haiku-4-5', 'claude-haiku-4-5-20251001'],
    frontier: ['claude-opus-5-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6'] },
  google: { fast: ['gemini-3-flash-preview', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'],
    frontier: ['gemini-3.1-pro-preview', 'gemini-3-pro-preview', 'gemini-2.5-pro'] }
};

export function knownTierModel(provider: string, tier: 'fast' | 'frontier', ids: Set<string>): string | undefined {
  const ranked = provider === 'openrouter'
    ? Object.entries(known).flatMap(([vendor, tiers]) => tiers[tier].map(id => vendor + '/' + id))
    : known[provider]?.[tier] ?? [];
  return ranked.find(id => ids.has(id));
}
