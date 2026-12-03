import type { ModelSelection } from './modelTiers';
import { readInventory, catalogModelSchema, type CatalogModel, type WireEffort } from './modelCatalog';
import type { PrismaClient } from '@prisma/client';
import { modelCandidates, tierModels, type TierModels } from './modelTiers';
import type { AppConfig } from '../config/runtimeConfig';
import { readFileSync } from 'node:fs';
import { logger } from '../logging/logger';
import { prisma } from '../db/prisma';
import { SecretStore } from '../security/secretStore';
import type { AssistantConfig } from './config';
import { reasoningEffortForTurn, type AssistantReasoningEffort, type AssistantReasoningMode } from './reasoningEffort';
import {
  ASSISTANT_CONVERSATION_TASK,
  monthlyLimitReached,
  ASSISTANT_TURN_OUTPUT_TOKENS,
  assistantAccountIsCooling,
  assistantAccountLocality,
  estimatePromptTokens,
  planAssistantRoute,
  resolveAssistantScopeLocality,
  summarizeAssistantModelCalls,
  type AssistantLocalityInput,
  type AssistantModelCallRecord,
  type AssistantModelUsageSummary,
  type AssistantRouteSkip,
  type AssistantScopeLocality,
  type AssistantTask
} from './aiRouting';
import { PrismaAssistantBudgetStore, usageTotals, type AssistantBudgetStore } from './aiBudget';
import {
  ASSISTANT_REASONING_EFFORTS,
  AssistantProviderRequestError,
  assistantPromptCharacters,
  DEFAULT_ASSISTANT_ENDPOINT_BY_PROVIDER,
  assistantProviderRequestError,
  DeterministicAssistantModel,
  assistantSubscriptionRequest,
  parseAssistantSubscriptionTurn,
  createExternalAssistantModel,
  type AssistantModel,
  type AssistantModelInput,
  type AssistantModelTokenUsage,
  type AssistantClassificationRequest,
  type ExternalAssistantModelProvider
} from './model';

export const ASSISTANT_ACCOUNT_PROVIDERS = ['openai', 'anthropic', 'google', 'openrouter', 'ollama'] as const;
export const ASSISTANT_SUBSCRIPTION_PROVIDERS = ['openai', 'anthropic'] as const;
export const ASSISTANT_ACCOUNT_ACCESS_TYPES = ['api', 'subscription'] as const;
export type AssistantAccountAccessType = typeof ASSISTANT_ACCOUNT_ACCESS_TYPES[number];
export type AssistantAccountHealth = 'untested' | 'ready' | 'cooling_down' | 'needs_sign_in' | 'error';

/** Stays under the five-minute worker lease, whatever the account count. */
export const ASSISTANT_FAILOVER_BUDGET_MS = 240_000;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 3_600_000;
const REPORTED_RESET_MAX_MS = 7 * 24 * 3_600_000;

export interface AssistantAccountRecord extends TierModels {
  id: string;
  label: string;
  provider: ExternalAssistantModelProvider;
  accessType: AssistantAccountAccessType;
  model: string;
  endpoint: string | null;
  reasoningEffort?: string | null | undefined;
  selectedEffort?: WireEffort | undefined;
  enabled: boolean;
  position: number;
  encryptedCredential: string | null;
  health: string;
  consecutiveFailures: number;
  cooldownUntil: Date | null;
  conversationEnabled?: boolean | undefined;
  contextTokens?: number | null | undefined;
  monthlyCallLimit?: number | null | undefined;
  monthlyTokenLimit?: number | null | undefined;
}

export type AssistantFailureKind = 'rate_limited' | 'unavailable' | 'auth' | 'rejected';

export interface AssistantFailure {
  kind: AssistantFailureKind;
  code: string;
  retryAfterSeconds?: number | undefined;
}

export function classifyAssistantFailure(error: unknown, account?: AssistantLocalityInput): AssistantFailure {
  if (error instanceof AssistantProviderRequestError) {
    if (error.status === 401 || error.status === 403) return { kind: 'auth', code: `http_${error.status}` };
    if (error.status === 429) return { kind: 'rate_limited', code: 'http_429', retryAfterSeconds: error.retryAfterSeconds };
    if (error.status === 404 && account && assistantAccountLocality(account) === 'local') {
      return { kind: 'unavailable', code: 'local_model_unavailable' };
    }
    if (error.status >= 500) return { kind: 'unavailable', code: `http_${error.status}`, retryAfterSeconds: error.retryAfterSeconds };
    return { kind: 'rejected', code: `http_${error.status}` };
  }
  if (error instanceof AssistantSubscriptionError) return { kind: error.kind, code: error.code, retryAfterSeconds: error.retryAfterSeconds };
  if (error instanceof AssistantAttemptTimeoutError) return { kind: 'unavailable', code: 'timeout' };
  if (error instanceof TypeError) return { kind: 'unavailable', code: 'network' };
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) return { kind: 'unavailable', code: 'timeout' };
  // A reply that fails parsing says nothing about the account's own state.
  return { kind: 'rejected', code: 'invalid_response' };
}

