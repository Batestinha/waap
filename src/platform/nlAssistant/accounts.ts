import type { PrismaClient } from '@prisma/client';
import type { AppConfig } from '../config/runtimeConfig';
import { readFileSync } from 'node:fs';
import { logger } from '../logging/logger';
import { prisma } from '../db/prisma';
import { SecretStore } from '../security/secretStore';
import type { AssistantConfig } from './config';
import {
  AssistantProviderRequestError,
  DeterministicAssistantModel,
  assistantSubscriptionRequest,
  parseAssistantSubscriptionTurn,
  createExternalAssistantModel,
  type AssistantModel,
  type AssistantModelInput,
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

export interface AssistantAccountRecord {
  id: string;
  label: string;
  provider: ExternalAssistantModelProvider;
  accessType: AssistantAccountAccessType;
  model: string;
  endpoint: string | null;
  enabled: boolean;
  position: number;
  encryptedCredential: string | null;
  health: string;
  consecutiveFailures: number;
  cooldownUntil: Date | null;
}

export type AssistantFailureKind = 'rate_limited' | 'unavailable' | 'auth' | 'rejected';

export interface AssistantFailure {
  kind: AssistantFailureKind;
  code: string;
  retryAfterSeconds?: number | undefined;
}

export function classifyAssistantFailure(error: unknown): AssistantFailure {
  if (error instanceof AssistantProviderRequestError) {
    if (error.status === 401 || error.status === 403) return { kind: 'auth', code: `http_${error.status}` };
    if (error.status === 429) return { kind: 'rate_limited', code: 'http_429', retryAfterSeconds: error.retryAfterSeconds };
    if (error.status >= 500) return { kind: 'unavailable', code: `http_${error.status}`, retryAfterSeconds: error.retryAfterSeconds };
    return { kind: 'rejected', code: `http_${error.status}` };
  }
  if (error instanceof AssistantSubscriptionError) return { kind: error.kind, code: error.code, retryAfterSeconds: error.retryAfterSeconds };
  if (error instanceof AssistantAttemptTimeoutError) return { kind: 'unavailable', code: 'timeout' };
  if (error instanceof TypeError) return { kind: 'unavailable', code: 'network' };
  if (error instanceof Error && error.name === 'AbortError') return { kind: 'unavailable', code: 'timeout' };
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
  constructor(readonly failures: Array<{ accountId: string; code: string }>) {
    super(`No assistant account could answer (${failures.map((failure) => failure.code).join(', ') || 'none usable'})`);
    this.name = 'AssistantAccountsExhaustedError';
  }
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
  const cooling = (account: AssistantAccountRecord) => Boolean(account.cooldownUntil && account.cooldownUntil > now);
  return [...usable.filter((account) => !cooling(account)), ...usable.filter(cooling)];
}

export interface AssistantAccountRouteStore {
  listActive(): Promise<AssistantAccountRecord[]>;
  recordSuccess(account: AssistantAccountRecord, now: Date): Promise<void>;
  recordFailure(account: AssistantAccountRecord, failure: AssistantFailure, now: Date): Promise<void>;
}

export class PrismaAssistantAccountRouteStore implements AssistantAccountRouteStore {
  constructor(private readonly db: PrismaClient = prisma) {}

  async listActive(): Promise<AssistantAccountRecord[]> {
    return await this.db.assistantModelAccount.findMany({
      where: { enabled: true },
      orderBy: { position: 'asc' }
    }) as AssistantAccountRecord[];
  }

  async recordSuccess(account: AssistantAccountRecord, now: Date): Promise<void> {
    // Healthy turns write nothing; only a change of state touches the row.
    if (account.health === 'ready' && account.consecutiveFailures === 0 && !account.cooldownUntil) return;
    await this.db.assistantModelAccount.update({
      where: { id: account.id },
      data: { health: 'ready', lastErrorCode: null, consecutiveFailures: 0, cooldownUntil: null, lastCheckedAt: now }
    });
  }

  async recordFailure(account: AssistantAccountRecord, failure: AssistantFailure, now: Date): Promise<void> {
    await this.db.assistantModelAccount.update({
      where: { id: account.id },
      data: assistantFailureUpdate(account, failure, now)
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
  reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high' | undefined;
  timeoutMs: number;
}): AssistantModel {
  return {
    decide: async (input) => {
      const result = await assistantSubscriptionFetch(runtime, `/v1/accounts/${encodeURIComponent(account.id)}/complete`, {
        method: 'POST',
        ...(input.signal ? { signal: input.signal } : {}),
        body: JSON.stringify({
          provider: account.provider,
          model: account.model,
          effort: options.reasoningEffort ?? 'medium',
          timeoutMs: options.timeoutMs,
          ...assistantSubscriptionRequest(input)
        })
      }) as { text: string };
      return parseAssistantSubscriptionTurn(account.label, result.text);
    }
  };
}

export type AssistantAccountModelFactory = (account: AssistantAccountRecord) => Promise<AssistantModel> | AssistantModel;

export function assistantAccountModelFactory(appConfig: AppConfig, options: {
  reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high' | undefined;
  subscription?: AssistantAccountModelFactory | undefined;
  subscriptionTimeoutMs?: number | undefined;
} = {}): AssistantAccountModelFactory {
  return async (account) => {
    if (account.accessType === 'subscription') {
      if (options.subscription) return options.subscription(account);
      const runtime = assistantSubscriptionRuntimeFromEnv();
      if (!runtime) throw new AssistantSubscriptionError('unavailable', 'subscription_runtime_unavailable');
      return createSubscriptionAssistantModel(runtime, account, {
        reasoningEffort: options.reasoningEffort,
        timeoutMs: options.subscriptionTimeoutMs ?? 120_000
      });
    }
    if (!account.encryptedCredential) throw new AssistantSubscriptionError('auth', 'credential_missing');
    return createExternalAssistantModel(account.provider, {
      apiKey: await new SecretStore(appConfig).decryptSecretAsync(account.encryptedCredential),
      model: account.model,
      endpoint: account.endpoint ?? undefined,
      reasoningEffort: options.reasoningEffort
    });
  };
}

/** Tries accounts in preference order for one model turn. Re-reads the list
 * each turn so operator changes apply immediately, including mid-task. */
export class FailoverAssistantModel implements AssistantModel {
  readonly turnBudgetMs = ASSISTANT_FAILOVER_BUDGET_MS;

  constructor(private readonly options: {
    store: AssistantAccountRouteStore;
    createModel: AssistantAccountModelFactory;
    attemptTimeoutMs: number;
    now?: (() => Date) | undefined;
  }) {}

  async decide(input: AssistantModelInput): Promise<unknown> {
    const now = this.options.now ?? (() => new Date());
    const deadline = now().getTime() + this.turnBudgetMs;
    const attempts = orderAssistantAttempts(await this.options.store.listActive(), now());
    const failures: Array<{ accountId: string; code: string }> = [];
    for (const account of attempts) {
      const remaining = deadline - now().getTime();
      if (remaining <= 0) break;
      try {
        const result = await this.attempt(account, input, Math.min(this.options.attemptTimeoutMs, remaining));
        await this.options.store.recordSuccess(account, now()).catch((error: unknown) => {
          logger.warn({ accountId: account.id, error }, 'Assistant account state update failed');
        });
        return result;
      } catch (error) {
        if (input.signal?.aborted) throw error;
        const failure = classifyAssistantFailure(error);
        failures.push({ accountId: account.id, code: failure.code });
        logger.warn({ accountId: account.id, provider: account.provider, accessType: account.accessType, code: failure.code, kind: failure.kind },
          'Assistant account attempt failed');
        await this.options.store.recordFailure(account, failure, now()).catch((stateError: unknown) => {
          logger.warn({ accountId: account.id, error: stateError }, 'Assistant account state update failed');
        });
      }
    }
    throw new AssistantAccountsExhaustedError(failures);
  }

  private async attempt(account: AssistantAccountRecord, input: AssistantModelInput, timeoutMs: number): Promise<unknown> {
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
    try {
      const model = await this.options.createModel(account);
      // Raced so a provider call that ignores its signal cannot hold the turn.
      return await Promise.race([model.decide({ ...input, signal: controller.signal }), timedOut]);
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', onAbort);
    }
  }
}

export async function resolveAssistantModelProviderFromSettings(
  config: AssistantConfig,
  store: AssistantAccountRouteStore = new PrismaAssistantAccountRouteStore()
): Promise<AssistantConfig['model']['provider']> {
  if (config.model.provider === 'deterministic') return 'deterministic';
  return orderAssistantAttempts(await store.listActive(), new Date()).length > 0 ? 'accounts' : 'deterministic';
}

export async function createAssistantModelFromSettings(
  config: AssistantConfig,
  appConfig: AppConfig,
  options: {
    store?: AssistantAccountRouteStore | undefined;
    subscription?: AssistantAccountModelFactory | undefined;
  } = {}
): Promise<AssistantModel> {
  const store = options.store ?? new PrismaAssistantAccountRouteStore();
  if (await resolveAssistantModelProviderFromSettings(config, store) === 'deterministic') {
    return new DeterministicAssistantModel();
  }
  return new FailoverAssistantModel({
    store,
    attemptTimeoutMs: config.model.turnTimeoutSeconds * 1000,
    createModel: assistantAccountModelFactory(appConfig, {
      reasoningEffort: config.model.reasoningEffort,
      subscription: options.subscription,
      subscriptionTimeoutMs: config.model.turnTimeoutSeconds * 1000
    })
  });
}
