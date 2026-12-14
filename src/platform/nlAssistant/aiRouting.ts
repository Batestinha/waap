import { AI_MODEL_TIERS, type AiModelTier, type PluginAiReasoning } from '../../../packages/plugin-sdk/src/ai';
import { conversationTask, modelCandidates, type TierModels, type AppliedProfile, type ModelSelection } from './modelTiers';
import type { WireEffort } from './modelCatalog';
import type { Prisma, PrismaClient } from '@prisma/client';
import { usableProfileWhere } from '../governance/units/sharedProfiles';

/** Ollama's default endpoint. Kept here so scopes and the console can use the router without the model layer; a test pins it to the model's. */
export const DEFAULT_OLLAMA_CHAT_ENDPOINT = 'http://localhost:11434/api/chat';

/** Where an account runs: on this host or its private network, or with a cloud provider. */
export type AssistantAccountLocality = 'local' | 'cloud';
/** Where a task may run. `local-first` prefers ready local accounts. */
export type AssistantTaskLocality = 'local-only' | 'cloud-required' | 'local-first';
export const ASSISTANT_SCOPE_LOCALITIES = ['any', 'local-only'] as const;
/** A scope's rule. `local-only` overrides every task's own locality, in the scope and its children. */
export type AssistantScopeLocality = typeof ASSISTANT_SCOPE_LOCALITIES[number];

export interface AssistantTask {
  /** The feature charged for the call: a plugin ID or a core feature ID. */
  pluginId: string;
  locality: AssistantTaskLocality;
  id?: string | undefined;
  tier?: AiModelTier | undefined;
  reasoning?: PluginAiReasoning | undefined;
}

/** Conversation prompts are too large for the local models this host can run. */
export const ASSISTANT_CONVERSATION_TASK: AssistantTask = { ...conversationTask, pluginId: 'official.nl-assistant', locality: 'cloud-required' };

export const DEFAULT_LOCAL_CONTEXT_TOKENS = 2048;
export const DEFAULT_CLOUD_CONTEXT_TOKENS = 128_000;
/** Room kept for a conversation turn's reply. */
export const ASSISTANT_TURN_OUTPUT_TOKENS = 1024;

const LOCAL_MODEL_HOSTS = new Set(['localhost', '[::1]', 'ollama', 'wabp-ollama', 'host.docker.internal']);

/** Named local hosts and private IPv4 ranges. A public name never counts, even when it resolves privately. */
export function isPrivateModelHost(host: string): boolean {
  if (LOCAL_MODEL_HOSTS.has(host)) return true;
  if (!/^(?:\d{1,3}\.){3}\d{1,3}$/u.test(host)) return false;
  const [first, second] = host.split('.').map(Number);
  if (first === undefined || second === undefined) return false;
  return first === 10 || first === 127 || (first === 192 && second === 168) ||
    (first === 172 && second >= 16 && second <= 31) || (first === 100 && second >= 64 && second <= 127);
}

export interface AssistantLocalityInput {
  provider: string;
  accessType: string;
  endpoint: string | null;
  model: string;
}

/** Only a self-hosted Ollama API on this host or a private network keeps data local. */
export function assistantAccountLocality(account: AssistantLocalityInput): AssistantAccountLocality {
  if (account.provider !== 'ollama' || account.accessType !== 'api') return 'cloud';
  let endpoint: URL;
  try { endpoint = new URL(account.endpoint || DEFAULT_OLLAMA_CHAT_ENDPOINT); } catch { return 'cloud'; }
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) return 'cloud';
  // Ollama's cloud models run remotely even through a local server.
  if (/(?:^|[:/-])cloud(?:$|[:/-])/iu.test(account.model) || account.model.includes('/')) return 'cloud';
  return isPrivateModelHost(endpoint.hostname) ? 'local' : 'cloud';
}

export function assistantAccountContextTokens(account: AssistantLocalityInput & { contextTokens?: number | null | undefined }): number {
  return account.contextTokens ?? (assistantAccountLocality(account) === 'local' ? DEFAULT_LOCAL_CONTEXT_TOKENS : DEFAULT_CLOUD_CONTEXT_TOKENS);
}

/** Deliberately high, at three characters a token, so a tight local context is never overrun. */
export function estimatePromptTokens(characters: number): number {
  return Math.ceil(Math.max(0, characters) / 3);
}

export interface AssistantUsageTotals {
  calls: number;
  tokens: number;
}

export interface AssistantRoutingAccount extends AssistantLocalityInput, Omit<TierModels, keyof AssistantLocalityInput> {
  id: string;
  enabled: boolean;
  health: string;
  position: number;
  cooldownUntil: Date | null;
  contextTokens?: number | null | undefined;
  monthlyCallLimit?: number | null | undefined;
  monthlyTokenLimit?: number | null | undefined;
}

export function assistantAccountIsCooling(account: Pick<AssistantRoutingAccount, 'cooldownUntil'>, now: Date): boolean {
  return account.cooldownUntil !== null && account.cooldownUntil > now;
}

export type AssistantRouteSkipCode = 'locality' | 'context' | 'budget' | 'deadline';
export interface AssistantRouteSkip { accountId: string; code: AssistantRouteSkipCode; preferred?: boolean }