export class AssistantSubscriptionError extends Error {
  constructor(
    readonly kind: AssistantFailureKind,
    readonly code: string,
    readonly retryAfterSeconds?: number | undefined
  ) {
    super(`Assistant subscription request failed: ${code}`);
    this.name = 'AssistantSubscriptionError';
  }
}

export class AssistantAttemptTimeoutError extends Error {
  constructor() {
    super('Assistant account attempt timed out');
    this.name = 'AssistantAttemptTimeoutError';
  }
}

export class AssistantAccountsExhaustedError extends Error {
  constructor(
    readonly failures: Array<{ accountId: string; code: string }>,
    /** Calls made and accounts passed over during this request, for its audit record. */
    readonly usage?: AssistantModelUsageSummary | undefined
  ) {
    super(`No assistant account could answer (${failures.map((failure) => failure.code).join(', ') || 'none usable'})`);
    this.name = 'AssistantAccountsExhaustedError';
  }
}

/** The usage an error carries, when the failure happened inside account failover. */
export function assistantErrorModelUsage(error: unknown): AssistantModelUsageSummary | undefined {
  return error instanceof AssistantAccountsExhaustedError ? error.usage : undefined;
}

export function assistantFailureUpdate(account: Pick<AssistantAccountRecord, 'consecutiveFailures'>, failure: AssistantFailure, now: Date): {
  health: AssistantAccountHealth;
  lastErrorCode: string;
  consecutiveFailures: number;
  cooldownUntil: Date | null;
  lastCheckedAt: Date;
} {
  const consecutiveFailures = account.consecutiveFailures + 1;
  const base = { lastErrorCode: failure.code, consecutiveFailures, lastCheckedAt: now };
  if (failure.kind === 'auth') return { ...base, health: 'needs_sign_in', cooldownUntil: null };
  if (failure.kind === 'rejected') return { ...base, health: 'error', cooldownUntil: null };
  const reported = (failure.retryAfterSeconds ?? 0) * 1000;
  const delay = reported > 0
    ? Math.min(reported, REPORTED_RESET_MAX_MS)
    : Math.min(BACKOFF_BASE_MS * 2 ** (consecutiveFailures - 1), BACKOFF_MAX_MS);
  return { ...base, health: 'cooling_down', cooldownUntil: new Date(now.getTime() + delay) };
}

/** Preference order, except that accounts cooling down are only a last resort. */
export function orderAssistantAttempts(accounts: AssistantAccountRecord[], now: Date): AssistantAccountRecord[] {
  const usable = accounts
    .filter((account) => account.enabled && account.health !== 'needs_sign_in')
    .sort((left, right) => left.position - right.position);
  const cooling = (account: AssistantAccountRecord) => assistantAccountIsCooling(account, now);
  return [...usable.filter((account) => !cooling(account)), ...usable.filter(cooling)];
}

export interface AssistantAccountRouteStore {
  listActive(): Promise<AssistantAccountRecord[]>;
  recordSuccess(account: AssistantAccountRecord, now: Date): Promise<void>;
  recordFailure(account: AssistantAccountRecord, failure: AssistantFailure, now: Date): Promise<void>;
}

export class PrismaAssistantAccountRouteStore implements AssistantAccountRouteStore {
  constructor(private readonly db: PrismaClient = prisma, private readonly purpose: 'conversation' | 'translation' = 'conversation') {}

  async listActive(): Promise<AssistantAccountRecord[]> {
    return await this.db.assistantModelAccount.findMany({
      where: { enabled: true, ...(this.purpose === 'conversation' && { conversationEnabled: true }) },
      orderBy: { position: 'asc' }
    }) as AssistantAccountRecord[];
  }

  async recordSuccess(account: AssistantAccountRecord, now: Date): Promise<void> {
    if (account.modelCooldowns && typeof account.modelCooldowns === 'object' && Object.hasOwn(account.modelCooldowns, account.model)) {
      await this.db.$executeRaw`UPDATE "AssistantModelAccount" SET "modelCooldowns" = "modelCooldowns" - ${account.model}::text
        WHERE id = ${account.id} AND "modelCooldowns"->>${account.model} = ${String((account.modelCooldowns as Record<string, unknown>)[account.model])}`;
    }
    // Healthy turns write nothing; only a change of state touches the row.
    if (account.health === 'ready' && account.consecutiveFailures === 0 && !account.cooldownUntil) return;
    await this.db.assistantModelAccount.update({
      where: { id: account.id },
      data: { health: 'ready', lastErrorCode: null, consecutiveFailures: 0, cooldownUntil: null, lastCheckedAt: now }
    });
  }

