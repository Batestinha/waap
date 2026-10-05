import type { TopomareRegistrationScope } from './service';

/** The same effective capability gate feeds readiness and member admission. */
export async function configuredRegistrationScopes(input: {
  installationId?: string | undefined;
  pluginLoaded: boolean;
  listScopes(): Promise<Array<{ scopeId: string; kind: string; name: string }>>;
  resolveConfig(scopeId: string): Promise<unknown>;
}): Promise<TopomareRegistrationScope[]> {
  if (!input.installationId || !input.pluginLoaded) return [];
  const result: TopomareRegistrationScope[] = [];
  for (const scope of await input.listScopes()) {
    if (scope.kind === 'GLOBAL') continue;
    const config = await input.resolveConfig(scope.scopeId);
    if (!config || typeof config !== 'object') continue;
    const value = config as Record<string, unknown>;
    if (value.enabled === true && Array.isArray(value.allowedCapabilities)
      && value.allowedCapabilities.includes('account.registration.v1')) {
      result.push({ installationId: input.installationId, scopeId: scope.scopeId, label: scope.name });
    }
  }
  return result;
}
