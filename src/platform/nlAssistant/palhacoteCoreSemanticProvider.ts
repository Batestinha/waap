import type { AssistantModelAccount, Prisma } from '@prisma/client';
import type { AppConfig } from '../config/runtimeConfig';
import { assistantAccountModelFactory } from './accounts';
import { DEFAULT_ASSISTANT_ENDPOINT_BY_PROVIDER } from './model';
import type { SemanticHumourConfig } from './palhacoteCoreSemanticConfig';
import { assistantAccountIsCooling, isPrivateModelHost } from './aiRouting';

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

export function selectedHumourAccounts<T extends ModelAccount & { encryptedCredential: string | null }>(
  config: SemanticHumourConfig, keepLocal: boolean, local: T | null, cloud: T | null
) {
  return {
    local: local?.id === config.localAccountId && local.encryptedCredential && eligibleHumourAccount(local, 'ollama') ? local : null,
    cloud: !keepLocal && config.mode === 'hybrid' && cloud?.id === config.cloudAccountId && cloud.encryptedCredential
      && eligibleHumourAccount(cloud, 'openai') ? cloud : null
  };
}

export function firstHumourProvider(routes: { local: { cooldownUntil: Date | null } | null; cloud: { cooldownUntil: Date | null } | null }, now: Date): Provider {
  return routes.cloud && (!routes.local || (assistantAccountIsCooling(routes.local, now) && !assistantAccountIsCooling(routes.cloud, now)))
    ? 'openai' : 'ollama';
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
