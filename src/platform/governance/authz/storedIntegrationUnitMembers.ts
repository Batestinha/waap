import type { PrismaClient } from '@prisma/client';

const UNIT_MEMBERSHIP_STATE_KEY = 'unit-memberships:v1';

/** Identities eligible for registration. A pending return alone cannot start enrollment. */
export async function storedRegistrationIdentityIds(
  db: PrismaClient,
  unitId: string,
  /** The workspace-registration owner (host.workspace-registration.v1), whose record holds the memberships. */
  ownerPluginId: string
): Promise<string[] | undefined> {
  const row = await db.pluginDataRecord.findFirst({
    where: { pluginId: ownerPluginId, unitId: null, key: UNIT_MEMBERSHIP_STATE_KEY },
    select: { valueJson: true }
  });
  if (!row || !row.valueJson || typeof row.valueJson !== 'object' || Array.isArray(row.valueJson)) return undefined;
  const units = (row.valueJson as { units?: unknown }).units;
  if (!Array.isArray(units)) return undefined;
  const unit = units.find((item) =>
    Boolean(item) && typeof item === 'object' && (item as { unitId?: unknown }).unitId === unitId);
  if (!unit || typeof unit !== 'object') return [];
  const ids = unit as { memberIdentityIds?: unknown; suspendedIdentityIds?: unknown };
  return [ids.memberIdentityIds, ids.suspendedIdentityIds].flatMap(list =>
    Array.isArray(list) ? list.filter((id): id is string => typeof id === 'string') : []);
}
