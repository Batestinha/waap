import type { PluginMemberStanding, PluginMemberStandingsForScope } from '../../../../packages/plugin-sdk/src/member-standing';
import type { MemberStandingService } from './memberStandingService';

/**
 * Plugin-facing reader: active standings of one scope, only for scopes where the calling plugin is
 * enabled. Retained group details stay host-internal.
 */
export function pluginMemberStandingsReader(input: {
  standings: Pick<MemberStandingService, 'activeStandingsForScope'>;
  enabledFor?: (scopeId: string) => Promise<boolean>;
  listEnabledScopes: () => Promise<Array<{ scopeId: string }>>;
}): PluginMemberStandingsForScope {
  return async (scopeId: string): Promise<PluginMemberStanding[]> => {
    const enabled = input.enabledFor ? await input.enabledFor(scopeId) : (await input.listEnabledScopes()).some(scope => scope.scopeId === scopeId);
    if (!enabled) {
      throw new Error('Member standings are only readable in scopes where the plugin is enabled.');
    }
    return (await input.standings.activeStandingsForScope(scopeId)).map((standing) => ({
      identityId: standing.identityId,
      standing: standing.standing,
      pluginId: standing.pluginId,
      caseRef: standing.caseRef,
      startedAt: standing.startedAt,
      ...(standing.endsAt ? { endsAt: standing.endsAt } : {})
    }));
  };
}
