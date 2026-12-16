import { learningVoiceWhere, voiceSource } from './namedVoices';
import type { AppliedProfile } from './modelTiers';
import { Prisma, type AssistantHumourCandidate, type PrismaClient } from '@prisma/client';
import type { AppConfig } from '../config/runtimeConfig';
import { logger } from '../logging/logger';
import { classifyAssistantFailure, PrismaAssistantAccountRouteStore } from './accounts';
import type { AssistantQuotaConfig } from './config';
import { scopedHumour, taughtHumourPractices } from './palhacoteCore';
import { conversationSetting, readConversationSetting } from './personalityArchiveLearning';
import { semanticHumourExchange } from './palhacoteCoreArchive';
import {
  cachedHumourResult, type CachedHumourResult, parseSemanticHumourBatch, semanticHumourFingerprint,
  semanticHumourSchema, semanticHumourSystem, type SemanticExchange
} from './palhacoteCoreSemantic';
import { readSemanticHumourPolicy, semanticHumourQuotaRemaining, semanticHumourQuotaKey, semanticHumourSince, type SemanticHumourPolicy } from './palhacoteCoreSemanticConfig';
import { humourModelRoutes, humourClassifier } from './palhacoteCoreSemanticProvider';
import { purgeSemanticHumour, setSemanticHumourEvidence } from './palhacoteCoreSemanticStore';
import { practiceSummary, refreshPersonalitySummary } from './personalityStore';
import { personalitySources, selectedPersonalitySources } from './personalitySources';
import { PrismaAssistantQuotaStore, type AssistantQuotaStore } from './quota';
import { estimatePromptTokens, monthlyLimitReached, resolveAssistantScopeLocality } from './aiRouting';
import { humourTask } from './modelTiers';
import type { AiModelTier } from '../../../packages/plugin-sdk/src/ai';
import { usageTotals, type TaskUsage, nextUsagePeriodStart, PrismaAssistantBudgetStore, type AssistantBudgetStore } from './aiBudget';

/** Charged for humour recognition's model calls in the monthly counters. */
export const SEMANTIC_HUMOUR_TASK_ID = 'core.semantic-humour';

const minute = 60_000;
const day = 24 * 60 * minute;
const leaseMs = 5 * minute;
const reviewedInterval = 15 * minute;
const maxChecks = 12;

type Tx = Prisma.TransactionClient;
export type SemanticHumourTarget = { profileId: string; scopeId: string; botIdentityId: string; archiveSince: Date };
type Exchange = NonNullable<Awaited<ReturnType<typeof semanticHumourExchange>>>;
type Classifier = NonNullable<Awaited<ReturnType<typeof humourClassifier>>>;
type Work = { row: AssistantHumourCandidate; exchange: Exchange; key: string };
type Outcome = { status: string; result?: CachedHumourResult; retryAt?: Date; attempts?: number; hit?: boolean;
  inputTokens?: number; outputTokens?: number };

function quota(daily: number, monthly: number): AssistantQuotaConfig {
  return { enabled: true, mode: 'enforce', accountDailyLimit: daily, accountMonthlyLimit: monthly, scopeDailyLimit: null };
}

function promptData(exchanges: SemanticExchange[]) {
  return JSON.stringify(exchanges.map(({ remark, setup, operatorTaught }, index) => ({ ...(operatorTaught && { operatorTaught }), id: 'e' + (index + 1), remark, setup })));
}

function fits(exchanges: Exchange[], limit: number) {
  // Reserve room for the request envelope, including the configured model name.
  return Buffer.byteLength(JSON.stringify({ system: semanticHumourSystem, schema: semanticHumourSchema, data: promptData(exchanges) })) + 768 <= limit;
}

export class AssistantSemanticHumourWorker {
  private inFlight?: Promise<void> | undefined;
  private readonly abort = new AbortController();
  private readonly nextRun = new Map<string, number>();
  private readonly quotas: AssistantQuotaStore;
  private readonly budget: AssistantBudgetStore;
  private readonly accounts: PrismaAssistantAccountRouteStore;

