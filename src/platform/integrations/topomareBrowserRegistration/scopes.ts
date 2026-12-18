import type { UnitResolver } from '../../governance/units/unitResolver';
import type { TopomareRegistrationScope } from './service';

/** Authorize through the serving profile but publish stable unit IDs used by Platform and membership. */
export async function configuredRegistrationScopes(input: {
  installationId?: string | undefined;
  pluginLoaded: boolean;
  listProfiles(): Promise<Array<{ scopeId: string; kind: string; name: string }>>;
  actingChats: UnitResolver['actingChats'];
  resolveConfig(profileId: string): Promise<unknown>;
}): Promise<TopomareRegistrationScope[]> {
  if (!input.installationId || !input.pluginLoaded) return [];
  const profiles = new Map((await input.listProfiles())
    .filter(profile => profile.kind !== 'GLOBAL').map(profile => [profile.scopeId, profile]));
  const chats = (await input.actingChats()).sort((a, b) => Number(b.isUnitRoot) - Number(a.isUnitRoot));
  const checkedProfiles = new Map<string, boolean>();
  const scopes = new Map<string, TopomareRegistrationScope>();
  for (const chat of chats) {
    const profile = profiles.get(chat.botProfileId);
    if (!profile || !chat.unitId || scopes.has(chat.unitId)) continue;
    if (!checkedProfiles.has(profile.scopeId)) {
      const config = await input.resolveConfig(profile.scopeId) as Record<string, unknown> | null;
      checkedProfiles.set(profile.scopeId, config?.enabled === true && config.websiteAccountAccess === true);
    }
    if (checkedProfiles.get(profile.scopeId)) {
      scopes.set(chat.unitId, {
        installationId: input.installationId,
        scopeId: chat.unitId,
        label: chat.unitName ?? profile.name
      });
    }
  }
  return [...scopes.values()];
}
