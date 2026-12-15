import { availableUnits } from './assistantPersonalityService';
import { selectedVoice } from '../nlAssistant/namedVoices';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { pluginAiTaskSchema, type AiModelTier, type PluginAiTask } from '../../../packages/plugin-sdk/src/ai';
import { conversationTask, humourTask, translationTask, modelCandidates } from '../nlAssistant/modelTiers';
import { isValidLocale, normalizeLocale } from '../i18n/locale';
import { translationApproved, qualifiedTranslationFingerprints } from '../i18n/routedTranslation';
import { prepareTranslationBatch } from '../i18n/translationBatch';
import { hasAvailableTaskAccount, PrismaAssistantAccountRouteStore, type AssistantAccountRecord } from '../nlAssistant/accounts';
import { PrismaAssistantBudgetStore, usageTotals, type AssistantBudgetSnapshot } from '../nlAssistant/aiBudget';
import {
  ASSISTANT_CONVERSATION_TASK, ASSISTANT_TURN_OUTPUT_TOKENS, assistantAccountIsCooling, assistantAccountLocality,
  monthlyLimitReached, planAssistantRoute, resolveAssistantScopeLocality, type AssistantScopeLocality, type AssistantTaskLocality
} from '../nlAssistant/aiRouting';
import { assistantConfigSchema } from '../nlAssistant/config';
import { readSemanticHumourPolicy, semanticHumourQuotaRemaining } from '../nlAssistant/palhacoteCoreSemanticConfig';
import { eligibleHumourAccount, humourModelRoutes } from '../nlAssistant/palhacoteCoreSemanticProvider';
import { conversationSetting, readConversationSetting } from '../nlAssistant/personalityArchiveLearning';
import { PluginManager } from '../pluginRuntime/manager/pluginManager';
import type { AiRoutingPreview, PreviewAccount, TaskRoutePreview } from './aiRoutingContract';
import { pluginSettingsPath } from './pluginSettingsLayout';
import { usableProfileWhere } from '../governance/units/sharedProfiles';

const id = z.string().trim().min(1).max(240);
const locale = z.string().trim().max(63).refine(isValidLocale, 'Enter a language tag such as en or pt-PT.').transform(normalizeLocale);
const querySchema = z.object({
  runtimeBindingId: id.optional(), scopeId: id.optional(),
  sourceLocale: locale.default('en'), targetLocale: locale.default('pt-PT')
}).strict().refine(q => Boolean(q.runtimeBindingId) === Boolean(q.scopeId), 'Choose a bot and a Bot Profile.');

const replyConfig = assistantConfigSchema.pick({ enabled: true, model: true });
const assistantId = ASSISTANT_CONVERSATION_TASK.pluginId;

async function readScope(db: PrismaClient, runtimeBindingId: string, scopeId: string) {
  // Bot Profiles v2: the selected bot may use any profile of the shared library; the bot is still the selected one.
  const bot = await db.runtimeBinding.findUnique({ where: { id: runtimeBindingId },
    select: { whatsAppAccountId: true, account: { select: { identityId: true } } } });
  const profile = await db.botProfile.findFirst({
    where: { id: scopeId, ...(bot ? usableProfileWhere(bot.whatsAppAccountId) : { account: { runtimeBinding: { id: runtimeBindingId } } }) },
    select: { name: true, whatsAppAccountId: true, account: { select: { identityId: true } } } });
  const scope = profile && bot ? { ...profile, whatsAppAccountId: bot.whatsAppAccountId, account: bot.account } : profile;
  if (!scope?.account || !scope.whatsAppAccountId) throw Object.assign(new Error('This Bot Profile is unavailable for the selected bot.'), { statusCode: 404 });
  const accountId = scope.whatsAppAccountId;
  const manager = new PluginManager(db, [], undefined, { whatsAppAccountId: accountId, runtimeBindingId });
  const [instance, locality] = await Promise.all([
    manager.resolveScopeInstanceConfig(assistantId, scopeId), resolveAssistantScopeLocality(db, scopeId, accountId)
  ]);
  const params = new URLSearchParams({ runtimeBindingId, scopeId });
  return { name: scope.name, scopeId, runtimeBindingId, accountId, identityId: scope.account.identityId, locality,
    enabled: instance.enabled, reply: replyConfig.safeParse(instance.config),
    localityHref: '/settings/bot-profiles?' + params + '&scopeTab=ai',
    assistantHref: pluginSettingsPath(assistantId) + '?' + params };
}
type Scope = Awaited<ReturnType<typeof readScope>>;

