import type { UnitResolver } from '../../governance/units/unitResolver';
import type { TopomareRegistrationUnit } from './service';

/** Authorize through the serving profile but publish stable unit IDs used by Platform and membership. */
export async function configuredRegistrationUnits(input: {
  installationId?: string | undefined;
  pluginLoaded: boolean;
  registrationChats(): ReturnType<UnitResolver['registrationChats']>;
  resolveConfig(profileId: string): Promise<unknown>;
}): Promise<TopomareRegistrationUnit[]> {
  if (!input.installationId || !input.pluginLoaded) return [];
  const chats = (await input.registrationChats()).sort((a, b) => Number(b.isUnitRoot) - Number(a.isUnitRoot));
  const checkedProfiles = new Map<string, boolean>();
  const units = new Map<string, TopomareRegistrationUnit>();
  for (const chat of chats) {
    if (!chat.unitId || units.has(chat.unitId)) continue;
    if (!checkedProfiles.has(chat.botProfileId)) {
      const config = await input.resolveConfig(chat.botProfileId) as Record<string, unknown> | null;
      checkedProfiles.set(chat.botProfileId, config?.enabled === true && config.websiteAccountAccess === true);
    }
    if (checkedProfiles.get(chat.botProfileId)) {
      units.set(chat.unitId, {
        installationId: input.installationId,
        unitId: chat.unitId,
        label: chat.unitName
      });
    }
  }
  return [...units.values()];
}