  async recordFailure(account: AssistantAccountRecord, failure: AssistantFailure, now: Date): Promise<void> {
    const state = assistantFailureUpdate(account, failure, now);
    if (account.baseModel && failure.kind !== 'auth' && (state.cooldownUntil || failure.code === 'http_404') &&
      (new Set(Object.values(tierModels({ ...account, model: account.baseModel })).filter(Boolean)).size > 1 ||
        (readInventory(account.modelInventory)?.models.length ?? 0) > 1)) {
      const until = (state.cooldownUntil ?? new Date(+now + BACKOFF_BASE_MS)).toISOString();
      await this.db.$executeRaw`UPDATE "AssistantModelAccount" SET "modelCooldowns" = COALESCE("modelCooldowns", '{}'::jsonb)
        || jsonb_build_object(${account.model}::text, ${until}::text) WHERE id = ${account.id}
        AND (${account.model} IN (model, "fastModel", "frontierModel") OR "modelInventory"->'models' @> jsonb_build_array(jsonb_build_object('id', ${account.model}::text)))`;
      return;
    }
    await this.db.assistantModelAccount.update({
      where: { id: account.id },
      data: state
    });
  }
}

export interface AssistantSubscriptionRuntime { url: string; token: string; fetchFn?: typeof fetch | undefined }

/** Unset outside deployments that run the sidecar; subscription accounts then just fail over. */
export function assistantSubscriptionRuntimeFromEnv(env: NodeJS.ProcessEnv = process.env): AssistantSubscriptionRuntime | undefined {
  const url = env.ASSISTANT_SUBSCRIPTION_URL?.trim();
  const tokenFile = env.ASSISTANT_SUBSCRIPTION_TOKEN_FILE?.trim();
  if (!url || !tokenFile) return undefined;
  try {
    return { url: url.replace(/\/$/, ''), token: readFileSync(tokenFile, 'utf8').trim() };
  } catch (error) {
    logger.warn({ error }, 'Assistant subscription token is unreadable');
    return undefined;
  }
}

export async function assistantSubscriptionFetch(runtime: AssistantSubscriptionRuntime, path: string, init: RequestInit = {}): Promise<unknown> {
  const response = await (runtime.fetchFn ?? fetch)(`${runtime.url}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${runtime.token}`, 'Content-Type': 'application/json' }
  });
  const body = await response.json().catch(() => ({})) as { error?: { kind?: AssistantFailureKind; code?: string; retryAfterSeconds?: number } | string };
  if (response.ok) return body;
  const error = typeof body.error === 'object' ? body.error : undefined;
  if (response.status === 401) throw new AssistantSubscriptionError('unavailable', 'subscription_runtime_unauthorized');
  throw new AssistantSubscriptionError(error?.kind ?? 'unavailable', error?.code ?? `subscription_http_${response.status}`, error?.retryAfterSeconds);
}

export function createSubscriptionAssistantModel(runtime: AssistantSubscriptionRuntime, account: AssistantAccountRecord, options: {
  reasoningEffort?: AssistantReasoningMode | undefined;
  timeoutMs: number;
}): AssistantModel {
  return {
    classify: async (input) => {
      const result = await assistantSubscriptionFetch(runtime, `/v1/accounts/${encodeURIComponent(account.id)}/complete`, {
        method: 'POST', signal: input.signal,
        body: JSON.stringify({ provider: account.provider, model: account.model, effort: input.selectedEffort ?? 'low',
          timeoutMs: options.timeoutMs, system: input.system, prompt: input.data, schema: input.schema })
      });
      if (!result || typeof result !== 'object' || !('text' in result) || typeof result.text !== 'string') {
        throw new Error('Invalid structured completion');
      }
      return { text: result.text };
    },
    decide: async (input) => {
      const result = await assistantSubscriptionFetch(runtime, `/v1/accounts/${encodeURIComponent(account.id)}/complete`, {
        method: 'POST',
        ...(input.signal ? { signal: input.signal } : {}),
        body: JSON.stringify({
          provider: account.provider,
          model: account.model,
          effort: input.selectedEffort ?? reasoningEffortForTurn(options.reasoningEffort ?? 'medium', input),
          timeoutMs: options.timeoutMs,
          ...assistantSubscriptionRequest(input)
        })
      }) as { text: string };
      return parseAssistantSubscriptionTurn(account.label, result.text);
    }
  };
}

