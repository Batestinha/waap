import type { AssistantModelAccount, Prisma } from '@prisma/client';
import type { AppConfig } from '../config/runtimeConfig';
import { assistantAccountModelFactory } from './accounts';
import { DEFAULT_ASSISTANT_ENDPOINT_BY_PROVIDER } from './model';

type Provider = 'ollama' | 'openai';
type ModelAccount = Pick<AssistantModelAccount, 'id' | 'enabled' | 'provider' | 'accessType' | 'model' | 'endpoint'>;

export function eligibleHumourAccount(account: ModelAccount, provider: Provider): boolean {
  if (!account.enabled || account.provider !== provider || account.accessType !== 'api') return false;
  let endpoint: URL;
  try { endpoint = new URL(account.endpoint ?? DEFAULT_ASSISTANT_ENDPOINT_BY_PROVIDER[provider]); } catch { return false; }
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return false;
  if (provider === 'openai') return endpoint.href === DEFAULT_ASSISTANT_ENDPOINT_BY_PROVIDER.openai;
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.pathname !== '/api/chat' ||
      /(?:^|[:/-])cloud(?:$|[:/-])/iu.test(account.model) || account.model.includes('/')) return false;
  const host = endpoint.hostname;
  if (['localhost', '[::1]', 'ollama', 'host.docker.internal'].includes(host)) return true;
  const [first, second] = host.split('.').map(Number);
  if (!/^(?:\d{1,3}\.){3}\d{1,3}$/u.test(host) || second === undefined) return false;
  return first === 10 || first === 127 || (first === 192 && second === 168) ||
    (first === 172 && second >= 16 && second <= 31) || (first === 100 && second >= 64 && second <= 127);
}

export async function humourAccountOptions(tx: Prisma.TransactionClient) {
  const accounts = await tx.assistantModelAccount.findMany({
    where: { enabled: true, accessType: 'api', provider: { in: ['ollama', 'openai'] }, encryptedCredential: { not: null } },
    select: { id: true, enabled: true, provider: true, accessType: true, model: true, endpoint: true, label: true }, orderBy: { position: 'asc' }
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
