import { AI_MODEL_TIERS, AI_REASONING_LEVELS, type AiModelTier, type PluginAiReasoning, type PluginAiTask } from '../../../packages/plugin-sdk/src/ai';
import { effortLevel, legacyStructuredEffort, readGrades, readInventory, referenceGrades, supportedWireEffort,
  type CatalogModel, type ModelGrade, type WireEffort } from './modelCatalog';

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
  preferBaseModel?: boolean | undefined;
  baseModel?: string | undefined;
  provider?: string;
  accessType?: string;
  endpoint?: string | null;
  reasoningEffort?: string | null | undefined;
  contextTokens?: number | null | undefined;
  modelInventory?: unknown;
  modelGrades?: unknown;
  modelCooldowns?: unknown;
  cooldownUntil?: Date | null | undefined;
}

export function tierModels(account: TierModels): Record<AiModelTier, string | null> {
  return { fast: account.fastModel || null, balanced: account.balancedTierEnabled === false || account.preferBaseModel === false ? null : account.model,
    frontier: account.frontierModel || null };
}

export interface ModelSelection extends PluginAiReasoning {
  conversation?: boolean | undefined;
  hint?: string | undefined;
}

export interface AppliedProfile {
  servedTier: AiModelTier;
  selectedEffort: WireEffort;
  effectiveLevel: ReturnType<typeof effortLevel>;
  preferenceDistance: number;
  preferredModel: boolean;
  selectedBy: 'operator' | 'benchmark' | 'legacy';
  grade?: ModelGrade;
  catalogModel?: CatalogModel;
}

export function modelCandidates<T extends TierModels>(account: T, minimum: AiModelTier, selection: ModelSelection = {}) {
  const slots = tierModels(account);
  const inventory = readInventory(account.modelInventory);
  const confirmed = inventory && inventory.source !== 'suggested';
  const options = new Map((confirmed ? inventory.models : []).map(row => [row.id, row]));
  const ids = new Set([...Object.values(slots).filter((id): id is string => Boolean(id)), ...options.keys()]);
  const provider = account.provider ?? '', access = account.accessType ?? 'api';
  const grades = [...referenceGrades(provider, access, account.endpoint), ...readGrades(account.modelGrades)];
  const result: Array<T & AppliedProfile> = [];
  for (const model of ids) {
    const option = options.get(model);
    if (confirmed && !inventory.partial && !option || provider === 'ollama' && 'modelInventory' in account && !option) continue;
    if (option?.revision && grades.some(g => g.model === model && g.revision && g.revision !== option.revision)
      && !grades.some(g => g.model === model && g.revision === option.revision)) continue;
    const assignments = AI_MODEL_TIERS.filter(t => slots[t] === model);
    // A duplicated legacy assignment can serve all its previous callers by promotion.
    const legacyTier = assignments.at(-1);
    const byEffort = new Map(grades.filter(g => g.model === model && g.revision === option?.revision).map(g => [g.effort, g]));
    const legacy = legacyStructuredEffort({ ...account, model });
    const supported = new Set<WireEffort>();
    if (supportedWireEffort(provider, access, 'default')) supported.add('default');
    for (const e of [...(option?.efforts ?? []), ...byEffort.keys()]) {
      if (supportedWireEffort(provider, access, e)) supported.add(e);
    }
    const fixed = account.reasoningEffort && account.reasoningEffort !== 'auto' ? account.reasoningEffort : undefined;
    const efforts = new Set<WireEffort>(byEffort.keys());
    // Honor existing explicit controls on legacy models. A declared minimum still needs independently verified support.
    if (!byEffort.size && legacyTier && fixed && supportedWireEffort(provider, access, fixed) &&
        (!option?.efforts || option.efforts.includes(fixed))) efforts.add(fixed);
    // Unmeasured, previously configured accounts retain their operator assignment.
    if (!byEffort.size && legacyTier) {
      efforts.add(selection.conversation ? (access === 'subscription' ? 'medium' : 'default') : legacy);
      for (const e of supported) {
        if (selection.minimum || selection.preferred || selection.hint || account.reasoningEffort) efforts.add(e);
      }
    }
    for (const effort of efforts) {
      if (!supportedWireEffort(provider, access, effort)) continue;
      const grade = byEffort.get(effort);
      const tier = grade ? grade.tier : legacyTier;
      if (!tier || AI_MODEL_TIERS.indexOf(tier) < AI_MODEL_TIERS.indexOf(minimum)) continue;
      if (tier === 'fast' && account.fastModel === '' || tier === 'balanced' && account.balancedTierEnabled === false ||
        tier === 'frontier' && account.frontierModel === '') continue;
      if (fixed && effort !== fixed && !(effort === 'default' && option?.defaultEffort === fixed)) continue;
      const level = effortLevel(effort, option?.defaultEffort);
      const levelIndex = level ? AI_REASONING_LEVELS.indexOf(level) : -1;
      if (selection.minimum && (levelIndex < AI_REASONING_LEVELS.indexOf(selection.minimum) || !supported.has(effort))) continue;
      const preferred = selection.preferred ?? selection.hint;
      const preferenceDistance = preferred ? (effort === preferred || level === preferred ? 0 : levelIndex < 0 ? 4 :
        Math.abs(levelIndex - AI_REASONING_LEVELS.indexOf(effortLevel(preferred as WireEffort) ?? 'medium')) + 1) : 0;
      const candidate = { ...account, model, baseModel: account.model, servedTier: tier, selectedEffort: effort, effectiveLevel: level,
        preferenceDistance, preferredModel: slots[tier] === model, selectedBy: grade?.source ?? 'legacy' as const, ...(grade && { grade }), ...(option && { catalogModel: option }) };
      if (option?.contextTokens) candidate.contextTokens = Math.min(account.contextTokens ?? Infinity, option.contextTokens);
      const cooldowns = account.modelCooldowns;
      if (cooldowns && typeof cooldowns === 'object' && Object.hasOwn(cooldowns, model)) {
        const ms = Date.parse(String((cooldowns as Record<string, unknown>)[model]));
        if (ms > (account.cooldownUntil?.getTime() ?? 0)) candidate.cooldownUntil = new Date(ms);
      }
      if (model !== account.model && provider === 'google' && candidate.endpoint) {
        candidate.endpoint = candidate.endpoint.replace(/(\/models\/)[^/?#:]+(:generateContent)(?=[?#]|$)/, '$1' + encodeURIComponent(model) + '$2');
      }
      result.push(candidate);
    }
  }
  return result;
}