export type AssistantModelOption = CatalogModel;
export interface AssistantModelCatalog {
  models: AssistantModelOption[];
  /** `suggested` means the provider offers no list for this access, so these are the current known models. */
  source: 'provider' | 'client' | 'suggested';
  partial?: boolean;
}

/** Claude's client cannot list models for a subscription. */
const SUGGESTED_CLAUDE_SUBSCRIPTION_MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-1'];
const CLAUDE_CLIENT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;
const OPENAI_NON_CHAT_MODEL = /embedding|whisper|tts|dall-e|moderation|image|audio|realtime|transcribe|sora|babbage|davinci|instruct/i;
const CATALOG_TIMEOUT_MS = 20_000;
const CATALOG_MAX_PAGES = 5;

type CatalogFetch = (url: string, headers: Record<string, string>, body?: Record<string, string>) => Promise<Record<string, unknown>>;

function uniqueModels(models: AssistantModelOption[]): AssistantModelOption[] {
  const seen = new Set<string>();
  return models.filter((model) => {
    if (!catalogModelSchema.safeParse(model).success || !MODEL_ID.test(model.id) || seen.has(model.id)) return false;
    seen.add(model.id);
    return true;
  }).slice(0, 500);
}

function catalogEntries(body: Record<string, unknown>, key: string): Array<Record<string, unknown>> {
  const entries = body[key];
  if (!Array.isArray(entries)) throw new Error('Provider returned an invalid model catalog');
  return entries.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object');
}

function entryOption(id: unknown, label: unknown): AssistantModelOption {
  const text = String(id ?? '');
  return { id: text, label: typeof label === 'string' && label.trim() ? label.trim().slice(0, 120) : text };
}

function anthropicEfforts(entry: Record<string, unknown>): { efforts?: string[] } {
  const capabilities = entry.capabilities as { effort?: Record<string, { supported?: unknown } | boolean> } | undefined;
  const effort = capabilities?.effort;
  if (!effort) return {};
  if (effort.supported === false) return { efforts: [] };
  return { efforts: ASSISTANT_REASONING_EFFORTS.filter((level) => (effort[level] as { supported?: unknown } | undefined)?.supported === true) };
}