function publicAccount(account: AssistantAccountRecord & { servedTier?: AiModelTier },  now: Date): PreviewAccount {
  return { id: account.id, label: account.label, model: account.model, ...(account.selectedEffort && { effort: account.selectedEffort }), locality: assistantAccountLocality(account),
    ...(account.servedTier && { servedTier: account.servedTier }), cooling: assistantAccountIsCooling(account, now) };
}

function outcome(task: TaskRoutePreview['task'], status: string, reason: string, accounts: PreviewAccount[] = []): TaskRoutePreview {
  return { task, status, reason, accounts };
}

function routed(task: 'conversations' | 'translation' | 'plugin', available: AssistantAccountRecord[], scope: AssistantScopeLocality,
  locality: AssistantTaskLocality, promptTokens: number, outputTokens: number, budget: AssistantBudgetSnapshot, now: Date, declaration: PluginAiTask = conversationTask,
  eligible?: (account: AssistantAccountRecord) => boolean, replyEffort?: string, timeoutMs?: number): TaskRoutePreview {
  const fallback = task === 'translation' ? 'Stored wording' : 'Unavailable';
  if (monthlyLimitReached(budget.installation.limits, usageTotals(budget.installation.usage))) {
    return outcome(task, fallback, 'The installation has reached its monthly AI limit.');
  }
  const callable = available.filter(account => account.accessType === 'subscription' || Boolean(account.encryptedCredential));
  const plan = planAssistantRoute({ accounts: callable, scope, task: locality, promptTokens, outputTokens, now, tier: declaration.tier, selection: { ...declaration.reasoning,
      ...(task === 'conversations' && { conversation: true, hint: replyEffort === 'auto' ? undefined : replyEffort }) },
    deadlineMs: timeoutMs ?? (task === 'translation' ? 45_000 : 30_000), eligible,
    usage: accountId => usageTotals(budget.accounts.get(accountId)) });
  const reasons = { locality: 'excluded by the locality policy', budget: 'at the monthly limit', context: 'too little model context', deadline: 'benchmark latency exceeds the deadline' };
  const accounts = plan.attempts.map(account => publicAccount(account, now));
  if (accounts.length) {
    const first = accounts[0]!;
    const preferred = declaration.reasoning?.preferred;
    const preferredSkips = plan.skipped.filter(skip => skip.preferred).map(skip => reasons[skip.code]);
    const effortReason = preferred && plan.attempts[0]!.preferenceDistance > 0 ? ' Preferred ' + preferred + ' effort: ' +
      ([...new Set(preferredSkips)].join(', ') || 'no ready matching configuration at this tier') + '.' : '';
    return outcome(task, first.locality === 'cloud' ? 'Cloud' : 'Local',
      (first.cooling ? 'All eligible accounts are cooling down. The router can try them as a last resort.'
        : task === 'translation' ? 'These accounts are approved for this language direction, in attempt order.'
          : 'Eligible models are shown in attempt order.') + effortReason, accounts);
  }
  const skipped = [...new Set(plan.skipped.map(item => reasons[item.code]))];
  return outcome(task, fallback, skipped.length ? 'No eligible account (' + skipped.join(', ') + ').'
    : declaration.reasoning?.minimum ? 'No qualified configuration meets the minimum ' + declaration.reasoning.minimum + ' reasoning effort.' : 'No enabled, signed-in account is eligible.');
}