export function monthlyLimitReached(limits: { monthlyCallLimit?: number | null | undefined; monthlyTokenLimit?: number | null | undefined },
  usage: AssistantUsageTotals | undefined): boolean {
  const calls = usage?.calls ?? 0;
  const tokens = usage?.tokens ?? 0;
  return (limits.monthlyCallLimit != null && calls >= limits.monthlyCallLimit) ||
    (limits.monthlyTokenLimit != null && tokens >= limits.monthlyTokenLimit);
}

/**
 * Chooses and orders the accounts one model call may use. The scope's rule wins over the task's;
 * ready accounts go before cooling-down accounts, and each tier retains task preference.
 */
export function planAssistantRoute<T extends AssistantRoutingAccount>(input: {
  accounts: T[];
  now: Date;
  task: AssistantTaskLocality;
  scope: AssistantScopeLocality;
  promptTokens: number;
  outputTokens: number;
  tier?: AiModelTier | undefined;
  selection?: ModelSelection | undefined;
  deadlineMs?: number | undefined;
  eligible?: ((account: T & AppliedProfile) => boolean) | undefined;
  usage?: ((accountId: string) => AssistantUsageTotals | undefined) | undefined;
}): { attempts: Array<T & AppliedProfile>; skipped: AssistantRouteSkip[]; locality: AssistantTaskLocality } {
  const locality: AssistantTaskLocality = input.scope === 'local-only' ? 'local-only' : input.task;
  const skipped: AssistantRouteSkip[] = [];
  const usable = input.accounts
    .filter((account) => account.enabled && account.health !== 'needs_sign_in')
    .sort((left, right) => left.position - right.position)
    .flatMap(account => modelCandidates(account, input.tier ?? 'balanced', input.selection))
    .filter(account => !input.eligible || input.eligible(account))
    .filter((account) => {
      const kind = assistantAccountLocality(account);
      const preferredEffort = input.selection?.preferred && account.preferenceDistance === 0 ? { preferred: true } : {};
      if ((locality === 'local-only' && kind !== 'local') || (locality === 'cloud-required' && kind !== 'cloud')) {
        skipped.push({ accountId: account.id, code: 'locality', ...preferredEffort });
        return false;
      }
      if (input.promptTokens + input.outputTokens > assistantAccountContextTokens(account)) {
        skipped.push({ accountId: account.id, code: 'context', ...preferredEffort });
        return false;
      }
      if (input.deadlineMs !== undefined && (account.grade?.latencyMs ?? 0) > input.deadlineMs) {
        skipped.push({ accountId: account.id, code: 'deadline', ...preferredEffort });
        return false;
      }
      if (monthlyLimitReached(account, input.usage?.(account.id))) {
        skipped.push({ accountId: account.id, code: 'budget', ...preferredEffort });
        return false;
      }
      return true;
    });
  const preferred = locality === 'local-first'
    ? [...usable.filter((account) => assistantAccountLocality(account) === 'local'),
      ...usable.filter((account) => assistantAccountLocality(account) === 'cloud')]
    : usable;
  const cooling = (account: T) => assistantAccountIsCooling(account, input.now);
  // Compare prices only when the entire peer group is priced. Pairwise mixing price and operator
  // order for unpriced subscriptions would make the comparator non-transitive.
  const key = (a: T & AppliedProfile) => [cooling(a), a.servedTier, a.preferenceDistance, a.preferredModel,
    locality === 'local-first' && assistantAccountLocality(a) === 'local'].join('/');
  const costs = new Map<T & AppliedProfile, number>();
  const unpriced = new Set<string>();
  for (const a of preferred) {
    const inputRate = a.catalogModel?.inputPrice ?? a.grade?.inputPrice;
    const outputRate = a.catalogModel?.outputPrice ?? a.grade?.outputPrice;
    if (inputRate === undefined || outputRate === undefined) unpriced.add(key(a));
    else costs.set(a, (input.promptTokens * inputRate + input.outputTokens * outputRate) / (a.grade?.successRate || 1));
  }
  const attempts = preferred.sort((a, b) => Number(cooling(a)) - Number(cooling(b))
    || AI_MODEL_TIERS.indexOf(a.servedTier) - AI_MODEL_TIERS.indexOf(b.servedTier)
    || a.preferenceDistance - b.preferenceDistance
    || Number(b.preferredModel) - Number(a.preferredModel)
    || (locality === 'local-first' ? Number(assistantAccountLocality(b) === 'local') - Number(assistantAccountLocality(a) === 'local') : 0)
    || (unpriced.has(key(a)) ? a.position - b.position : (costs.get(a)! - costs.get(b)!))
    || (a.grade?.latencyMs ?? Infinity) - (b.grade?.latencyMs ?? Infinity)
    || a.position - b.position);
  return { attempts, skipped, locality };
}

const MAX_SCOPE_DEPTH = 16;

