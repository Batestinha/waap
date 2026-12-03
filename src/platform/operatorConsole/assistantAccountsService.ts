import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { PrismaAuditLogger } from '../audit/auditLog';
import type { AppConfig } from '../config/runtimeConfig';
import {
  ASSISTANT_ACCOUNT_ACCESS_TYPES,
  ASSISTANT_ACCOUNT_PROVIDERS,
  ASSISTANT_REASONING_EFFORTS,
  ASSISTANT_REASONING_EFFORTS_BY_PROVIDER,
  ASSISTANT_SUBSCRIPTION_PROVIDERS,
  DEFAULT_ASSISTANT_MODEL_BY_PROVIDER,
  PrismaAssistantAccountRouteStore,
  assistantAccountModelFactory,
  assistantFailureDetail,
  listAssistantAccountModels,
  assistantSubscriptionFetch,
  assistantSubscriptionRuntimeFromEnv,
  type AssistantSubscriptionRuntime,
  classifyAssistantFailure,
  testAssistantModel,
  type AssistantAccountModelFactory,
  type AssistantAccountRecord
} from '../nlAssistant';
import { knownTierModel, tierModels } from '../nlAssistant/modelTiers';
import { logger } from '../logging/logger';
import { SecretStore } from '../security/secretStore';
import { assistantAccountContextTokens, assistantAccountLocality } from '../nlAssistant/aiRouting';
import {
  ASSISTANT_INSTALLATION_BUDGET_SETTING,
  ASSISTANT_INSTALLATION_SUBJECT,
  ASSISTANT_USAGE_MAX,
  EMPTY_USAGE,
  assistantMonthlyLimitsSchema,
  nextUsagePeriodStart,
  parseInstallationLimits,
  usagePeriodKey,
  type AssistantUsageCounters
} from '../nlAssistant/aiBudget';

const ORDER_LOCK = 'official.nl-assistant.accounts.order';
const TEST_TIMEOUT_MS = 60_000;

const modelIdSchema = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/, 'That is not a model name. Pick one from the list, or leave it empty.');

const monthlyLimitSchema = z.number().int().min(0).max(ASSISTANT_USAGE_MAX).nullable().optional();
// null returns an account to the default context for its kind.
const contextTokensSchema = z.number().int().min(256).max(10_000_000).nullable().optional();

const createSchema = z.object({
  // Optional: a name is generated when none is given.
  label: z.string().trim().max(120).optional(),
  provider: z.enum(ASSISTANT_ACCOUNT_PROVIDERS),
  accessType: z.enum(ASSISTANT_ACCOUNT_ACCESS_TYPES),
  model: modelIdSchema.or(z.literal('')).optional(),
  endpoint: z.string().url().or(z.literal('')).optional(),
  apiKey: z.string().min(1).max(8192).optional(),
  conversationEnabled: z.boolean().optional(),
  enabled: z.boolean().optional(),
  monthlyCallLimit: monthlyLimitSchema,
  monthlyTokenLimit: monthlyLimitSchema,
  contextTokens: contextTokensSchema
}).strict().superRefine((value, ctx) => {
  if (value.accessType === 'subscription') {
    if (!(ASSISTANT_SUBSCRIPTION_PROVIDERS as readonly string[]).includes(value.provider)) {
      ctx.addIssue({ code: 'custom', path: ['provider'], message: 'Subscription accounts support OpenAI and Anthropic.' });
    }
    if (value.apiKey || value.endpoint) {
      ctx.addIssue({ code: 'custom', path: ['accessType'], message: 'Subscription accounts sign in instead of using a key or endpoint.' });
    }
  } else if (!value.apiKey?.trim()) {
    ctx.addIssue({ code: 'custom', path: ['apiKey'], message: 'API accounts need a key.' });
  }
});

const updateSchema = z.object({
  label: z.string().trim().min(1).max(120).optional(),
  model: modelIdSchema.optional(),
  tierModels: z.object({ fast: modelIdSchema.nullable().optional(), balanced: modelIdSchema.nullable().optional(), frontier: modelIdSchema.nullable().optional() }).strict().optional(),
  endpoint: z.string().url().or(z.literal('')).optional(),
  apiKey: z.string().min(1).max(8192).optional(),
  // null returns the account to its scope's setting.
  reasoningEffort: z.enum(ASSISTANT_REASONING_EFFORTS).nullable().optional(),
  conversationEnabled: z.boolean().optional(),
  enabled: z.boolean().optional(),
  monthlyCallLimit: monthlyLimitSchema,
  monthlyTokenLimit: monthlyLimitSchema,
  contextTokens: contextTokensSchema
}).strict();