function conversations(accounts: AssistantAccountRecord[], scope: Scope | null, budget: AssistantBudgetSnapshot, now: Date) {
  if (scope && !scope.enabled) return outcome('conversations', 'Disabled', 'AI Assistant is disabled in this Bot Profile.');
  if (scope && !scope.reply.success) return outcome('conversations', 'Unavailable', 'The saved assistant settings are invalid.');
  const config = scope?.reply.data;
  if (config && !config.enabled) return outcome('conversations', 'Disabled', 'Assistant replies are disabled in this Bot Profile.');
  if (config?.model.provider === 'deterministic') return outcome('conversations', 'Deterministic replies', 'This Bot Profile uses the built-in reply mode.');
  const pool = accounts.filter(account => account.conversationEnabled);
  if (!hasAvailableTaskAccount(pool, ASSISTANT_CONVERSATION_TASK, now)) {
    return outcome('conversations', 'Deterministic replies', 'There is no available cloud account enabled for conversations.');
  }
  return routed('conversations', pool, scope?.locality ?? 'any', ASSISTANT_CONVERSATION_TASK.locality,
    0, ASSISTANT_TURN_OUTPUT_TOKENS, budget, now, conversationTask, undefined, config?.model.reasoningEffort,
    config && config.model.turnTimeoutSeconds * 1000);
}

