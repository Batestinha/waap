import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { isValidLocale, normalizeLocale } from '../i18n/locale';
import { qualificationFingerprint, qualifiedTranslationFingerprints } from '../i18n/routedTranslation';
import { prepareTranslationBatch } from '../i18n/translationBatch';
import { hasAvailableTaskAccount, PrismaAssistantAccountRouteStore, type AssistantAccountRecord } from '../nlAssistant/accounts';
import { PrismaAssistantBudgetStore, usageTotals, type AssistantBudgetSnapshot } from '../nlAssistant/aiBudget';
import {
  ASSISTANT_CONVERSATION_TASK, ASSISTANT_TURN_OUTPUT_TOKENS, assistantAccountIsCooling, assistantAccountLocality,
  monthlyLimitReached, planAssistantRoute, resolveAssistantScopeLocality, type AssistantScopeLocality, type AssistantTaskLocality
} from '../nlAssistant/aiRouting';
import { assistantConfigSchema } from '../nlAssistant/config';
import { readSemanticHumourPolicy, semanticHumourQuotaRemaining } from '../nlAssistant/palhacoteCoreSemanticConfig';
import { eligibleHumourAccount, firstHumourProvider, selectedHumourAccounts } from '../nlAssistant/palhacoteCoreSemanticProvider';
import { conversationSetting, readConversationSetting } from '../nlAssistant/personalityArchiveLearning';
import { PluginManager } from '../pluginRuntime/manager/pluginManager';
import type { AiRoutingPreview, PreviewAccount, TaskRoutePreview } from './aiRoutingContract';
import { pluginSettingsPath } from './pluginSettingsLayout';

const id = z.string().trim().min(1).max(240);
const locale = z.string().trim().max(63).refine(isValidLocale, 'Enter a language tag such as en or pt-PT.').transform(normalizeLocale);
const querySchema = z.object({
  runtimeBindingId: id.optional(), scopeId: id.optional(),
  sourceLocale: locale.default('en'), targetLocale: locale.default('pt-PT')
}).strict().refine(q => Boolean(q.runtimeBindingId) === Boolean(q.scopeId), 'Select a bot and one of its scopes.');

const replyConfig = assistantConfigSchema.pick({ enabled: true, model: true });
const assistantId = ASSISTANT_CONVERSATION_TASK.pluginId;

async function readScope(db: PrismaClient, runtimeBindingId: string, scopeId: string) {
  const scope = await db.scope.findFirst({ where: { id: scopeId, account: { runtimeBinding: { id: runtimeBindingId } } },
    select: { name: true, whatsAppAccountId: true, account: { select: { identityId: true } } } });
  if (!scope) throw Object.assign(new Error('This scope is unavailable for the selected bot.'), { statusCode: 404 });
  const accountId = scope.whatsAppAccountId;
  const manager = new PluginManager(db, [], undefined, { whatsAppAccountId: accountId, runtimeBindingId });
  const [instance, locality] = await Promise.all([
    manager.resolveScopeInstanceConfig(assistantId, scopeId), resolveAssistantScopeLocality(db, scopeId, accountId)
  ]);
  const params = new URLSearchParams({ runtimeBindingId, scopeId });
  return { name: scope.name, scopeId, runtimeBindingId, accountId, identityId: scope.account.identityId, locality,
    enabled: instance.enabled, reply: replyConfig.safeParse(instance.config),
    localityHref: '/bot/scopes?' + params + '&scopeTab=ai',
    assistantHref: pluginSettingsPath(assistantId) + '?' + params };
}
type Scope = Awaited<ReturnType<typeof readScope>>;

function publicAccount(account: AssistantAccountRecord, now: Date): PreviewAccount {
  return { id: account.id, label: account.label, model: account.model, locality: assistantAccountLocality(account),
    cooling: assistantAccountIsCooling(account, now) };
}

function outcome(task: TaskRoutePreview['task'], status: string, reason: string, accounts: PreviewAccount[] = []): TaskRoutePreview {
  return { task, status, reason, accounts };
}

