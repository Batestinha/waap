import type { AssistantModelAccount, Prisma } from '@prisma/client';
import type { AppConfig } from '../config/runtimeConfig';
import { assistantAccountModelFactory } from './accounts';
import { DEFAULT_ASSISTANT_ENDPOINT_BY_PROVIDER } from './model';
import type { SemanticHumourConfig } from './palhacoteCoreSemanticConfig';
import { assistantAccountIsCooling, isPrivateModelHost, planAssistantRoute, type AssistantRoutingAccount } from './aiRouting';
import { usageTotals, type AssistantBudgetSnapshot } from './aiBudget';
import { humourTask, modelCandidates } from './modelTiers';

type Provider = 'ollama' | 'openai';
type ModelAccount = Pick<AssistantModelAccount, 'id' | 'enabled' | 'provider' | 'accessType' | 'model' | 'endpoint'>
  & Partial<Pick<AssistantModelAccount, 'health'>>;

export function eligibleHumourAccount(account: ModelAccount, provider: Provider): boolean {
  if (!account.enabled || account.health === 'needs_sign_in' || account.provider !== provider || account.accessType !== 'api') return false;
  let endpoint: URL;
  try { endpoint = new URL(account.endpoint ?? DEFAULT_ASSISTANT_ENDPOINT_BY_PROVIDER[provider]); } catch { return false; }
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return false;
  if (provider === 'openai') return endpoint.href === DEFAULT_ASSISTANT_ENDPOINT_BY_PROVIDER.openai;
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.pathname !== '/api/chat' ||
      /(?:^|[:/-])cloud(?:$|[:/-])/iu.test(account.model) || account.model.includes('/')) return false;
  // Use the same private hosts as the shared AI router.
  return isPrivateModelHost(endpoint.hostname);
}

/** Plan only the two accounts whose use the scope approved. */
export function humourModelRoutes<T extends AssistantRoutingAccount & { encryptedCredential: string | null }>(
  config: SemanticHumourConfig, keepLocal: boolean, accounts: T[], now: Date, options: {
    cloudAllowance?: boolean; promptTokens?: number; budget?: AssistantBudgetSnapshot
  } = {}
) {
  const readyCloud = !keepLocal && config.mode === 'hybrid' && accounts.some(account => account.id === config.cloudAccountId &&
    account.encryptedCredential && modelCandidates(account, humourTask.tier).some(model => !assistantAccountIsCooling(model, now) && eligibleHumourAccount(model, 'openai')));
  return planAssistantRoute({ accounts, now, scope: keepLocal ? 'local-only' : 'any', task: 'local-first',
    tier: humourTask.tier, deadlineMs: config.timeoutSeconds * 1000, promptTokens: options.promptTokens ?? 0, outputTokens: config.outputTokens,
    usage: id => usageTotals(options.budget?.accounts.get(id)),
    eligible: account => Boolean(account.encryptedCredential) && (
      (account.id === config.localAccountId && !(readyCloud && assistantAccountIsCooling(account, now)) && eligibleHumourAccount(account, 'ollama')) ||
      (config.mode === 'hybrid' && options.cloudAllowance !== false && account.id === config.cloudAccountId && eligibleHumourAccount(account, 'openai'))
    ) });
}

export async function humourAccountOptions(tx: Prisma.TransactionClient) {
  const accounts = await tx.assistantModelAccount.findMany({
    where: { enabled: true, accessType: 'api', provider: { in: ['ollama', 'openai'] }, encryptedCredential: { not: null } },
    select: { id: true, enabled: true, provider: true, accessType: true, model: true, endpoint: true, label: true, health: true },
    orderBy: { position: 'asc' }
  });
  return accounts.flatMap(account => {
    const provider = account.provider === 'ollama' ? 'ollama' : 'openai';
    return eligibleHumourAccount(account, provider) ? [{ id: account.id, label: account.label, model: account.model, provider }] : [];
  });
}

export async function humourClassifier(config: AppConfig, account: AssistantModelAccount | null, provider: Provider) {
  if (!account || !eligibleHumourAccount(account, provider) || !account.encryptedCredential) return;
  const model = await assistantAccountModelFactory(config, { reasoningEffort: 'low' })({ ...account, provider, accessType: 'api' });
  return model.classify?.bind(model);
}
