import { AsyncLocalStorage } from 'node:async_hooks';

const context = new AsyncLocalStorage<{ scopeId: string | undefined; locale: string; fallbackLocales: string[] }>();

/** Share the router's existing group/private language decision with config hydration. */
export function withConfiguredTextLocale<T>(scopeId: string | undefined, locale: string, fallbackLocales: string[], operation: () => T): T {
  return context.run({ scopeId, locale, fallbackLocales }, operation);
}

export function configuredTextLocale(scopeId: string): { locale: string; fallbackLocales: string[] } | undefined {
  const current = context.getStore();
  return current?.scopeId === scopeId ? current : undefined;
}
