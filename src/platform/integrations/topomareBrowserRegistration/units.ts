import type { UnitResolver } from '../../governance/units/unitResolver';
import type { TopomareRegistrationUnit } from './service';

/** Authorize through the serving profile but publish stable unit IDs used by Platform and membership. */
export async function configuredRegistrationUnits(input: {
  installationId?: string | undefined;
  pluginLoaded: boolean;
  listProfiles(): Promise<Array<{ profileId: string; kind: string; name: string }>>;
  actingChats: UnitResolver['actingChats'];
  resolveConfig(profileId: string): Promise<unknown>;
}): Promise<TopomareRegistrationUnit[]> {
  if (!input.installationId || !input.pluginLoaded) return [];
  const profiles = new Map((await input.listProfiles())
    .filter(profile => profile.kind !== 'GLOBAL').map(profile => [profile.profileId, profile]));
  const chats = (await input.actingChats()).sort((a, b) => Number(b.isUnitRoot) - Number(a.isUnitRoot));
  const checkedProfiles = new Map<string, boolean>();
  const units = new Map<string, TopomareRegistrationUnit>();
  for (const chat of chats) {
    const profile = profiles.get(chat.botProfileId);
    if (!profile || !chat.unitId || units.has(chat.unitId)) continue;
    if (!checkedProfiles.has(profile.profileId)) {
      const config = await input.resolveConfig(profile.profileId) as Record<string, unknown> | null;
      checkedProfiles.set(profile.profileId, config?.enabled === true && config.websiteAccountAccess === true);
    }
    if (checkedProfiles.get(profile.profileId)) {
      units.set(chat.unitId, {
        installationId: input.installationId,
        unitId: chat.unitId,
        label: chat.unitName ?? profile.name
      });
    }
  }
  return [...units.values()];
}