const orderSchema = z.object({ accountIds: z.array(z.string().min(1)).min(1) }).strict();

const PROVIDER_NAMES: Record<string, string> = {
  openai: 'OpenAI', anthropic: 'Anthropic', google: 'Google Gemini', openrouter: 'OpenRouter', ollama: 'Ollama'
};

function generatedLabelBase(provider: string, accessType: string): string {
  return `${PROVIDER_NAMES[provider] ?? provider} ${accessType === 'subscription' ? 'subscription' : 'API'}`;
}

function isGeneratedSubscriptionLabel(label: string, provider: string): boolean {
  const base = generatedLabelBase(provider, 'subscription');
  return label === base || (label.startsWith(`${base} `) && /^\d+$/.test(label.slice(base.length + 1)));
}

function httpError(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode });
}

type AccountRow = Awaited<ReturnType<PrismaClient['assistantModelAccount']['findFirstOrThrow']>>;

/** The only shape that leaves the server; credentials never do. */
export function publicAssistantAccount(account: AccountRow, usage: AssistantUsageCounters = EMPTY_USAGE) {
  return {
    id: account.id,
    label: account.label,
    provider: account.provider,
    accessType: account.accessType,
    model: account.model,
    tierModels: tierModels(account),
    endpoint: account.endpoint ?? '',
    reasoningEffort: account.reasoningEffort,
    reasoningEfforts: ASSISTANT_REASONING_EFFORTS_BY_PROVIDER[account.provider as keyof typeof ASSISTANT_REASONING_EFFORTS_BY_PROVIDER] ?? [],
    enabled: account.enabled,
    conversationEnabled: account.conversationEnabled,
    position: account.position,
    credentialConfigured: Boolean(account.encryptedCredential),
    identity: account.identityJson,
    health: account.health,
    lastErrorCode: account.lastErrorCode,
    cooldownUntil: account.cooldownUntil?.toISOString() ?? null,
    lastCheckedAt: account.lastCheckedAt?.toISOString() ?? null,
    locality: assistantAccountLocality(account),
    contextTokens: account.contextTokens,
    effectiveContextTokens: assistantAccountContextTokens(account),
    monthlyCallLimit: account.monthlyCallLimit,
    monthlyTokenLimit: account.monthlyTokenLimit,
    usage
  };
}

function usageCounters(row: { calls: number; failedCalls: number; inputTokens: number; outputTokens: number } | undefined): AssistantUsageCounters {
  return row ? { calls: row.calls, failedCalls: row.failedCalls, inputTokens: row.inputTokens, outputTokens: row.outputTokens } : EMPTY_USAGE;
}

export class AssistantAccountsService {
  private readonly audit: PrismaAuditLogger;

  constructor(
    private readonly db: PrismaClient,
    private readonly config: AppConfig,
    private readonly options: { discoverOnChange?: boolean; catalog?: typeof listAssistantAccountModels; subscription?: AssistantAccountModelFactory | undefined; runtime?: AssistantSubscriptionRuntime | undefined } = {}
  ) {
    this.audit = new PrismaAuditLogger(db);
  }

  async list() {
    const now = new Date();
    const periodKey = usagePeriodKey(now);
    const [accounts, rows, setting] = await Promise.all([
      this.db.assistantModelAccount.findMany({ orderBy: { position: 'asc' } }),
      this.db.assistantModelUsage.findMany({ where: { periodKey }, orderBy: [{ subjectKind: 'asc' }, { subjectId: 'asc' }] }),
      this.db.botSetting.findUnique({ where: { key: ASSISTANT_INSTALLATION_BUDGET_SETTING }, select: { valueJson: true } })
    ]);
    const usage = (kind: string, id: string) => usageCounters(rows.find((row) => row.subjectKind === kind && row.subjectId === id));
    return {
      accounts: accounts.map((account) => publicAssistantAccount(account, usage('account', account.id))),
      budget: {
        periodKey,
        resetsAt: nextUsagePeriodStart(now).toISOString(),
        installation: { ...parseInstallationLimits(setting?.valueJson), usage: usage('installation', ASSISTANT_INSTALLATION_SUBJECT) },
        tasks: rows.filter(row => row.subjectKind === 'task').map(row => {
          const [pluginId, taskId, requested, served, model, accountId] = JSON.parse(row.subjectId) as string[];
          return { pluginId, taskId, requested, served, model, accountId, usage: usageCounters(row) };
        }),
        features: rows.filter((row) => row.subjectKind === 'plugin').map((row) => ({ pluginId: row.subjectId, usage: usageCounters(row) }))
      }
    };
  }