/** A scope keeps AI local when it or any ancestor says so. Read errors propagate, so nothing reaches the cloud unchecked. */
export async function resolveAssistantScopeLocality(db: PrismaClient | Prisma.TransactionClient,
  scopeId: string | null | undefined, accountId?: string): Promise<AssistantScopeLocality> {
  if (!scopeId) return 'any';
  const own = await profileChainLocality(db, scopeId, accountId);
  if (own) return own;
  // 12-14: a plugin's scope id is its unit's. A unit made from a release-A profile shares that profile's id (found
  // above); any other unit has no profile row, so the rule comes from the profiles linked to its chats, the strictest
  // winning: a profile can only keep AI local, never let it out.
  const chats = await db.unitChat.findMany({ where: { unitId: scopeId }, select: { chatId: true } });
  const groups = chats.length === 0 ? [] : await db.groupRegistry.findMany({
    where: { chatId: { in: chats.map((chat) => chat.chatId) } },
    select: { chatProfiles: { select: { botProfileId: true } } }
  });
  const profileIds = [...new Set(groups.flatMap((group) => group.chatProfiles.map((link) => link.botProfileId)))].sort();
  let found = false;
  for (const profileId of profileIds) {
    const locality = await profileChainLocality(db, profileId, accountId);
    if (locality === 'local-only') return 'local-only';
    if (locality) found = true;
  }
  if (!found) throw new Error('AI scope is unavailable.');
  return 'any';
}

/** The AI rule along one profile's ancestors; null when the profile is not one this bot may use. */
async function profileChainLocality(db: PrismaClient | Prisma.TransactionClient, profileId: string,
  accountId: string | undefined): Promise<AssistantScopeLocality | null> {
  const seen = new Set<string>();
  let current: string | null = profileId;
  // Bot Profiles v2: a bot may use any profile of the shared library (not another bot's own defaults). Its ancestors
  // are read whoever owns them: a parent can only keep AI local, never let it out.
  while (current && !seen.has(current) && seen.size < MAX_SCOPE_DEPTH) {
    seen.add(current);
    const scope: { parentScopeId: string | null; assistantAiPolicy: { locality: string } | null } | null = await db.botProfile.findUnique({
      where: { id: current, ...(accountId && seen.size === 1 ? usableProfileWhere(accountId) : {}) },
      select: { parentScopeId: true, assistantAiPolicy: { select: { locality: true } } }
    });
    if (!scope) {
      if (seen.size === 1) return null;
      throw new Error('AI scope is unavailable.');
    }
    if (scope.assistantAiPolicy?.locality === 'local-only') return 'local-only';
    current = scope.parentScopeId;
  }
  if (current) throw new Error('Incomplete AI scope hierarchy.');
  return 'any';
}

/** One provider call, for the interaction audit and the monthly counters. */
export interface AssistantModelCallRecord {
  accountId: string;
  provider: string;
  model: string;
  locality: AssistantAccountLocality;
  ok: boolean;
  effort?: WireEffort | undefined;
  servedTier?: AiModelTier | undefined;
  code?: string | undefined;
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  durationMs: number;
}

export interface AssistantModelUsageSummary {
  calls: number;
  failedCalls: number;
  inputTokens: number;
  outputTokens: number;
  /** Tokens are unknown when a provider does not report them. */
  unreportedCalls: number;
  accounts: Array<{ accountId: string; provider: string; model: string; locality: AssistantAccountLocality; effort?: WireEffort; servedTier?: AiModelTier;
    calls: number; failedCalls: number; inputTokens: number; outputTokens: number }>;
  skipped?: AssistantRouteSkip[] | undefined;
}

export function summarizeAssistantModelCalls(calls: AssistantModelCallRecord[], skipped: AssistantRouteSkip[] = []): AssistantModelUsageSummary | undefined {
  if (!calls.length && !skipped.length) return undefined;
  const accounts = new Map<string, AssistantModelUsageSummary['accounts'][number]>();
  let unreportedCalls = 0;
  for (const call of calls) {
    const key = JSON.stringify([call.accountId, call.model, call.effort, call.servedTier]);
    const entry = accounts.get(key) ?? { accountId: call.accountId, provider: call.provider, model: call.model, locality: call.locality,
      ...(call.effort && { effort: call.effort }), ...(call.servedTier && { servedTier: call.servedTier }),
      calls: 0, failedCalls: 0, inputTokens: 0, outputTokens: 0 };
    entry.calls += 1;
    if (!call.ok) entry.failedCalls += 1;
    entry.inputTokens += call.inputTokens ?? 0;
    entry.outputTokens += call.outputTokens ?? 0;
    if (call.ok && call.inputTokens === undefined && call.outputTokens === undefined) unreportedCalls += 1;
    accounts.set(key, entry);
  }
  const list = [...accounts.values()];
  const unique = new Map(skipped.map((skip) => [`${skip.accountId}\u0000${skip.code}`, skip]));
  return {
    calls: calls.length,
    failedCalls: calls.filter((call) => !call.ok).length,
    inputTokens: list.reduce((sum, entry) => sum + entry.inputTokens, 0),
    outputTokens: list.reduce((sum, entry) => sum + entry.outputTokens, 0),
    unreportedCalls,
    accounts: list,
    ...(unique.size ? { skipped: [...unique.values()] } : {})
  };
}
