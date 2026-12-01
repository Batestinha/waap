import type { PrismaClient } from '@prisma/client';

const SCOPE_MEMBERSHIP_STATE_KEY = 'scope-memberships:v1';

/** Identities eligible for registration. A pending return alone cannot start enrollment. */
export async function storedRegistrationIdentityIds(
  db: PrismaClient,
  scopeId: string,
  /** The workspace-registration owner (host.workspace-registration.v1), whose record holds the memberships. */
  ownerPluginId: string
): Promise<string[] | undefined> {
  const row = await db.pluginDataRecord.findFirst({
    where: { pluginId: ownerPluginId, scopeId: null, key: SCOPE_MEMBERSHIP_STATE_KEY },
    select: { valueJson: true }
  });
  if (!row || !row.valueJson || typeof row.valueJson !== 'object' || Array.isArray(row.valueJson)) return undefined;
  const scopes = (row.valueJson as { scopes?: unknown }).scopes;
  if (!Array.isArray(scopes)) return undefined;
  const scope = scopes.find((item) =>
    Boolean(item) && typeof item === 'object' && (item as { scopeId?: unknown }).scopeId === scopeId);
  if (!scope || typeof scope !== 'object') return [];
  const ids = scope as { memberIdentityIds?: unknown; suspendedIdentityIds?: unknown };
  return [ids.memberIdentityIds, ids.suspendedIdentityIds].flatMap(list =>
    Array.isArray(list) ? list.filter((id): id is string => typeof id === 'string') : []);
}