async function listApiAccountModels(account: AssistantAccountRecord, apiKey: string, get: CatalogFetch, truncated: () => void, inspectModel?: string): Promise<AssistantModelOption[]> {
  const endpoint = account.endpoint?.trim() || DEFAULT_ASSISTANT_ENDPOINT_BY_PROVIDER[account.provider];
  const origin = new URL(endpoint).origin;
  const bearer = { Authorization: `Bearer ${apiKey}` };
  switch (account.provider) {
    case 'openai': {
      const data = catalogEntries(await get(`${origin}/v1/models`, bearer), 'data')
        .filter((entry) => !OPENAI_NON_CHAT_MODEL.test(String(entry.id)))
        .sort((left, right) => Number(right.created ?? 0) - Number(left.created ?? 0));
      return data.map((entry) => entryOption(entry.id, entry.id));
    }
    case 'anthropic': {
      const models: AssistantModelOption[] = [];
      let after = '';
      for (let page = 0; page < CATALOG_MAX_PAGES; page += 1) {
        const body = await get(`${origin}/v1/models?limit=1000${after ? `&after_id=${encodeURIComponent(after)}` : ''}`,
          { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' });
        models.push(...catalogEntries(body, 'data').map((entry) => ({ ...entryOption(entry.id, entry.display_name), ...anthropicEfforts(entry) })));
        if (body.has_more !== true || typeof body.last_id !== 'string') break;
        after = body.last_id;
        if (page + 1 === CATALOG_MAX_PAGES) truncated();
      }
      return models;
    }
    case 'google': {
      const models: AssistantModelOption[] = [];
      let token = '';
      for (let page = 0; page < CATALOG_MAX_PAGES; page += 1) {
        const body = await get(`${origin}/v1beta/models?pageSize=1000${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`, { 'x-goog-api-key': apiKey });
        models.push(...catalogEntries(body, 'models')
          .filter((entry) => Array.isArray(entry.supportedGenerationMethods) && entry.supportedGenerationMethods.includes('generateContent'))
          .map((entry) => ({ ...entryOption(String(entry.name ?? '').replace(/^models\//, ''), entry.displayName),
            ...(typeof entry.inputTokenLimit === 'number' && { contextTokens: entry.inputTokenLimit }) })));
        if (typeof body.nextPageToken !== 'string' || !body.nextPageToken) break;
        token = body.nextPageToken;
        if (page + 1 === CATALOG_MAX_PAGES) truncated();
      }
      return models;
    }
    case 'openrouter':
      return catalogEntries(await get(`${origin}/api/v1/models/user`, bearer), 'data').flatMap(entry => {
        const architecture = entry.architecture as { output_modalities?: string[] } | undefined;
        if (architecture?.output_modalities && !architecture.output_modalities.includes('text')) return [];
        const price = entry.pricing as { prompt?: string; completion?: string } | undefined;
        return [{ ...entryOption(entry.id, entry.name), ...(typeof entry.context_length === 'number' && { contextTokens: entry.context_length }),
          ...(price?.prompt && Number(price.prompt) >= 0 && { inputPrice: Number(price.prompt) * 1_000_000 }),
          ...(price?.completion && Number(price.completion) >= 0 && { outputPrice: Number(price.completion) * 1_000_000 }) }];
      });
    case 'ollama': {
      const models: CatalogModel[] = catalogEntries(await get(`${origin}/api/tags`, bearer), 'models').map(entry => ({
        ...entryOption(entry.name, entry.name), ...(typeof entry.digest === 'string' && { revision: entry.digest })
      }));
      const model = models.find(row => row.id === (inspectModel ?? account.model));
      if (model) {
        const detail = await get(`${origin}/api/show`, bearer, { model: model.id }).catch(() => undefined);
        const controls = detail?.thinking as { values?: unknown; default?: unknown } | undefined;
        if (Array.isArray(controls?.values)) {
          model.efforts = controls.values.flatMap(v => v === true ? ['on'] : v === false ? ['off'] :
            typeof v === 'string' && ['low', 'medium', 'high'].includes(v) ? [v] : []);
          if (controls.default === 'low' || controls.default === 'medium' || controls.default === 'high') model.defaultEffort = controls.default;
        }
      }
      return models;
    }
  }
}

/** Lists what this account can actually use, always keeping its current model selectable. */
export async function listAssistantAccountModels(account: AssistantAccountRecord, appConfig: AppConfig, options: {
  fetchFn?: typeof fetch | undefined;
  runtime?: AssistantSubscriptionRuntime | undefined;
  onConfirmed?: (models: AssistantModelOption[]) => void;
  inspectModel?: string | undefined;
} = {}): Promise<AssistantModelCatalog> {
  let partial = false;
  const withCurrent = (models: AssistantModelOption[], source: AssistantModelCatalog['source']): AssistantModelCatalog => {
    const unique = uniqueModels(models);
    if (source !== 'suggested') options.onConfirmed?.(unique);
    return { source, ...(partial || models.length > 500 ? { partial: true } : {}), models: unique.some((model) => model.id === account.model) ? unique : [{ id: account.model, label: account.model }, ...unique] };
  };
  if (account.accessType === 'subscription') {
    if (account.provider === 'anthropic') {
      return withCurrent(SUGGESTED_CLAUDE_SUBSCRIPTION_MODELS.map((id) => ({ id, label: id, efforts: CLAUDE_CLIENT_EFFORTS })), 'suggested');
    }
    const runtime = options.runtime ?? assistantSubscriptionRuntimeFromEnv();
    if (!runtime) throw new AssistantSubscriptionError('unavailable', 'subscription_runtime_unavailable');
    const result = await assistantSubscriptionFetch(runtime, `/v1/accounts/${encodeURIComponent(account.id)}/models`, {
      method: 'POST', body: JSON.stringify({ provider: account.provider }), signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS + 5000)
    }) as { models?: AssistantModelOption[] };
    if (!Array.isArray(result.models)) throw new Error('Client returned an invalid model catalog');
    return withCurrent(result.models, 'client');
  }
  if (!account.encryptedCredential) throw new AssistantSubscriptionError('auth', 'credential_missing');
  const apiKey = await new SecretStore(appConfig).decryptSecretAsync(account.encryptedCredential);
  const fetchFn = options.fetchFn ?? fetch;
  const get: CatalogFetch = async (url, headers, body) => {
    // Never follow a redirect: it would carry the key to another host.
    const response = await fetchFn(url, { headers: body ? { ...headers, 'Content-Type': 'application/json' } : headers,
      ...(body && { method: 'POST', body: JSON.stringify(body) }), redirect: 'error', signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS) });
    if (!response.ok) throw await assistantProviderRequestError(PROVIDER_NAMES[account.provider], response);
    return await response.json() as Record<string, unknown>;
  };
  return withCurrent(await listApiAccountModels(account, apiKey, get, () => { partial = true; }, options.inspectModel), 'provider');
}

const PROVIDER_NAMES: Record<ExternalAssistantModelProvider, string> = {
  openai: 'OpenAI', anthropic: 'Anthropic', google: 'Google Gemini', openrouter: 'OpenRouter', ollama: 'Ollama'
};

/** A short reason for the operator, without provider bodies beyond its own error text. */
export function assistantFailureDetail(error: unknown): string | undefined {
  return error instanceof AssistantProviderRequestError && error.providerMessage ? error.providerMessage : undefined;
}

export type AssistantAccountModelFactory = (account: AssistantAccountRecord) => Promise<AssistantModel> | AssistantModel;

export function assistantAccountModelFactory(appConfig: AppConfig, options: {
  reasoningEffort?: AssistantReasoningMode | undefined;
  subscription?: AssistantAccountModelFactory | undefined;
  subscriptionTimeoutMs?: number | undefined;
} = {}): AssistantAccountModelFactory {
  return async (account) => {
    // An account's own setting wins over its scope's.
    const reasoningEffort = (account.reasoningEffort as AssistantReasoningEffort | null | undefined) ?? options.reasoningEffort;
    if (account.accessType === 'subscription') {
      if (options.subscription) return options.subscription(account);
      const runtime = assistantSubscriptionRuntimeFromEnv();
      if (!runtime) throw new AssistantSubscriptionError('unavailable', 'subscription_runtime_unavailable');
      return createSubscriptionAssistantModel(runtime, account, {
        reasoningEffort,
        timeoutMs: options.subscriptionTimeoutMs ?? 120_000
      });
    }
    if (!account.encryptedCredential) throw new AssistantSubscriptionError('auth', 'credential_missing');
    return createExternalAssistantModel(account.provider, {
      apiKey: await new SecretStore(appConfig).decryptSecretAsync(account.encryptedCredential),
      model: account.model,
      endpoint: account.endpoint ?? undefined,
      reasoningEffort
    });
  };
}

interface RoutedOperation<T> {
  signal?: AbortSignal | undefined;
  promptTokens: number | (() => number);
  selection?: ModelSelection | undefined;
  outputTokens: number;
  eligible?(account: AssistantAccountRecord): boolean;
  onUsage?: ((usage: AssistantModelTokenUsage) => void) | undefined;
  invoke(model: AssistantModel, account: AssistantAccountRecord, signal: AbortSignal, report: (usage: AssistantModelTokenUsage) => void): Promise<T>;
}

/** Tries accounts in preference order for one model turn. Re-reads the list
 * each turn so operator changes apply immediately, including mid-task.
 * The router narrows the list to the task's locality (a scope that keeps AI
 * local overrides it), the prompt's size and each monthly limit. */
export class FailoverAssistantModel implements AssistantModel {
  get turnBudgetMs(): number { return this.options.turnBudgetMs ?? ASSISTANT_FAILOVER_BUDGET_MS; }
  private readonly calls: AssistantModelCallRecord[] = [];
  private readonly skipped: AssistantRouteSkip[] = [];

  constructor(private readonly options: {
    store: AssistantAccountRouteStore;
    createModel: AssistantAccountModelFactory;
    attemptTimeoutMs: number;
    turnBudgetMs?: number | undefined;
    now?: (() => Date) | undefined;
    task?: AssistantTask | undefined;
    reasoningMode?: AssistantReasoningMode | undefined;
    /** Read once per turn; a read error stops the turn rather than risk the cloud. */
    scopeLocality?: (() => Promise<AssistantScopeLocality>) | undefined;
    budget?: AssistantBudgetStore | undefined;
  }) {}

  /** Every provider call this model made, across all turns of one request. */
  usageSummary(): AssistantModelUsageSummary | undefined {
    return summarizeAssistantModelCalls(this.calls, this.skipped);
  }

  async decide(input: AssistantModelInput): Promise<unknown> {
    return this.route({
      signal: input.signal, onUsage: input.onUsage,
      selection: { conversation: true, hint: this.options.reasoningMode === 'auto'
        ? reasoningEffortForTurn('auto', { ...input, onReasoningEffort: undefined }) : this.options.reasoningMode },
      promptTokens: () => estimatePromptTokens(assistantPromptCharacters(input)), outputTokens: ASSISTANT_TURN_OUTPUT_TOKENS,
      invoke: (model, account, signal, onUsage) => {
        input.onReasoningEffort?.(undefined);
        return model.decide({ ...input, selectedEffort: account.selectedEffort, signal, onUsage });
      }
    });
  }

  /** Validation runs inside the attempt so a malformed response can fail over. */
  async structured<T>(input: Omit<AssistantClassificationRequest, 'signal'> & { signal?: AbortSignal | undefined },
    eligible: (account: AssistantAccountRecord) => boolean, parse: (text: string, account: AssistantAccountRecord) => T): Promise<T> {
    return this.route({
      signal: input.signal, eligible,
      promptTokens: estimatePromptTokens(input.system.length + input.data.length + JSON.stringify(input.schema).length + 64),
      outputTokens: input.outputTokens,
      invoke: async (model, account, signal, report) => {
        if (!model.classify) throw new Error('Structured completion unavailable');
        const result = await model.classify({ ...input, selectedEffort: account.selectedEffort, signal });
        report(result);
        return parse(result.text, account);
      }
    });
  }

  private async route<T>(input: RoutedOperation<T>): Promise<T> {
    input.signal?.throwIfAborted();
    const now = this.options.now ?? (() => new Date());
    const deadline = now().getTime() + this.turnBudgetMs;
    const task = this.options.task ?? ASSISTANT_CONVERSATION_TASK;
    const [available, scope, snapshot] = await Promise.all([
      this.options.store.listActive(),
      this.options.scopeLocality?.() ?? Promise.resolve<AssistantScopeLocality>('any'),
      this.options.budget?.snapshot(now())
    ]);
    const accounts = available;
    const promptTokens = typeof input.promptTokens === 'number' ? input.promptTokens : input.promptTokens();
    const failures: Array<{ accountId: string; code: string }> = [];
    const installation = snapshot?.installation;
    if (installation && monthlyLimitReached(installation.limits, usageTotals(installation.usage))) {
      failures.push({ accountId: 'installation', code: 'installation_budget' });
      throw new AssistantAccountsExhaustedError(failures, this.usageSummary());
    }
    const plan = planAssistantRoute({
      accounts, now: now(), task: task.locality, scope, tier: task.tier, selection: { ...task.reasoning, ...input.selection },
      deadlineMs: Math.min(this.options.attemptTimeoutMs, deadline - now().getTime()), eligible: input.eligible, promptTokens, outputTokens: input.outputTokens,
      usage: (accountId) => usageTotals(snapshot?.accounts.get(accountId))
    });
    this.skipped.push(...plan.skipped);
    const blockedAccounts = new Set<string>();
    const unavailableModels = new Set<string>();
    for (const account of plan.attempts) {
      const modelKey = JSON.stringify([account.id, account.model]);
      if (blockedAccounts.has(account.id) || unavailableModels.has(modelKey)) continue;
      const taskUsage = { taskId: task.id ?? 'reply', requested: task.tier ?? 'balanced' as const, served: account.servedTier, model: account.model, effort: account.selectedEffort,
        minimum: task.reasoning?.minimum, preferred: task.reasoning?.preferred };
      input.signal?.throwIfAborted();
      if (this.options.scopeLocality && assistantAccountLocality(account) === 'cloud' &&
        await this.options.scopeLocality() === 'local-only') {
        failures.push({ accountId: account.id, code: 'locality_local_only' });
        continue;
      }
      const remaining = deadline - now().getTime();
      if (remaining <= 0) break;
      if ((account.grade?.latencyMs ?? 0) > remaining) continue;
      const reservationTime = now();
      if (this.options.budget) {
        const reservation = await this.options.budget.reserveCall({
          account: { id: account.id, monthlyCallLimit: account.monthlyCallLimit ?? null, monthlyTokenLimit: account.monthlyTokenLimit ?? null },
          pluginId: task.pluginId, taskUsage, now: reservationTime
        });
        if (reservation.kind === 'blocked') {
          failures.push({ accountId: account.id, code: `${reservation.subject}_budget` });
          if (reservation.subject === 'installation') break;
          blockedAccounts.add(account.id);
          continue;
        }
      }
      const startedAt = now().getTime();
      let usage: { inputTokens?: number | undefined; outputTokens?: number | undefined } = {};
      const record = (ok: boolean, code?: string) => {
        const call: AssistantModelCallRecord = { accountId: account.id, provider: account.provider, model: account.model,
          locality: assistantAccountLocality(account), effort: account.selectedEffort, servedTier: account.servedTier, ok, ...(code ? { code } : {}), ...usage, durationMs: Math.max(0, now().getTime() - startedAt) };
        this.calls.push(call);
        return this.options.budget?.recordCall({ accountId: account.id, pluginId: task.pluginId, taskUsage, now: reservationTime, failed: !ok,
          inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0 }).catch((error: unknown) => {
          logger.warn({ accountId: account.id, error }, 'Assistant usage update failed');
        });
      };
      try {
        const result = await this.attempt(account, input, (reported) => {
          usage = { inputTokens: reported.inputTokens, outputTokens: reported.outputTokens };
          input.onUsage?.(reported);
        }, Math.min(this.options.attemptTimeoutMs, remaining));
        await record(true);
        logger.info({ accountId: account.id, provider: account.provider, accessType: account.accessType, model: account.model,
          reasoningEffort: account.selectedEffort, failedAttempts: failures.length,
          inputTokens: usage.inputTokens ?? null, outputTokens: usage.outputTokens ?? null }, 'Assistant account answered');
        await this.options.store.recordSuccess(account, now()).catch((error: unknown) => {
          logger.warn({ accountId: account.id, error }, 'Assistant account state update failed');
        });
        return result;
      } catch (error) {
        if (input.signal?.aborted) {
          await record(false, 'cancelled');
          throw error;
        }
        const failure = classifyAssistantFailure(error, account);
        await record(false, failure.code);
        failures.push({ accountId: account.id, code: failure.code });
        logger.warn({ accountId: account.id, provider: account.provider, accessType: account.accessType, code: failure.code, kind: failure.kind },
          'Assistant account attempt failed');
        if (failure.kind === 'auth') blockedAccounts.add(account.id);
        if (failure.kind === 'unavailable' || failure.kind === 'rate_limited' || failure.code === 'http_404') unavailableModels.add(modelKey);
        if (input.eligible && failure.code === 'invalid_response') continue;
        await this.options.store.recordFailure(account, failure, now()).catch((stateError: unknown) => {
          logger.warn({ accountId: account.id, error: stateError }, 'Assistant account state update failed');
        });
      }
    }
    if (!plan.attempts.length) {
      for (const skip of plan.skipped) failures.push({ accountId: skip.accountId, code: skip.code === 'locality' ? `locality_${plan.locality.replace('-', '_')}` : skip.code });
    }
    throw new AssistantAccountsExhaustedError(failures, this.usageSummary());
  }

  private async attempt<T>(account: AssistantAccountRecord, input: RoutedOperation<T>, report: (usage: AssistantModelTokenUsage) => void, timeoutMs: number): Promise<T> {
    const controller = new AbortController();
    const onAbort = () => controller.abort(input.signal?.reason);
    if (input.signal?.aborted) onAbort();
    input.signal?.addEventListener('abort', onAbort, { once: true });
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const reason = new AssistantAttemptTimeoutError();
        reject(reason);
        controller.abort(reason);
      }, timeoutMs);
    });
    const invoke = async () => {
      const model = await this.options.createModel(account);
      controller.signal.throwIfAborted();
      return input.invoke(model, account, controller.signal, report);
    };
    try {
      // Raced so a provider call that ignores its signal cannot hold the turn.
      return await Promise.race([invoke(), timedOut]);
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', onAbort);
    }
  }
}



