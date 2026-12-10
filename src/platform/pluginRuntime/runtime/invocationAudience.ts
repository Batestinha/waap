import { AsyncLocalStorage } from 'node:async_hooks';
import type { PluginInvocationAudience } from '../../../../packages/plugin-sdk/src/services';

const storage = new AsyncLocalStorage<{ audience: Readonly<PluginInvocationAudience>; active: boolean }>();
export async function withInvocationAudience<T>(audience: PluginInvocationAudience | undefined, run: () => T | Promise<T>): Promise<T> {
  const parent = storage.getStore();
  if (!audience || parent) return run();
  const invocation = { audience: Object.freeze({ ...audience }), active: true };
  try { return await storage.run(invocation, run); }
  finally { invocation.active = false; }
}
export function invocationAudience(scopeId: string, actorId?: string) {
  const current = storage.getStore();
  return current?.active && current.audience.scopeId === scopeId && current.audience.actorIdentityId === actorId
    ? current.audience : undefined;
}