  /** Monthly limits for all accounts together; null fields mean no limit. */
  async setBudget(body: unknown) {
    const limits = assistantMonthlyLimitsSchema.parse(body);
    await this.db.botSetting.upsert({
      where: { key: ASSISTANT_INSTALLATION_BUDGET_SETTING },
      create: { key: ASSISTANT_INSTALLATION_BUDGET_SETTING, valueJson: limits,
        description: 'Monthly model-call and token limits for all assistant accounts together.' },
      update: { valueJson: limits }
    });
    await this.audit.record({ action: 'operator_console.assistant_budget.updated', targetJson: { setting: ASSISTANT_INSTALLATION_BUDGET_SETTING },
      metadataJson: limits });
    return this.list();
  }

  async create(body: unknown) {
    const input = createSchema.parse(body);
    const encryptedCredential = input.apiKey ? await new SecretStore(this.config).encryptSecretAsync(input.apiKey) : null;
    const account = await this.db.$transaction(async (tx) => {
      await this.lockOrder(tx);
      const last = await tx.assistantModelAccount.aggregate({ _max: { position: true } });
      let label = input.label;
      if (!label) {
        // API keys carry no email, so these name the provider until sign-in can do better.
        const base = generatedLabelBase(input.provider, input.accessType);
        const taken = new Set((await tx.assistantModelAccount.findMany({ select: { label: true } })).map((account) => account.label));
        label = base;
        for (let number = 2; taken.has(label); number += 1) label = `${base} ${number}`;
      }
      return tx.assistantModelAccount.create({
        data: {
          label,
          provider: input.provider,
          accessType: input.accessType,
          model: input.model || DEFAULT_ASSISTANT_MODEL_BY_PROVIDER[input.provider],
          endpoint: input.endpoint || null,
          enabled: input.enabled ?? true,
          conversationEnabled: input.conversationEnabled ?? true,
          position: (last._max.position ?? -1) + 1,
          monthlyCallLimit: input.monthlyCallLimit ?? null,
          monthlyTokenLimit: input.monthlyTokenLimit ?? null,
          contextTokens: input.contextTokens ?? null,
          encryptedCredential
        }
      });
    });
    if (this.options.discoverOnChange && account.enabled && account.accessType === 'api') void this.discoverTierModels(account);
    await this.record('created', account);
    return publicAssistantAccount(account);
  }

  async update(id: string, body: unknown) {
    const input = updateSchema.parse(body);
    const existing = await this.require(id);
    if (input.apiKey && existing.accessType !== 'api') throw httpError(400, 'Subscription accounts sign in instead of using a key.');
    if (input.endpoint && existing.accessType !== 'api') throw httpError(400, 'Subscription accounts do not use an endpoint.');
    if (input.reasoningEffort && !ASSISTANT_REASONING_EFFORTS_BY_PROVIDER[existing.provider as keyof typeof ASSISTANT_REASONING_EFFORTS_BY_PROVIDER]?.includes(input.reasoningEffort)) {
      throw httpError(400, 'This provider does not offer that reasoning effort.');
    }
    const account = await this.db.assistantModelAccount.update({
      where: { id },
      data: {
        ...(input.label !== undefined ? { label: input.label } : {}),
        ...(input.model !== undefined ? { model: input.model, balancedTierEnabled: true } : {}),
        ...(input.tierModels?.fast !== undefined ? { fastModel: input.tierModels.fast ?? '' } : {}),
        ...(input.tierModels?.frontier !== undefined ? { frontierModel: input.tierModels.frontier ?? '' } : {}),
        ...(input.tierModels?.balanced !== undefined ? { balancedTierEnabled: input.tierModels.balanced !== null,
          ...(input.tierModels.balanced && { model: input.tierModels.balanced }) } : {}),
        ...(input.endpoint !== undefined ? { endpoint: input.endpoint || null } : {}),
        ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
        ...(input.conversationEnabled !== undefined ? { conversationEnabled: input.conversationEnabled } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.monthlyCallLimit !== undefined ? { monthlyCallLimit: input.monthlyCallLimit } : {}),
        ...(input.monthlyTokenLimit !== undefined ? { monthlyTokenLimit: input.monthlyTokenLimit } : {}),
        ...(input.contextTokens !== undefined ? { contextTokens: input.contextTokens } : {}),
        ...(input.tierModels || input.model || input.apiKey || input.endpoint !== undefined ? { modelCooldowns: Prisma.DbNull } : {}),
        // A new key or model deserves a fresh start instead of an old penalty.
        ...(input.apiKey !== undefined || input.model !== undefined || input.endpoint !== undefined || input.reasoningEffort !== undefined ? {
          health: 'untested', lastErrorCode: null, consecutiveFailures: 0, cooldownUntil: null
        } : {}),
        ...(input.apiKey !== undefined ? { encryptedCredential: await new SecretStore(this.config).encryptSecretAsync(input.apiKey) } : {})
      }
    });
    if (this.options.discoverOnChange && account.enabled && (input.enabled || input.apiKey !== undefined || input.endpoint !== undefined)) void this.discoverTierModels(account);
    await this.record(input.enabled === undefined ? 'updated' : input.enabled ? 'activated' : 'deactivated', account);
    return publicAssistantAccount(account);
  }