async function humour(db: PrismaClient, accounts: AssistantAccountRecord[], scope: Scope | null,
  budget: AssistantBudgetSnapshot, now: Date): Promise<TaskRoutePreview> {
  const task = 'humour';
  const capped = (account: AssistantAccountRecord) => monthlyLimitReached(account, usageTotals(budget.accounts.get(account.id)));
  const installationCapped = monthlyLimitReached(budget.installation.limits, usageTotals(budget.installation.usage));
  if (!scope) {
    const compatible = accounts.flatMap(account => modelCandidates(account, humourTask.tier)).filter(account => account.encryptedCredential &&
      (eligibleHumourAccount(account, 'openai') || eligibleHumourAccount(account, 'ollama')));
    const available = installationCapped ? [] : compatible.filter(account => !capped(account));
    return outcome(task, available.length ? 'Available to the Bot Profile' : 'Unavailable',
      installationCapped ? 'The installation has reached its monthly AI limit.'
        : compatible.length && !available.length ? 'The compatible accounts have reached their monthly limits.'
          : 'Choose classification accounts and allow cloud processing in Personality for each Bot Profile.',
      available.map(account => publicAccount(account, now)));
  }
  const { identityId, accountId, runtimeBindingId } = scope;
  const units = await availableUnits(db, runtimeBindingId, scope.scopeId);
  if (units.length !== 1) return outcome(task, 'Per unit', units.length
    ? 'This profile serves multiple units. Review each voice in Personality.'
    : 'Assign this profile to a unit to configure learning.');
  const scopeId = units[0]!.id;
  const policy = identityId && await readSemanticHumourPolicy(db, accountId, scopeId, identityId);
  if (!identityId || !policy || policy.config.mode === 'deterministic') {
    return outcome(task, 'Deterministic only', 'This unit uses built-in rules to recognise humour.');
  }
  const config = policy.config;
  const [profile, learning, remaining] = await Promise.all([
    selectedVoice(db, { botIdentityId: identityId, scopeId }),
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
    if (config.mode === 'hybrid') details.push({ label: 'Unit cloud allowance',
      value: remaining.cloudDailyRemaining + ' left today · ' + remaining.cloudMonthlyRemaining + ' left this month' });
    return { ...outcome(task, status, reason, attempts), details };
  }
  if (!profile || profile.mode === 'PAUSED' || readConversationSetting(learning?.valueJson)?.profileId !== profile.id) {
    return finish('Learning paused', 'Personality learning from conversations must be active for classification.');
  }
  const cloudQuota = remaining.cloudDailyRemaining > 0 && remaining.cloudMonthlyRemaining > 0;
  const plan = humourModelRoutes(config, scope.locality === 'local-only', accounts, now, { budget, cloudAllowance: cloudQuota });
  const first = plan.attempts[0];
  if (installationCapped || !remaining.dailyRemaining || !remaining.monthlyRemaining ||
    (!first && (plan.skipped.some(s => s.code === 'budget') || (config.mode === 'hybrid' && !cloudQuota))))
    return finish('Budget reached', 'The installation, account or Bot Profile has reached its limit.');
  if (!first) return finish('Unavailable', scope.locality === 'local-only' ? 'This Bot Profile requires a local account, and the selected local route is unavailable.'
    : 'No selected classification account is available.');
  const provider = first.provider;
  const attempts = plan.attempts.map(account => publicAccount(account, now));
  const reason = provider === 'openai' ? 'Automatic mode can use the cloud account approved in this Bot Profile immediately.'
    : 'This Bot Profile uses the selected local account, followed by eligible fallback models in order.';
  return finish(provider === 'openai' ? 'Cloud' : 'Local', reason, attempts);
}

function withTask(row: TaskRoutePreview, declaration: PluginAiTask, pluginId: string): TaskRoutePreview {
  const served = row.accounts[0]?.servedTier;
  const fallback = served && served !== declaration.tier ? ' No eligible ' + declaration.tier + ' model is ready. This task uses ' + served + '.' : '';
  return { ...row, declaration, pluginId, reason: row.reason + fallback };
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
  const minimum = prepareTranslationBatch(sourceLocale, targetLocale, []);
  const eligible = (account: AssistantAccountRecord) => translationApproved(qualified, account);
  function translationRoute(declaration: PluginAiTask) {
    if (sourceLocale === targetLocale) return outcome('translation', 'Stored wording', 'The source and target languages match.');
    if (!accounts.some(account => modelCandidates(account, declaration.tier, declaration.reasoning).some(eligible))) {
      return outcome('translation', 'Stored wording', 'No active model is qualified for this direction at the requested tier or above.');
    }
    return routed('translation', accounts, scope?.locality ?? 'any', 'local-first', minimum.tokens - minimum.request.outputTokens,
      minimum.request.outputTokens, budget, now, declaration, eligible);
  }
  const translation = translationRoute(translationTask);
  if (scope) {
    if (scope.reply.success) replies.details = [{ label: 'Reply mode',
      value: scope.reply.data.model.provider === 'deterministic' ? 'Deterministic replies' : 'Routed AI' }];
    replies.settings = { label: 'Assistant reply settings', href: scope.assistantHref + '&section=Model' };
    classifiers.settings = { label: 'Personality settings', href: scope.assistantHref + '&section=Personality' };
  }
  const routes = [withTask(replies, conversationTask, assistantId), withTask(translation, translationTask, 'core.language-pack'),
    withTask(classifiers, humourTask, assistantId)];
  const installed = await db.$queryRaw<Array<{ pluginId: string; title: string; declaration: unknown }>>`
    SELECT i."pluginId", concat(COALESCE(d.name, i."pluginId"), ' · ',
      COALESCE(d."manifestJson"->'defaultMessages'->>(entry.task->>'descriptionKey'), entry.task->>'id')) AS title,
      entry.task AS declaration
    FROM "PluginInstallation" i LEFT JOIN "PluginDefinition" d ON d."pluginId" = i."pluginId" AND d.version = i.version
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(i."manifestJson"->'aiTasks') = 'array'
      THEN i."manifestJson"->'aiTasks' ELSE '[]'::jsonb END) AS entry(task)
    WHERE i.status = 'INSTALLED' ORDER BY i."pluginId", entry.task->>'id'`;
  const enabled = scope && installed.length ? new Set(await new PluginManager(db, [], undefined,
    { whatsAppAccountId: scope.accountId, runtimeBindingId: scope.runtimeBindingId }).listEnabledPluginIds(scope.scopeId)) : null;
  for (const row of installed) {
    const parsed = pluginAiTaskSchema.safeParse(row.declaration);
    if (!parsed.success || row.pluginId === assistantId) continue;
    const task = parsed.data;
    const preview = enabled && !enabled.has(row.pluginId) ? outcome('plugin', 'Disabled', 'This plugin is disabled in this Bot Profile.')
      : task.operation === 'translation' ? translationRoute(task)
      : routed('plugin', accounts.filter(account => account.conversationEnabled), scope?.locality ?? 'any',
        'local-first', 0, 1024, budget, now, task);
    routes.push({ ...withTask(preview, task, row.pluginId), task: 'plugin', title: row.title });
  }
  return { scope: scope && { name: scope.name, locality: scope.locality, settingsHref: scope.localityHref },
    sourceLocale, targetLocale, routes };
}