  constructor(private readonly db: PrismaClient, private readonly config: AppConfig,
    private readonly binding: string, private readonly account: string, private readonly bot: () => string | undefined,
    private readonly createClassifier = humourClassifier, quotaStore?: AssistantQuotaStore, budgetStore?: AssistantBudgetStore) {
    this.quotas = quotaStore ?? new PrismaAssistantQuotaStore(db, account, binding);
    this.budget = budgetStore ?? new PrismaAssistantBudgetStore(db);
    this.accounts = new PrismaAssistantAccountRouteStore(db);
  }

  kick(target: SemanticHumourTarget, policy: SemanticHumourPolicy) {
    const now = Date.now();
    if (this.inFlight || this.abort.signal.aborted || (this.nextRun.get(target.scopeId) ?? 0) > now) return;
    if (this.nextRun.size >= 500) {
      for (const [scopeId, next] of this.nextRun) if (next <= now) this.nextRun.delete(scopeId);
    }
    this.nextRun.set(target.scopeId, now + policy.config.intervalSeconds * 1000);
    this.inFlight = this.advance(target, policy).catch(error => {
      logger.warn({ errorName: error instanceof Error ? error.name : 'unknown' }, 'Semantic humour processing deferred');
    }).finally(() => { this.inFlight = undefined; });
  }

  async stop() {
    this.abort.abort();
    await this.inFlight;
  }