export function hasAvailableTaskAccount(accounts: AssistantAccountRecord[], task: AssistantTask, now: Date): boolean {
  return orderAssistantAttempts(accounts, now).flatMap(account => modelCandidates(account, task.tier ?? 'balanced', { ...task.reasoning, conversation: task.id === 'reply' })).some(account => {
    const locality = assistantAccountLocality(account);
    return task.locality === 'local-first' || (task.locality === 'local-only' ? locality === 'local' : locality === 'cloud');
  });
}

export async function resolveAssistantModelProviderFromSettings(
  config: AssistantConfig,
  store: AssistantAccountRouteStore = new PrismaAssistantAccountRouteStore(),
  task: AssistantTask = ASSISTANT_CONVERSATION_TASK
): Promise<AssistantConfig['model']['provider']> {
  if (config.model.provider === 'deterministic') return 'deterministic';
  return hasAvailableTaskAccount(await store.listActive(), task, new Date()) ? 'accounts' : 'deterministic';
}

export async function createAssistantModelFromSettings(
  config: AssistantConfig,
  appConfig: AppConfig,
  options: {
    store?: AssistantAccountRouteStore | undefined;
    subscription?: AssistantAccountModelFactory | undefined;
    task?: AssistantTask | undefined;
    /** The scope whose AI rule applies; omitted only where no scope exists. */
    scopeId?: string | null | undefined;
    budget?: AssistantBudgetStore | undefined;
    db?: PrismaClient | undefined;
  } = {}
): Promise<AssistantModel> {
  const store = options.store ?? new PrismaAssistantAccountRouteStore();
  const task = options.task ?? ASSISTANT_CONVERSATION_TASK;
  if (await resolveAssistantModelProviderFromSettings(config, store, task) === 'deterministic') {
    return new DeterministicAssistantModel();
  }
  const db = options.db ?? prisma;
  return new FailoverAssistantModel({
    store,
    task,
    scopeLocality: () => resolveAssistantScopeLocality(db, options.scopeId),
    budget: options.budget ?? new PrismaAssistantBudgetStore(db),
    attemptTimeoutMs: config.model.turnTimeoutSeconds * 1000,
    reasoningMode: config.model.reasoningEffort,
    createModel: assistantAccountModelFactory(appConfig, {
      reasoningEffort: config.model.reasoningEffort,
      subscription: options.subscription,
      subscriptionTimeoutMs: config.model.turnTimeoutSeconds * 1000
    })
  });
}