function routed(task: 'conversations' | 'translation', available: AssistantAccountRecord[], scope: AssistantScopeLocality,
  locality: AssistantTaskLocality, promptTokens: number, outputTokens: number, budget: AssistantBudgetSnapshot, now: Date): TaskRoutePreview {
  const fallback = task === 'translation' ? 'Stored wording' : 'Unavailable';
  if (monthlyLimitReached(budget.installation.limits, usageTotals(budget.installation.usage))) {
    return outcome(task, fallback, 'The installation has reached its monthly AI limit.');
  }
  const callable = available.filter(account => account.accessType === 'subscription' || Boolean(account.encryptedCredential));
  const plan = planAssistantRoute({ accounts: callable, scope, task: locality, promptTokens, outputTokens, now,
    usage: accountId => usageTotals(budget.accounts.get(accountId)) });
  const accounts = plan.attempts.map(account => publicAccount(account, now));
  if (accounts.length) {
    const first = accounts[0]!;
    return outcome(task, first.locality === 'cloud' ? 'Cloud' : 'Local',
      first.cooling ? 'All eligible accounts are cooling down. The router can try them as a last resort.'
        : task === 'translation' ? 'These accounts are approved for this language direction, in attempt order.'
          : 'These accounts accept conversation requests, in attempt order.', accounts);
  }
  const reasons = { locality: 'excluded by the locality policy', budget: 'at the monthly limit', context: 'too little model context' };
  const skipped = [...new Set(plan.skipped.map(item => reasons[item.code]))];
  return outcome(task, fallback, skipped.length ? 'No eligible account (' + skipped.join(', ') + ').'
    : 'No enabled, signed-in account is eligible.');
}

function conversations(accounts: AssistantAccountRecord[], scope: Scope | null, budget: AssistantBudgetSnapshot, now: Date) {
  if (scope && !scope.enabled) return outcome('conversations', 'Disabled', 'AI Assistant is disabled in this scope.');
  if (scope && !scope.reply.success) return outcome('conversations', 'Unavailable', 'The saved assistant settings are invalid.');
  const config = scope?.reply.data;
  if (config && !config.enabled) return outcome('conversations', 'Disabled', 'Assistant replies are disabled in this scope.');
  if (config?.model.provider === 'deterministic') return outcome('conversations', 'Deterministic replies', 'This scope uses the built-in reply mode.');
  const pool = accounts.filter(account => account.conversationEnabled);
  if (!hasAvailableTaskAccount(pool, ASSISTANT_CONVERSATION_TASK, now)) {
    return outcome('conversations', 'Deterministic replies', 'There is no available cloud account enabled for conversations.');
  }
  return routed('conversations', pool, scope?.locality ?? 'any', ASSISTANT_CONVERSATION_TASK.locality,
    0, ASSISTANT_TURN_OUTPUT_TOKENS, budget, now);
}