  async reorder(body: unknown) {
    const { accountIds } = orderSchema.parse(body);
    await this.db.$transaction(async (tx) => {
      await this.lockOrder(tx);
      const existing = await tx.assistantModelAccount.findMany({ select: { id: true } });
      const known = new Set(existing.map((account) => account.id));
      if (new Set(accountIds).size !== accountIds.length || accountIds.length !== known.size || accountIds.some((id) => !known.has(id))) {
        // Another operator added or removed an account after this list was loaded.
        throw httpError(409, 'The account list changed. Reload it and try again.');
      }
      for (const [position, id] of accountIds.entries()) {
        await tx.assistantModelAccount.update({ where: { id }, data: { position } });
      }
    });
    await this.audit.record({ action: 'operator_console.assistant_account.reordered', targetJson: { accountIds } });
    return this.list();
  }

  async remove(id: string) {
    const account = await this.require(id);
    // Delete the sign-in first: if this fails the account stays listed and can be removed again.
    if (account.accessType === 'subscription') {
      const runtime = this.runtime();
      if (runtime) await assistantSubscriptionFetch(runtime, `/v1/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' });
    }
    await this.db.$transaction(async (tx) => {
      await this.lockOrder(tx);
      await tx.assistantModelAccount.delete({ where: { id } });
      const remaining = await tx.assistantModelAccount.findMany({ orderBy: { position: 'asc' }, select: { id: true } });
      for (const [position, entry] of remaining.entries()) {
        await tx.assistantModelAccount.update({ where: { id: entry.id }, data: { position } });
      }
    });
    await this.record('removed', account);
    return this.list();
  }

  async test(id: string) {
    const account = await this.require(id);
    const store = new PrismaAssistantAccountRouteStore(this.db);
    const record = account as AssistantAccountRecord;
    const now = new Date();
    try {
      const model = await assistantAccountModelFactory(this.config, { subscription: this.options.subscription })(record);
      const turn = await testAssistantModel(model, record.provider, AbortSignal.timeout(TEST_TIMEOUT_MS));
      await store.recordSuccess(record, new Date());
      return { answered: true as const, responseKind: turn.kind, account: publicAssistantAccount(await this.require(id)) };
    } catch (error) {
      const failure = classifyAssistantFailure(error);
      await store.recordFailure(record, failure, now);
      const failureDetail = assistantFailureDetail(error);
      return { answered: false as const, failureCode: failure.code, ...(failureDetail ? { failureDetail } : {}), account: publicAssistantAccount(await this.require(id)) };
    }
  }

  /** Run outside model dispatch. A manual selection wins any race with discovery. */
  async discoverTierModels(account: AccountRow) {
    if (account.fastModel !== null && account.frontierModel !== null) return;
    try {
      const ids = new Set<string>();
      await (this.options.catalog ?? listAssistantAccountModels)(account as AssistantAccountRecord, this.config, { runtime: this.runtime(),
        onConfirmed: models => models.forEach(model => ids.add(model.id)) });
      for (const tier of ['fast', 'frontier'] as const) {
        const field = tier === 'fast' ? 'fastModel' : 'frontierModel';
        const model = knownTierModel(account.provider, tier, ids);
        if (!model || account[field] !== null) continue;
        await this.db.assistantModelAccount.updateMany({ where: { id: account.id, enabled: true, [field]: null,
          endpoint: account.endpoint, encryptedCredential: account.encryptedCredential }, data: { [field]: model } });
      }
    } catch { logger.debug({ accountId: account.id }, 'Tier model catalog unavailable'); }
  }

  async discoverExistingTierModels() {
    const accounts = await this.db.assistantModelAccount.findMany({ where: { enabled: true, health: { not: 'needs_sign_in' },
      OR: [{ fastModel: null }, { frontierModel: null }] }, orderBy: { position: 'asc' } });
    for (const account of accounts) await this.discoverTierModels(account);
  }

  async models(id: string) {
    const account = await this.require(id);
    try {
      return await listAssistantAccountModels(account as AssistantAccountRecord, this.config, { runtime: this.runtime() });
    } catch (error) {
      const failure = classifyAssistantFailure(error);
      // Not a 5xx: the public gateway replaces those bodies, which would hide the reason.
      throw httpError(422, assistantFailureDetail(error) ?? (failure.code === 'subscription_not_signed_in' ? 'Sign in to list this account\'s models.' : `Could not list models (${failure.code}).`));
    }
  }

  async startLogin(id: string) {
    const account = await this.requireSubscription(id);
    const login = await assistantSubscriptionFetch(this.requireRuntime(), this.loginPath(id), {
      method: 'POST', body: JSON.stringify({ provider: account.provider })
    });
    await this.record('sign_in_started', account);
    return login;
  }

  async loginState(id: string) {
    await this.requireSubscription(id);
    const login = await assistantSubscriptionFetch(this.requireRuntime(), this.loginPath(id)) as { status?: string; identity?: unknown } | null;
    if (login?.status === 'succeeded') {
      // Polled repeatedly; only the first sight of a finished sign-in changes the row.
      const updated = await this.db.assistantModelAccount.updateMany({
        where: { id, health: { not: 'ready' } },
        data: { health: 'ready', identityJson: (login.identity ?? {}) as Prisma.InputJsonValue, lastErrorCode: null,
          consecutiveFailures: 0, cooldownUntil: null, lastCheckedAt: new Date() }
      });
      if (updated.count > 0) {
        const account = await this.require(id);
        const email = (login.identity as { email?: unknown } | undefined)?.email;
        // A name the operator chose is theirs; only a generated one follows the signed-in email.
        if (typeof email === 'string' && email.trim() && isGeneratedSubscriptionLabel(account.label, account.provider)) {
          await this.db.assistantModelAccount.update({ where: { id }, data: { label: email.trim().slice(0, 120) } });
        }
        if (this.options.discoverOnChange && account.enabled) void this.discoverTierModels(account);
        await this.record('signed_in', await this.require(id));
      }
    }
    return login;
  }

  async submitLoginCode(id: string, body: unknown) {
    await this.requireSubscription(id);
    const { code } = z.object({ code: z.string().trim().min(1).max(2048) }).strict().parse(body);
    return assistantSubscriptionFetch(this.requireRuntime(), `${this.loginPath(id)}/code`, { method: 'POST', body: JSON.stringify({ code }) });
  }

  async cancelLogin(id: string) {
    await this.requireSubscription(id);
    return assistantSubscriptionFetch(this.requireRuntime(), this.loginPath(id), { method: 'DELETE' });
  }

  private loginPath(id: string): string { return `/v1/accounts/${encodeURIComponent(id)}/login`; }

  private runtime(): AssistantSubscriptionRuntime | undefined {
    return this.options.runtime ?? assistantSubscriptionRuntimeFromEnv();
  }

  private requireRuntime(): AssistantSubscriptionRuntime {
    const runtime = this.runtime();
    if (!runtime) throw httpError(503, 'Subscription sign-in is not available on this deployment.');
    return runtime;
  }

  private async requireSubscription(id: string): Promise<AccountRow> {
    const account = await this.require(id);
    if (account.accessType !== 'subscription') throw httpError(400, 'Only subscription accounts sign in.');
    return account;
  }

  private async require(id: string): Promise<AccountRow> {
    const account = await this.db.assistantModelAccount.findUnique({ where: { id } });
    if (!account) throw httpError(404, 'Assistant account not found.');
    return account;
  }

  private async lockOrder(tx: Prisma.TransactionClient): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${ORDER_LOCK}, 0))`;
  }

  private async record(event: string, account: AccountRow): Promise<void> {
    await this.audit.record({
      action: `operator_console.assistant_account.${event}`,
      targetJson: { accountId: account.id, label: account.label, provider: account.provider, accessType: account.accessType }
    });
  }
}