  async advance(target: SemanticHumourTarget, policy: SemanticHumourPolicy, now = new Date()) {
    if (policy.config.mode === 'deterministic' || this.abort.signal.aborted || this.bot() !== target.botIdentityId) return;
    const rows = await this.claim(target, now);
    if (!rows.length) return;
    const inspection = await this.db.$transaction(async tx => {
      const scope = await this.scope(tx, target);
      if (!scope) return;
      const items = [];
      for (const row of rows) items.push({ row, ...(await this.inspect(tx, row, scope, now)) });
      return { scope, items };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 10_000 });
    if (!inspection) return;

    const outcomes = new Map<string, Outcome>();
    const pending: Work[] = [];
    const { items, scope } = inspection;
    const { config } = scope.policy;
    for (const { row, exchange, key } of items) {
      if (!exchange || !key) continue;
      const cache = cachedHumourResult.safeParse(row.result);
      if (row.inputKey === key && cache.success) {
        outcomes.set(row.id, { status: cache.data.verdict, result: cache.data, hit: true });
      } else if (row.inputKey === key && row.attempts > config.retries) {
        outcomes.set(row.id, { status: row.status === 'invalid' ? 'invalid' : 'exhausted', attempts: row.attempts });
      } else if (!fits([exchange], config.inputBytes)) {
        outcomes.set(row.id, { status: 'oversize' });
      } else if (pending.length < config.batchSize && fits([...pending.map(item => item.exchange), exchange], config.inputBytes)) {
        pending.push({ row, exchange, key });
      }
    }

    if (pending.length && !this.abort.signal.aborted) {
      const attempted = new Set<string>();
      const call = await this.dispatchModels(target, scope, pending, now, attempted);
      if (call.kind === 'classified') {
        for (const [index, item] of pending.entries()) {
          const result = call.results[index];
          outcomes.set(item.row.id, { status: result?.verdict ?? 'invalid', ...(result ? { result } : { attempts: config.retries + 1 }),
            ...(index === 0 && { inputTokens: call.inputTokens ?? 0, outputTokens: call.outputTokens ?? 0 }) });
        }
        if (call.provider === 'ollama' && config.mode === 'hybrid' && config.cloudAccountId) {
          const ambiguous = pending.filter(item => outcomes.get(item.row.id)?.result?.verdict === 'ambiguous');
          if (ambiguous.length) {
            const current = await this.db.$transaction(async tx => {
              const next = await this.scope(tx, target);
              if (!next || next.route !== scope.route || next.policy.config.mode !== 'hybrid' ||
                  JSON.stringify(next.policy) !== JSON.stringify(scope.policy)) return [];
              const eligible: Work[] = [];
              for (const work of ambiguous) {
                const fresh = await this.inspect(tx, work.row, next, new Date());
                if (fresh && fresh.key === work.key) eligible.push({ ...work, exchange: fresh.exchange });
              }
              return eligible;
            }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 10_000 });
            if (current.length && !this.abort.signal.aborted) {
              const advanced = await this.dispatchModels(target, scope, current, now, attempted, true);
              if (advanced.kind === 'classified') {
                for (const [index, item] of current.entries()) {
                  const prior = outcomes.get(item.row.id)!;
                  const result = advanced.results[index];
                  outcomes.set(item.row.id, { ...prior, ...(result && { status: result.verdict, result }),
                    ...(index === 0 && { inputTokens: (prior.inputTokens ?? 0) + (advanced.inputTokens ?? 0),
                      outputTokens: (prior.outputTokens ?? 0) + (advanced.outputTokens ?? 0) }) });
                }
              }
            }
          }
        }
      } else {
        for (const work of pending) {
          const attempts = (work.row.inputKey === work.key ? work.row.attempts : 0) + (call.kind === 'error' ? 1 : 0);
          const retryAt = call.kind === 'budget' ? call.retryAt
            : new Date(+now + (call.kind === 'error' ? 2 ** attempts : 5) * minute);
          outcomes.set(work.row.id, { status: call.kind, attempts, retryAt });
        }
      }
    }
    if (!this.abort.signal.aborted) await this.commit(target, scope, items, outcomes, new Date());
  }

  private async claim(target: SemanticHumourTarget, now: Date) {
    const source = { profileId: target.profileId, ...voiceSource(target) };
    const due = { ...source, nextCheckAt: { lte: now },
      OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] };
    const rows = await this.db.$transaction(async tx => {
      const candidate = await tx.assistantHumourCandidate.findFirst({ where: due, select: { id: true } });
      if (!candidate) return [];
      const [locked] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "AssistantScopePersonality"
        WHERE id = ${target.profileId} AND "unitId"=${target.scopeId}
          AND EXISTS (SELECT 1 FROM "Bot" b JOIN "WhatsAppAccount" a ON a.id=b."whatsAppAccountId"
            WHERE b.id="AssistantScopePersonality"."ownerBotId" AND a."identityId"=${target.botIdentityId})
          AND mode <> 'PAUSED' FOR UPDATE`;
      if (!locked || await tx.assistantHumourCandidate.findFirst({
        where: { ...source, leaseUntil: { gt: now } }, select: { id: true }
      })) return [];
      const rows = await tx.assistantHumourCandidate.findMany({ where: due, take: maxChecks, orderBy: [{ nextCheckAt: 'asc' }, { id: 'asc' }] });
      const leaseUntil = new Date(+now + leaseMs);
      if (rows.length) await tx.assistantHumourCandidate.updateMany({
        where: { ...source, id: { in: rows.map(row => row.id) } }, data: { leaseUntil }
      });
      return rows.map(row => ({ ...row, leaseUntil }));
    });
    return rows;
  }

  private async scope(tx: Tx, target: SemanticHumourTarget) {
    if (this.bot() !== target.botIdentityId || this.abort.signal.aborted) return;
    const profile = await tx.assistantScopePersonality.findFirst({
      where: learningVoiceWhere(target.profileId, target, this.account, this.binding),
      select: { summary: true, generation: true }
    });
    if (!profile) return;
    const policy = await readSemanticHumourPolicy(tx, this.account, target.scopeId, target.botIdentityId);
    if (!policy || policy.config.mode === 'deterministic') return;
    const learning = await tx.runtimeSetting.findUnique({
      where: { whatsAppAccountId_key: conversationSetting(this.account, target.scopeId, target.botIdentityId) }, select: { valueJson: true }
    });
    const archive = readConversationSetting(learning?.valueJson);
    if (archive?.profileId !== target.profileId || archive.since !== target.archiveSince.toISOString()) return;
    const scopeGroups = await personalitySources(tx, target.scopeId, this.binding);
    const groups = new Set(await selectedPersonalitySources(tx, target, this.account, scopeGroups));
    const local = policy.config.localAccountId ? await tx.assistantModelAccount.findUnique({ where: { id: policy.config.localAccountId } }) : null;
    // A scope that keeps AI local never escalates, whatever the humour mode says.
    const keepLocal = await resolveAssistantScopeLocality(tx, target.scopeId) === 'local-only';
    const cloud = !keepLocal && policy.config.mode === 'hybrid' && policy.config.cloudAccountId
      ? await tx.assistantModelAccount.findUnique({ where: { id: policy.config.cloudAccountId } }) : null;
    const route = JSON.stringify([this.binding, target.profileId, policy.config.mode,
      ...[local, cloud].map(row => row &&
        [row.id, row.provider, row.model, row.endpoint, row.reasoningEffort, row.enabled, Boolean(row.encryptedCredential),
          ...(row.fastModel || row.frontierModel || row.balancedTierEnabled === false ? [row.fastModel, row.frontierModel, row.balancedTierEnabled] : [])])]);
    return { profile, policy, groups, route, keepLocal, accounts: [local, cloud].filter(row => row !== null), since: semanticHumourSince(policy, target.archiveSince) };
  }

  private async inspect(tx: Tx, row: AssistantHumourCandidate, scope: Scope, now: Date) {
    if (!scope.groups.has(row.chatId) || +row.discoveredAt + scope.policy.config.retentionDays * day <= +now) return;
    const exchange = await semanticHumourExchange(tx, { runtimeBindingId: this.binding, chatId: row.chatId }, row.targetId, scope.since, now);
    if (!exchange || scopedHumour(practiceSummary(scope.profile.summary), exchange.remark, exchange.setup)?.keepSerious) return;
    return { exchange, key: semanticHumourFingerprint(exchange, scope.route) };
  }

  private async dispatchModels(target: SemanticHumourTarget, scope: Scope, work: Work[], now: Date,
    attempted: Set<string>, cloudOnly = false) {
    const { config } = scope.policy;
    const [budget, remaining] = await Promise.all([this.budget.snapshot(now),
      semanticHumourQuotaRemaining(this.db, this.binding, target.scopeId, target.botIdentityId, config, now)]);
    const cloudAllowance = remaining.cloudDailyRemaining > 0 && remaining.cloudMonthlyRemaining > 0;
    const tomorrow = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
    if (monthlyLimitReached(budget.installation.limits, usageTotals(budget.installation.usage)) || !remaining.monthlyRemaining)
      return { kind: 'budget' as const, retryAt: nextUsagePeriodStart(now) };
    if (!remaining.dailyRemaining) return { kind: 'budget' as const, retryAt: tomorrow };
    const promptTokens = estimatePromptTokens(semanticHumourSystem.length + JSON.stringify(semanticHumourSchema).length + promptData(work.map(item => item.exchange)).length);
    const plan = humourModelRoutes(config, scope.keepLocal, scope.accounts, now, { budget, cloudAllowance, promptTokens });
    let last: Awaited<ReturnType<AssistantSemanticHumourWorker['dispatch']>> = { kind: 'unavailable' };
    for (const account of plan.attempts) {
      const key = JSON.stringify([account.id, account.model, account.selectedEffort]);
      const modelKey = JSON.stringify([account.id, account.model]);
      if ((cloudOnly && account.provider !== 'openai') || attempted.has(key) || attempted.has(modelKey)) continue;
      attempted.add(key);
      last = await this.dispatch(target, scope, work, account, now);
      if (last.kind === 'error' && last.routeUnavailable) attempted.add(modelKey);
      if (last.kind === 'classified' || last.kind === 'budget' || this.abort.signal.aborted) return last;
    }
    if (!plan.attempts.length && plan.skipped.some(skip => skip.code === 'budget')) return { kind: 'budget' as const, retryAt: nextUsagePeriodStart(now) };
    if (!plan.attempts.length && !cloudAllowance && config.mode === 'hybrid') return { kind: 'budget' as const,
      retryAt: remaining.cloudMonthlyRemaining ? tomorrow : nextUsagePeriodStart(now) };
    return last;
  }

  private async dispatch(target: SemanticHumourTarget, scope: Scope, work: Work[],
    account: Scope['accounts'][number] & AppliedProfile, now: Date) {
    const { config } = scope.policy;
    const provider = account.provider === 'openai' ? 'openai' : 'ollama';
    const taskUsage = { owner: 'official.nl-assistant', taskId: humourTask.id, requested: humourTask.tier, served: account.servedTier, model: account.model, effort: account.selectedEffort };
    if (!account || this.abort.signal.aborted || this.bot() !== target.botIdentityId) return { kind: 'unavailable' as const };
    const routeAccount = { ...account, provider, accessType: 'api' } as const;
    try {
      const classifier: Classifier | undefined = await this.createClassifier(this.config, account, provider);
      if (!classifier) return { kind: 'unavailable' as const };
      const budget = await this.quotas.reserve({ quotaKey: semanticHumourQuotaKey(target.scopeId), scopeId: target.scopeId,
        actorIdentityId: target.botIdentityId, provider: 'semantic-humour', now,
        quota: quota(config.dailyRequests, config.monthlyRequests), ...(provider === 'openai' && {
          additionalQuotas: [{ key: semanticHumourQuotaKey(target.scopeId, true), config: quota(config.dailyEscalations, config.monthlyEscalations) }]
        }) });
      if (budget.kind === 'blocked') return { kind: 'budget' as const, retryAt: new Date(budget.blocked.retryAfter) };
      const exchanges = await this.db.$transaction(async tx => {
        const latest = await this.scope(tx, target);
        if (!latest || latest.route !== scope.route || latest.profile.generation !== scope.profile.generation ||
            JSON.stringify(latest.policy) !== JSON.stringify(scope.policy)) return;
        const current = [];
        for (const item of work) {
          const fresh = await this.inspect(tx, item.row, latest, new Date());
          if (!fresh || fresh.key !== item.key ||
              !humourModelRoutes(config, latest.keepLocal, latest.accounts, now).attempts.some(row => row.id === account.id && row.model === account.model && row.selectedEffort === account.selectedEffort)) return;
          current.push(fresh.exchange);
        }
        return current;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 10_000 });
      if (!exchanges) return { kind: 'unavailable' as const };
      const reservation = await this.budget.reserveCall({ account, pluginId: SEMANTIC_HUMOUR_TASK_ID, taskUsage, now });
      if (reservation.kind === 'blocked') return { kind: 'budget' as const, retryAt: nextUsagePeriodStart(now) };
      const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(config.timeoutSeconds * 1000)]);
      let response: Awaited<ReturnType<Classifier>>;
      try {
        signal.throwIfAborted();
        response = await classifier({ selectedEffort: account.selectedEffort, system: semanticHumourSystem, data: promptData(exchanges), schema: semanticHumourSchema,
          inputBytes: config.inputBytes, outputTokens: config.outputTokens, signal });
      } catch (error) {
        await this.recordCall(account.id, taskUsage, now, true, 0, 0);
        if (this.abort.signal.aborted) return { kind: 'unavailable' as const };
        const failure = classifyAssistantFailure(signal.aborted ? signal.reason : error, routeAccount);
        const routeUnavailable = failure.kind !== 'rejected';
        if (routeUnavailable) {
          await this.accounts.recordFailure(routeAccount, failure, new Date()).catch(() => {
            logger.warn('Semantic humour account state update deferred');
          });
        }
        return { kind: 'error' as const, routeUnavailable };
      }
      await this.recordCall(account.id, taskUsage, now, false, response.inputTokens ?? 0, response.outputTokens ?? 0);
      await this.accounts.recordSuccess(routeAccount, new Date()).catch(() => {
        logger.warn('Semantic humour account state update deferred');
      });
      return { kind: 'classified' as const, provider, ...response, results: parseSemanticHumourBatch(response.text, exchanges, provider) };
    } catch {
      return { kind: 'error' as const, routeUnavailable: false };
    }
  }

  private async recordCall(accountId: string, taskUsage: TaskUsage, now: Date, failed: boolean, inputTokens: number, outputTokens: number) {
    await this.budget.recordCall({ accountId, pluginId: SEMANTIC_HUMOUR_TASK_ID, taskUsage, now, failed, inputTokens, outputTokens })
      .catch((error: unknown) => logger.warn({ errorName: error instanceof Error ? error.name : 'unknown' }, 'Semantic humour usage update deferred'));
  }

  private async commit(target: SemanticHumourTarget, previous: Scope, items: Array<{ row: AssistantHumourCandidate; key?: string | undefined }>,
    outcomes: Map<string, Outcome>, now: Date) {
    await this.db.$transaction(async tx => {
      const [locked] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "AssistantScopePersonality"
        WHERE id = ${target.profileId} AND generation = ${previous.profile.generation} AND mode <> 'PAUSED' FOR UPDATE`;
      if (!locked) return;
      const scope = await this.scope(tx, target);
      if (!scope || scope.route !== previous.route || JSON.stringify(scope.policy) !== JSON.stringify(previous.policy)) return;
      const affected = new Set<string>();
      const expired: string[] = [];
      const source = voiceSource(target);
      for (const { row, key } of items) {
        const current = await tx.assistantHumourCandidate.findFirst({
          where: { profileId: row.profileId, ...source, id: row.id, leaseUntil: row.leaseUntil }, select: { id: true }
        });
        if (!current) continue;
        if (!scope.groups.has(row.chatId) || +row.discoveredAt + scope.policy.config.retentionDays * day <= +now) {
          expired.push(row.id);
          continue;
        }
        const fresh = await this.inspect(tx, row, scope, now);
        const outcome = fresh && fresh.key === key ? outcomes.get(row.id) : undefined;
        const result = outcome?.result;
        const status = !fresh ? 'ineligible' : outcome?.status ?? 'pending';
        const nextCheckAt = outcome?.retryAt ?? new Date(+now +
          (status === 'pending' ? scope.policy.config.intervalSeconds * 1000 : reviewedInterval));
        await tx.assistantHumourCandidate.updateMany({
          where: { profileId: row.profileId, ...source, id: row.id, leaseUntil: row.leaseUntil },
          data: { leaseUntil: null, nextCheckAt, status,
            ...(!fresh && (row.inputKey || row.result || row.sourceIds.length > 0) && {
              inputKey: null, result: Prisma.DbNull, sourceIds: [], attempts: 0
            }),
            ...(fresh && outcome && { inputKey: fresh.key, attempts: outcome.attempts ?? 0,
              ...(result ? { result } : row.inputKey !== fresh.key ? { result: Prisma.DbNull } : {}), ...(outcome.hit && { cacheHits: { increment: 1 } }),
              ...(outcome.inputTokens && { inputTokens: { increment: outcome.inputTokens } }),
              ...(outcome.outputTokens && { outputTokens: { increment: outcome.outputTokens } }) }),
            ...(fresh && row.sourceIds.join('\0') !== fresh.exchange.sourceIds.join('\0') && { sourceIds: fresh.exchange.sourceIds }) }
        });
        const observation = result?.verdict === 'humour' && fresh ? { ...fresh.exchange, practices: fresh.exchange.operatorTaught
          ? result.practices.map(practice => 'humour|operator|' + practice.split('|')[2])
            .filter(practice => !taughtHumourPractices(fresh.exchange.remark, fresh.exchange.setup).includes(practice)) : result.practices } : undefined;
        for (const practice of await setSemanticHumourEvidence(tx, row, observation)) affected.add(practice);
      }
      if (affected.size) await refreshPersonalitySummary(tx, target.profileId, practiceSummary(scope.profile.summary), [...affected]);
      if (expired.length) await purgeSemanticHumour(tx, target.profileId, { ...source, id: { in: expired } });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15_000 });
  }
}

type Scope = NonNullable<Awaited<ReturnType<AssistantSemanticHumourWorker['scope']>>>;