async function humour(db: PrismaClient, accounts: AssistantAccountRecord[], scope: Scope | null,
  budget: AssistantBudgetSnapshot, now: Date): Promise<TaskRoutePreview> {
  const task = 'humour';
  const capped = (account: AssistantAccountRecord) => monthlyLimitReached(account, usageTotals(budget.accounts.get(account.id)));
  const installationCapped = monthlyLimitReached(budget.installation.limits, usageTotals(budget.installation.usage));
  if (!scope) {
    const compatible = accounts.filter(account => account.encryptedCredential &&
      (eligibleHumourAccount(account, 'openai') || eligibleHumourAccount(account, 'ollama')));
    const available = installationCapped ? [] : compatible.filter(account => !capped(account));
    return outcome(task, available.length ? 'Available to scopes' : 'Unavailable',
      installationCapped ? 'The installation has reached its monthly AI limit.'
        : compatible.length && !available.length ? 'The compatible accounts have reached their monthly limits.'
          : 'Each scope selects its own classification accounts and approves cloud processing in Personality.',
      available.map(account => publicAccount(account, now)));
  }
  const { identityId, accountId, runtimeBindingId, scopeId } = scope;
  const policy = identityId && await readSemanticHumourPolicy(db, accountId, scopeId, identityId);
  if (!identityId || !policy || policy.config.mode === 'deterministic') {
    return outcome(task, 'Deterministic only', 'This scope recognises humour using built-in rules.');
  }
  const config = policy.config;
  const [profile, learning, remaining] = await Promise.all([
    db.assistantScopePersonality.findUnique({ where: { botIdentityId_scopeId: { botIdentityId: identityId, scopeId } }, select: { id: true, mode: true } }),
    db.runtimeSetting.findUnique({ where: { whatsAppAccountId_key: conversationSetting(accountId, scopeId, identityId) }, select: { valueJson: true } }),
    semanticHumourQuotaRemaining(db, runtimeBindingId, scopeId, identityId, config, now)
  ]);
  const selectedIds = [config.localAccountId, config.cloudAccountId].filter((id): id is string => Boolean(id));
  const missing = selectedIds.filter(id => !accounts.some(account => account.id === id));
  const inactive = missing.length ? await db.assistantModelAccount.findMany({ where: { id: { in: missing } },
    select: { id: true, label: true, model: true } }) : [];
  function selectedLabel(id: string | null) {
    if (!id) return 'None selected';
    const account = accounts.find(row => row.id === id) ?? inactive.find(row => row.id === id);
    return account ? account.label + ' · ' + account.model : 'Selected account unavailable';
  }
  function finish(status: string, reason: string, attempts: PreviewAccount[] = []): TaskRoutePreview {
    const details = [
      { label: 'Classification mode', value: config.mode === 'hybrid' ? 'Automatic' : 'Local only' },
      { label: 'Selected local account', value: selectedLabel(config.localAccountId) },
      { label: 'Cloud processing', value: config.mode === 'hybrid' ? 'Approved for ' + selectedLabel(config.cloudAccountId) : 'Off' }
    ];
    if (config.mode === 'hybrid') details.push({ label: 'Scope cloud allowance',
      value: remaining.cloudDailyRemaining + ' left today · ' + remaining.cloudMonthlyRemaining + ' left this month' });
    return { ...outcome(task, status, reason, attempts), details };
  }
  if (!profile || profile.mode === 'PAUSED' || readConversationSetting(learning?.valueJson)?.profileId !== profile.id) {
    return finish('Learning paused', 'Personality learning from conversations must be active for classification.');
  }
  const routes = selectedHumourAccounts(config, scope.locality === 'local-only',
    accounts.find(account => account.id === config.localAccountId) ?? null, accounts.find(account => account.id === config.cloudAccountId) ?? null);
  const provider = firstHumourProvider(routes, now);
  const first = provider === 'openai' ? routes.cloud : routes.local;
  const cloudQuota = remaining.cloudDailyRemaining > 0 && remaining.cloudMonthlyRemaining > 0;
  if (!first) return finish('Unavailable', scope.locality === 'local-only' ? 'This scope requires a local account and its selected local route is unavailable.'
    : 'No selected classification account is available.');
  if (installationCapped || capped(first)) return finish('Budget reached', 'The installation or first classification account has reached its monthly limit.');
  if (!remaining.dailyRemaining || !remaining.monthlyRemaining || (provider === 'openai' && !cloudQuota)) {
    return finish('Budget reached', 'The scope has reached its classification or cloud-processing quota.');
  }
  const attempts = [publicAccount(first, now)];
  let reason = 'This scope uses its selected local account.';
  if (provider === 'openai') reason = 'Automatic mode can use the cloud account approved for this scope immediately.';
  else if (routes.cloud && cloudQuota && !capped(routes.cloud)) {
    attempts.push(publicAccount(routes.cloud, now));
    reason = 'Automatic mode can use the approved cloud account if the local service is unavailable or its verdict is ambiguous.';
  } else if (config.mode === 'hybrid') {
    reason = scope.locality === 'local-only' ? 'The inherited locality policy limits classification to the local account.'
      : 'Cloud processing is approved, but its account or quota is unavailable.';
  }
  return finish(provider === 'openai' ? 'Cloud' : 'Local', reason, attempts);
}

/** Configuration and counters only. A preview never creates a provider, claims work or reserves usage. */
export async function aiRoutingPreview(db: PrismaClient, input: unknown, now = new Date()): Promise<AiRoutingPreview> {
  const query = querySchema.parse(input);
  const { sourceLocale, targetLocale } = query;
  const [accounts, budget, qualified, scope] = await Promise.all([
    new PrismaAssistantAccountRouteStore(db, 'translation').listActive(), new PrismaAssistantBudgetStore(db).snapshot(now),
    qualifiedTranslationFingerprints(db, sourceLocale, targetLocale),
    query.runtimeBindingId && query.scopeId ? readScope(db, query.runtimeBindingId, query.scopeId) : null
  ]);
  const replies = conversations(accounts, scope, budget, now);
  const classifiers = await humour(db, accounts, scope, budget, now);
  const approved = accounts.filter(account => qualified.has(qualificationFingerprint(account)));
  // A real batch adds its text and output allowance to this minimum request envelope.
  const minimum = prepareTranslationBatch(sourceLocale, targetLocale, []);
  const translation = sourceLocale === targetLocale ? outcome('translation', 'Stored wording', 'The source and target languages match.')
    : approved.length ? routed('translation', approved, scope?.locality ?? 'any', 'local-first',
      minimum.tokens - minimum.request.outputTokens, minimum.request.outputTokens, budget, now)
      : outcome('translation', 'Stored wording', 'No active account is qualified for this source and target language.');
  if (scope) {
    if (scope.reply.success) replies.details = [{ label: 'Reply mode',
      value: scope.reply.data.model.provider === 'deterministic' ? 'Deterministic replies' : 'Routed AI' }];
    replies.settings = { label: 'Assistant reply settings', href: scope.assistantHref + '&section=Model' };
    classifiers.settings = { label: 'Personality settings', href: scope.assistantHref + '&section=Personality' };
  }
  return { scope: scope && { name: scope.name, locality: scope.locality, settingsHref: scope.localityHref },
    sourceLocale, targetLocale, routes: [replies, translation, classifiers] };
}
