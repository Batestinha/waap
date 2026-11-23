import type { PluginNewcomerGuideFor } from '../../../../packages/plugin-sdk/src/newcomer-guide';
import { buildScopeNewcomerGuideMessages, type ScopeNewcomerGuideInput } from '../../../adminBot/router/scopeGuide';

export interface NewcomerGuideDeps {
  enabledFor?(pluginId: string, scopeId: string): Promise<boolean>;
  listEnabledScopes(pluginId: string): Promise<Array<{ scopeId: string }>>;
  commands(): ScopeNewcomerGuideInput['commands'];
  translatorForIdentity(identityId: string, scopeId: string): Promise<ScopeNewcomerGuideInput['t']>;
  catalog?: ScopeNewcomerGuideInput['catalog'] | undefined;
  explainPermission?: ScopeNewcomerGuideInput['explainPermission'] | undefined;
  build?: ((input: ScopeNewcomerGuideInput) => Promise<string[]>) | undefined;
}

/**
 * Core API 0.3.25: the member guide a plugin may send to newcomers, rendered from the same help data as
 * /help (only commands an ordinary member of the scope can use). Limited to the plugin's enabled scopes.
 */
export function createNewcomerGuideFor(deps: NewcomerGuideDeps): (pluginId: string) => PluginNewcomerGuideFor {
  const build = deps.build ?? buildScopeNewcomerGuideMessages;
  return (pluginId) => async (input) => {
    const enabled = deps.enabledFor ? await deps.enabledFor(pluginId, input.scopeId) : (await deps.listEnabledScopes(pluginId)).some(scope => scope.scopeId === input.scopeId);
    if (!enabled) {
      throw new Error('The newcomer guide is only available in scopes where the plugin is enabled.');
    }
    const includeFamilies = [...(input.includeFamilies ?? [])];
    const excludeFamilies = [...(input.excludeFamilies ?? [])];
    return build({
      commands: deps.commands(),
      result: input.result,
      scopeId: input.scopeId,
      ...(input.groupId ? { groupId: input.groupId } : {}),
      ...(input.groupWid ? { groupWid: input.groupWid } : {}),
      actorIdentityId: input.identityId,
      t: await deps.translatorForIdentity(input.identityId, input.scopeId),
      ...(deps.catalog ? { catalog: deps.catalog } : {}),
      ...(deps.explainPermission ? { explainPermission: deps.explainPermission } : {}),
      ...(input.maxEntries !== undefined ? { maxEntries: input.maxEntries } : {}),
      exposure: includeFamilies.length
        ? { exposureMode: 'selected', includeFamilies }
        : excludeFamilies.length ? { exposureMode: 'all-except', excludeFamilies } : { exposureMode: 'available' }
    });
  };
}
