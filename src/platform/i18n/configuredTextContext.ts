import { AsyncLocalStorage } from 'node:async_hooks';

const context = new AsyncLocalStorage<{ unitId: string | undefined; locale: string; fallbackLocales: string[] }>();

/** Share the router's existing group/private language decision with config hydration. */
export function withConfiguredTextLocale<T>(unitId: string | undefined, locale: string, fallbackLocales: string[], operation: () => T): T {
  return context.run({ unitId, locale, fallbackLocales }, operation);
}

export function configuredTextLocale(unitId: string): { locale: string; fallbackLocales: string[] } | undefined {
  const current = context.getStore();
  return current?.unitId === unitId ? current : undefined;
}
