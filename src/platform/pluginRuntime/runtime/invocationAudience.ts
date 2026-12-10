import { AsyncLocalStorage } from 'node:async_hooks';
import type { PluginInvocationAudience } from '../../../../packages/plugin-sdk/src/services';

const storage = new AsyncLocalStorage<Readonly<PluginInvocationAudience>>();
export function withInvocationAudience<T>(audience: PluginInvocationAudience, run: () => T): T {
  return storage.getStore() ? run() : storage.run(Object.freeze({...audience}),run);
}
export function invocationAudience(scopeId: string, actorId?: string) {
  const value = storage.getStore();
  return value?.scopeId === scopeId && value.actorIdentityId === actorId ? value : undefined;
}
